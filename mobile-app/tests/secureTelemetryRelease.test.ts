import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { PGlite } from '@electric-sql/pglite';
import ts from 'typescript';

const source = (name: string) => readFileSync(new NodeURL('../' + name, import.meta.url), 'utf8');
const setting = { STANDALONE_DEMO: true, SECURE_TELEMETRY_RELEASE: true, TELEMETRY_HOLD_KEY: 'telemetry_sync_resume_required' };
const never = () => { throw Error('Unexpected legacy network operation'); };
function load(path: string, imports: Record<string, unknown>) {
  const js = ts.transpileModule(source(path), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const exports: Record<string, any> = {};
  new Function('require', 'exports', js)((name: string) => { assert.ok(name in imports, name); return imports[name]; }, exports);
  return exports;
}
const driver = '10000000-0000-4000-8000-000000000001';
const other = '10000000-0000-4000-8000-000000000002';
const drive = '20000000-0000-4000-8000-000000000002';
const account = '30000000-0000-4000-8000-000000000003';
const otherAccount = '30000000-0000-4000-8000-000000000004';

test('telemetry enrollment exchanges a one-time code and restores only its own Keychain session', async () => {
  const values = new Map<string, string>();
  const env = process.env;
  process.env = { ...env, EXPO_PUBLIC_SUPABASE_URL: 'https://ask-fixture.supabase.co', EXPO_PUBLIC_TELEMETRY_SUPABASE_URL: 'https://fixture.supabase.co', EXPO_PUBLIC_TELEMETRY_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture' };
  let exchanges = 0;
  let telemetryAccount = false;
  let active = 'active';
  const setup = () => load('lib/db/telemetryAuth.ts', {
    'react-native-url-polyfill/auto': {},
    'react-native': { AppState: { get currentState() { return active; }, addEventListener() {} } },
    'expo-secure-store': {
      WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'device-only',
      getItemAsync: async (key: string) => values.get(key) ?? null,
      setItemAsync: async (key: string, value: string, options: unknown) => {
        assert.deepEqual(options, { keychainAccessible: 'device-only' });
        values.set(key, value);
      },
      deleteItemAsync: async (key: string) => { values.delete(key); },
    },
    '@supabase/supabase-js': { createClient: (url: string, key: string, { auth }: any) => {
      assert.equal(url, 'https://fixture.supabase.co');
      assert.equal(key, 'sb_publishable_fixture');
      assert.equal(auth.storageKey, 'drivesense-telemetry-auth-v1');
      assert.equal(auth.persistSession, true);
      let notify: (event: string, session: any) => void = never;
      return { auth: {
        onAuthStateChange(listener: typeof notify) {
          notify = listener;
          void auth.storage.getItem(auth.storageKey).then((item: string | null) => notify('INITIAL_SESSION', item ? JSON.parse(item) : null));
        },
        startAutoRefresh() {},
        async verifyOtp(input: unknown) {
          assert.deepEqual(input, { email: 'telemetry@example.net', token: '12345678', type: 'email' });
          exchanges++;
          const session = { access_token: 'fixture', expires_at: Date.now() / 1000 + 3600,
            user: { id: account, role: 'authenticated', app_metadata: { telemetry_enrolled: telemetryAccount } } };
          await auth.storage.setItem(auth.storageKey, JSON.stringify(session));
          notify('SIGNED_IN', session);
          return { data: { session } };
        },
        async signOut() {
          await auth.storage.removeItem(auth.storageKey);
          notify('SIGNED_OUT', null);
        },
      } };
    } },
  }).telemetryAuth;
  try {
    const first = setup();
    await Promise.resolve();
    assert.equal(await first.enroll('telemetry@example.net', 'invalid'), false);
    assert.equal(exchanges, 0);
    assert.equal(await first.enroll('telemetry@example.net', '12345678'), false);
    assert.equal(values.size, 0);
    telemetryAccount = true;
    assert.equal(await first.enroll('telemetry@example.net', '12345678'), true);
    const relaunched = setup();
    await Promise.resolve();
    assert.equal(relaunched.cachedCredential()?.userId, account);
    assert.equal(exchanges, 2);
    active = 'background';
    assert.equal(relaunched.cachedCredential(), null);
    active = 'active';
    process.env.EXPO_PUBLIC_TELEMETRY_SUPABASE_URL = 'https://ask-fixture.supabase.co/';
    assert.equal(await setup().enroll('telemetry@example.net', '12345678'), false);
    assert.equal(exchanges, 2);
  } finally { process.env = env; }
});

test('explicit owner verification gates Release data, expires fail-closed, and leaves legacy transport blocked', async () => {
  const env = process.env;
  process.env = { ...env, EXPO_PUBLIC_SUPABASE_URL: 'https://ask-fixture.supabase.co', EXPO_PUBLIC_TELEMETRY_SUPABASE_URL: 'https://fixture.supabase.co', EXPO_PUBLIC_TELEMETRY_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture' };
  const settings = new Map([
    [setting.TELEMETRY_HOLD_KEY, 'true'],
    ['secure_telemetry_v1_approval', account + ':' + driver],
  ]);
  const db: any = {
    getFirstAsync: async (query: string, args: string[]) => {
      if (query.includes('NOT EXISTS') && settings.has(setting.TELEMETRY_HOLD_KEY)) return null;
      return settings.has(args[0]) ? { value: settings.get(args[0]) } : null;
    },
    runAsync: async (query: string, args: string[]) => {
      if (query.startsWith('DELETE')) settings.delete(args[0]);
      else settings.set(args[0], args[1]);
    },
    withExclusiveTransactionAsync: (fn: any) => fn(db),
  };
  let credential: { userId: string; token: string; revision: number } | null = null;
  let verify = false;
  let uploads = 0;
  let reject = false;
  const client = {
    rpc: async (name: string) => {
      if (name === 'verify_secure_telemetry_v1') return { data: verify };
      uploads++;
      if (reject) throw Error('network interrupted');
      return { data: ['1'] };
    },
  };
  const createSecure = () => load('lib/db/secureTelemetry.ts', {
      '@supabase/supabase-js': { createClient: (url: string, key: string, options: { accessToken(): Promise<string> }) => {
        assert.equal(url, 'https://fixture.supabase.co');
        assert.equal(key, 'sb_publishable_fixture');
        assert.equal(typeof options.accessToken, 'function');
        return client;
      } }, '@noble/hashes/sha2.js': {},
      './telemetryAuth': { telemetryProject: { url: 'https://fixture.supabase.co', key: 'sb_publishable_fixture' }, telemetryAuth: { cachedCredential: () => credential } }, './cloudWrites': { serializeCloudWrite: (fn: () => unknown) => fn() }, './database': { getDatabase: async () => db }, '../buildProfile': setting,
    });
  let secure: any;
  try { secure = createSecure(); } finally { process.env = env; }
  const policy = load('lib/db/telemetryPolicy.ts', { '../buildProfile': setting, './secureTelemetry': secure, './database': never });
  assert.equal(await policy.telemetryMode(driver), 'held');
  assert.equal(await secure.approveSecureTelemetry(driver), false);
  assert.equal(await policy.telemetryMode(driver), 'held');
  credential = { userId: account, token: 'fake', revision: 1 };
  settings.delete(setting.TELEMETRY_HOLD_KEY);
  verify = true;
  assert.equal(await policy.telemetryMode(driver), 'held');
  verify = false;
  assert.equal(await secure.approveSecureTelemetry(driver), false);
  verify = true;
  assert.equal(await secure.approveSecureTelemetry(driver), true);
  assert.equal(await policy.telemetryMode(driver), 'available');
  assert.equal(await policy.telemetryMode(other), 'held');
  await assert.rejects(policy.guardTelemetryFetch(never)('https://test.invalid/'));
  reject = true;
  await assert.rejects(secure.writeSecureTelemetry(driver, 'driver_profiles', [{ id: driver }]), /network interrupted/);
  assert.ok(![...settings.keys()].some(key => key.startsWith('telemetry_rev')));
  reject = false;
  assert.equal(await secure.writeSecureTelemetry(driver, 'driver_profiles', [{ id: driver }]), null);
  assert.equal(uploads, 2);
  process.env = { ...env, EXPO_PUBLIC_SUPABASE_URL: 'https://ask-fixture.supabase.co', EXPO_PUBLIC_TELEMETRY_SUPABASE_URL: 'https://fixture.supabase.co', EXPO_PUBLIC_TELEMETRY_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture' };
  let relaunched: any;
  try { relaunched = createSecure(); } finally { process.env = env; }
  assert.equal((await relaunched.secureApproval(driver))?.driver, driver);
  credential = { userId: otherAccount, token: 'different', revision: 2 };
  assert.equal(await relaunched.secureApproval(driver), null);
  credential = null;
  assert.equal(await relaunched.secureApproval(driver), null);
  assert.equal(await policy.telemetryMode(driver), 'held');
  assert.ok(await secure.writeSecureTelemetry(driver, 'driver_profiles', [{ id: driver }]));
  assert.equal(uploads, 2);
  credential = { userId: account, token: 'refreshed', revision: 3 };
  assert.ok(await relaunched.secureApproval(driver));
  await secure.pauseSecureTelemetry();
  assert.equal(credential.userId, account);
  assert.equal(await relaunched.secureApproval(driver), null);
  assert.equal(settings.get(setting.TELEMETRY_HOLD_KEY), 'true');
});

test('v8 catch-up retries children of previously synced drives without processing deletions', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    sqlite.exec(`
      pragma user_version=8;
      create table drive_sessions(id text, profile_id text, status text, sync_status text, started_at text);
      create table telemetry_events(session_id text, sync_status text);
      create table drive_alerts(session_id text, sync_status text);
      create table session_archives(session_id text, sync_status text);
      create table threshold_history(profile_id text, sync_status text);
      insert into drive_sessions values ('old','owner','completed','synced','1'), ('foreign','other','completed','local','2');
      insert into session_archives values ('old','local');
    `);
    let failure = true;
    let called = 0;
    const sync = load('lib/db/sync.ts', {
      './telemetryPolicy': { telemetryAllowed: async () => true }, '../buildProfile': setting,
      './secureTelemetry': { secureApproval: async () => ({ driver: 'owner' }) },
      './database': { getDatabase: async () => ({ getAllAsync: (sql: string, args: string[]) => sqlite.prepare(sql).all(...args) }) },
      './profileSync': { syncProfiles: async () => ({ profiles: 0, errors: [] }) },
      './liveSync': { LiveUploader: class {
        status = { lastError: '' };
        async finish(id: string) {
          called++;
          assert.equal(id, 'old');
          if (failure) this.status.lastError = 'Offline';
          else sqlite.exec("update session_archives set sync_status='synced'");
        }
      } },
    });
    assert.equal((await sync.syncToSupabase()).sessions, 0);
    failure = false;
    assert.equal((await sync.syncToSupabase()).sessions, 1);
    assert.equal((await sync.syncToSupabase()).sessions, 0);
    assert.equal(called, 2);
    assert.equal(sqlite.prepare('select count(*) as n from drive_sessions').get()?.n, 2);
  } finally { sqlite.close(); }
});

test('staged PostgreSQL allows owner streaming, withholds other drivers and preserves conflicting rows', async () => {
  const pg = new PGlite();
  try {
    await pg.exec(`
      create role anon; create role authenticated;
      create schema auth;
      create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as
      $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as
      $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth to authenticated;
      create table incidents(id integer);
      create table test_readings(id integer);
      insert into incidents values (1);
      insert into test_readings values (1);
      grant all on incidents,test_readings to anon,authenticated;
      create publication supabase_realtime for table incidents,test_readings;
      insert into auth.users values ('${account}'),('${otherAccount}');
      create table driver_profiles(id uuid primary key, display_name text);
      create table drive_sessions(id uuid primary key, profile_id uuid references driver_profiles, status text);
      create table telemetry_events(id uuid primary key, session_id uuid references drive_sessions, bpm integer);
      create table drive_alerts(id uuid primary key, session_id uuid references drive_sessions);
      create table session_archives(session_id uuid primary key references drive_sessions, sha256 text, storage_path text);
      create table threshold_history(id uuid primary key, profile_id uuid references driver_profiles);
      create view active_sessions as select * from drive_sessions;
      create view session_summaries as select * from drive_sessions;
      create view driver_baselines as select * from driver_profiles;
      create schema storage;
      create table storage.buckets(id text primary key, public boolean);
      insert into storage.buckets values ('session-archives',false);
      create table storage.objects(bucket_id text, name text, primary key(bucket_id,name));
      alter table storage.objects enable row level security;
      grant usage on schema storage to anon,authenticated;
      grant all on storage.objects to anon,authenticated;
      create policy legacy on storage.objects for all using (true) with check (true);
      insert into driver_profiles values ('${other}','Existing');
    `);
    await pg.exec(source('supabase/release-review/secure-telemetry-v1.sql'));
    await pg.exec(`insert into secure_telemetry_private.owners values ('${driver}','${account}'),('${other}','${otherAccount}')`);
    const signIn = (id: string) => pg.exec(`reset role; set role authenticated; set request.jwt.claim.sub='${id}'; set request.jwt.claims='{"app_metadata":{"telemetry_enrolled":true}}';`);
    const push = (table: string, row: object, revision: string | null = null, owner = driver) =>
      pg.query<{ result: string[] }>('select public.write_secure_telemetry_v1($1::uuid,$2,$3::jsonb) as result', [owner, table, JSON.stringify([{ row, revision }])]);
    await pg.exec('set role anon');
    await assert.rejects(pg.query('select * from telemetry_events'));
    await assert.rejects(pg.query('select * from incidents'));
    await assert.rejects(pg.query('select * from test_readings'));
    assert.equal((await pg.query("select * from storage.objects where bucket_id='session-archives'")).rows.length, 0);
    await signIn(account);
    const profile = { id: driver, display_name: 'Synthetic' };
    assert.deepEqual((await push('driver_profiles', profile)).rows[0].result, ['1']);
    assert.deepEqual((await push('driver_profiles', profile)).rows[0].result, ['1']);
    await push('drive_sessions', { id: drive, profile_id: driver, status: 'active' });
    assert.deepEqual((await push('drive_sessions', { id: drive, profile_id: driver, status: 'completed' }, '1')).rows[0].result, ['2']);
    const reading = { id: '50000000-0000-4000-8000-000000000005', session_id: drive, bpm: 72 };
    assert.deepEqual((await push('telemetry_events', reading)).rows[0].result, ['1']);
    assert.deepEqual((await push('telemetry_events', reading)).rows[0].result, ['1']);
    assert.equal((await pg.query('select * from telemetry_events')).rows.length, 1);
    await assert.rejects(push('telemetry_events', { ...reading, bpm: 73 }), /Conflicting remote revision/);
    assert.equal((await pg.query('select * from session_summaries')).rows.length, 1);
    const sha = 'a'.repeat(64);
    const path = drive + '-' + sha + '.ppga';
    await assert.rejects(push('session_archives', { session_id: drive, sha256: sha, storage_path: path }), /not been accepted/);
    await pg.query("insert into storage.objects values ('session-archives',$1)", [path]);
    assert.deepEqual((await push('session_archives', { session_id: drive, sha256: sha, storage_path: path })).rows[0].result, ['1']);
    await pg.query("delete from storage.objects where bucket_id='session-archives'");
    assert.equal((await pg.query('select * from storage.objects')).rows.length, 1);
    await assert.rejects(pg.query('delete from drive_sessions'));
    await pg.exec(`set request.jwt.claims='{}'`);
    assert.equal((await pg.query('select * from telemetry_events')).rows.length, 0);
    await assert.rejects(push('telemetry_events', reading), /Telemetry authorization/);
    await signIn(otherAccount);
    assert.equal((await pg.query('select * from active_sessions')).rows.length, 0);
    assert.equal((await pg.query('select * from storage.objects')).rows.length, 0);
    await assert.rejects(push('telemetry_events', reading, null, other), /Telemetry authorization/);
    await assert.rejects(push('driver_profiles', { id: other, display_name: 'Overwrite' }, null, other), /Conflicting remote revision/);
    await pg.exec(`reset role; insert into secure_telemetry_private.viewers values ('${driver}','${otherAccount}');`);
    assert.equal((await pg.query('select * from incidents')).rows.length, 1);
    assert.equal((await pg.query('select * from test_readings')).rows.length, 1);
    assert.equal((await pg.query("select * from pg_publication_tables where pubname='supabase_realtime'")).rows.length, 0);
    await signIn(otherAccount);
    assert.equal((await pg.query('select * from telemetry_events')).rows.length, 1);
    assert.equal((await pg.query("select * from storage.objects where bucket_id='session-archives'")).rows.length, 1);
    assert.equal((await pg.query<{ allowed: boolean }>("select public.verify_secure_telemetry_v1($1::uuid) as allowed", [driver])).rows[0].allowed, false);
    await assert.rejects(push('telemetry_events', reading), /Telemetry authorization/);
    await assert.rejects(pg.query("insert into storage.objects values ('session-archives',$1)", [drive + '-' + 'b'.repeat(64) + '.ppga']));
    await pg.exec(`set request.jwt.claims='{"is_anonymous":true}'`);
    assert.equal((await pg.query('select * from telemetry_events')).rows.length, 0);
    await pg.exec(`set request.jwt.claims='{"app_metadata":{"telemetry_enrolled":true}}'`);
    assert.equal((await pg.query<{display_name:string}>('select display_name from driver_profiles where id=$1', [other])).rows[0].display_name, 'Existing');
  } finally { await pg.close(); }
});

test('secure live uploader sequences parent writes, defers failed waveform, and acknowledges confirmed retry', async () => {
  const calls: string[] = [];
  const status = new Map<string, string>();
  let finished = false;
  let archiveFailure = true;
  const sqlite = {
    getFirstAsync: async (sql: string) => sql.includes('drive_sessions')
      ? { id: drive, profile_id: driver, status: finished ? 'completed' : 'active', started_at: '2026-01-01', storage_mode: 'full' }
      : { id: driver },
    getAllAsync: async (sql: string) => sql.includes('telemetry_events') && !status.has('telemetry_events')
      ? [{ id: 'reading', bpm: 75, session_id: drive }] : [],
    runAsync: async (sql: string) => {
      const name = /^UPDATE (\w+)/.exec(sql)?.[1];
      assert.ok(name);
      status.set(name, 'synced');
    },
  };
  const { LiveUploader } = load('lib/db/liveSync.ts', {
    '../buildProfile': setting,
    './telemetryPolicy': { telemetryAllowed: async (profileId: string) => profileId === driver },
    './secureTelemetry': {
      writeSecureTelemetry: async (_: string, table: string) => { calls.push(table); return null; },
      uploadSecureArchive: async () => { calls.push('storage'); return archiveFailure ? { message: 'offline' } : null; },
    },
    './cloudWrites': { serializeCloudWrite: (fn: () => unknown) => fn() },
    '../supabase': { supabase: { from: never, storage: never } },
    './database': { getDatabase: async () => sqlite },
    './profileEditing': { cloudProfile: (p: unknown) => p },
    './repositories': {},
    '../archive/archiveStore': {
      archiveInfo: async () => ({ sha256: 'a'.repeat(64), sync_status: status.get('session_archives') ?? 'local' }),
      archiveBytes: async () => new Uint8Array([1, 2, 3]),
    },
  });
  const uploader = new LiveUploader(() => 'streaming');
  try {
    uploader.follow(drive);
    await uploader.running;
    assert.deepEqual(calls, ['driver_profiles', 'drive_sessions', 'telemetry_events']);
    finished = true;
    await uploader.finish(drive);
    assert.equal(uploader.status.archive, 'failed');
    assert.equal(status.has('drive_sessions'), false);
    assert.equal(status.has('session_archives'), false);
    archiveFailure = false;
    await uploader.finish(drive);
    assert.deepEqual(calls.slice(-4), ['driver_profiles', 'drive_sessions', 'storage', 'session_archives']);
    assert.equal(status.get('session_archives'), 'synced');
    assert.equal(status.get('drive_sessions'), 'synced');
    assert.equal(calls.filter(x => x === 'telemetry_events').length, 1);
  } finally { uploader.stop(); }
});

test('secure release never processes an existing cloud deletion queue even after authorization', async () => {
  const deletion = load('lib/db/deletion.ts', {
    '../buildProfile': setting,
    './telemetryPolicy': { telemetryAllowed: async () => true },
    '../supabase': { supabase: { from: never } },
    './database': { getDatabase: never },
    './repositories': { getSetting: async () => '[{"table":"driver_profiles","id":"synthetic","files":[]}]', setSetting: never },
    './cloudWrites': { serializeCloudWrite: (fn: () => unknown) => fn() },
    '../onboarding/driverProgress': {}, './profileEditing': {}, './liveSync': {},
  });
  assert.equal(await deletion.processPendingDeletes(), 0);
  assert.equal(await deletion.pendingDeleteCount(), 1);
});
