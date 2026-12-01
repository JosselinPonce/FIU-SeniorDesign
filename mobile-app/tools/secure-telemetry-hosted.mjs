import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

const { TELEMETRY_STAGING_REF: ref, TELEMETRY_STAGING_PUBLISHABLE_KEY: key,
  TELEMETRY_STAGING_OWNER_EMAIL: ownerEmail, TELEMETRY_STAGING_OTHER_EMAIL: otherEmail,
  TELEMETRY_STAGING_ENROLLMENT_CODE: enrollmentCode, TELEMETRY_STAGING_TEST_PASSWORD: password,
  TELEMETRY_STAGING_VIEWER_EMAIL: viewerEmail, TELEMETRY_STAGING_TEST_DRIVER: driver,
} = process.env;
assert.match(ref ?? '', /^[a-z0-9]{20}$/);
assert.notEqual(ref, 'zikvdzzxdmusnmpljxsh', 'Production is forbidden');
assert.match(key ?? '', /^sb_publishable_/);
assert.ok(ownerEmail?.endsWith('@example.net') && otherEmail?.endsWith('@example.net') && viewerEmail?.endsWith('@example.net') && password && driver && /^\d{6,10}$/.test(enrollmentCode ?? ''));
const url = 'https://' + ref + '.supabase.co';
const options = { auth: { persistSession: false, autoRefreshToken: false } };
const storageValues = new Map();
const ownerOptions = { auth: { ...options.auth, persistSession: true, storageKey: 'staging-telemetry-test',
  storage: { getItem: key => storageValues.get(key) ?? null, setItem: (key, value) => storageValues.set(key, value), removeItem: key => storageValues.delete(key) },
} };
let owner = createClient(url, key, ownerOptions);
const other = createClient(url, key, options);
const anon = createClient(url, key, options);
const viewer = createClient(url, key, options);
const ok = ({ data, error }) => { assert.ok(!error, 'Hosted test request rejected'); return data; };
const deny = ({ error }) => assert.ok(error, 'Expected server rejection');
const drive = randomUUID();
const readingId = randomUUID();
const write = (api, target, row, revision = null) =>
  api.rpc('write_secure_telemetry_v1', { driver, target, entries: [{ row, revision }] });
const marker = name => console.log('PASS', name);

try {
  const enrollment = { email: ownerEmail, token: enrollmentCode, type: 'email' };
  const auth = ok(await owner.auth.verifyOtp(enrollment));
  assert.equal(auth.user.app_metadata.telemetry_enrolled, true);
  deny(await anon.auth.verifyOtp(enrollment));
  owner = createClient(url, key, ownerOptions);
  assert.equal(ok(await owner.auth.getSession()).session.user.id, auth.user.id);
  ok(await viewer.auth.signInWithPassword({ email: viewerEmail, password }));
  ok(await other.auth.signInWithPassword({ email: otherEmail, password }));
  assert.equal(ok(await owner.rpc('verify_secure_telemetry_v1', { driver })), true);
  assert.equal(ok(await other.rpc('verify_secure_telemetry_v1', { driver })), false);
  assert.equal(ok(await viewer.rpc('verify_secure_telemetry_v1', { driver })), false);
  deny(await anon.rpc('verify_secure_telemetry_v1', { driver }));
  const invalid = createClient(url, key, { accessToken: async () => auth.session.access_token.slice(0,-5) + 'wrong' });
  deny(await invalid.rpc('verify_secure_telemetry_v1', { driver }));
  marker('authenticated ownership, unrelated user, anonymous and invalid token');

  const profile = { id: driver, display_name: 'Synthetic staging driver' };
  assert.deepEqual(ok(await write(owner, 'driver_profiles', profile)), ['1']);
  assert.deepEqual(ok(await write(owner, 'driver_profiles', profile)), ['1']);
  deny(await write(owner, 'driver_profiles', { ...profile, display_name: 'Conflict' }));
  deny(await write(other, 'driver_profiles', profile));
  deny(await owner.from('driver_profiles').update({ display_name: 'Bypass' }).eq('id', driver));
  deny(await anon.from('driver_profiles').select('id').eq('id', driver));
  assert.equal(ok(await other.from('driver_profiles').select('id').eq('id', driver)).length, 0);
  marker('profile acceptance, revision conflict, direct REST and RPC isolation');

  async function subscribe(api, name, onReading) {
    await api.realtime.setAuth();
    const channel = api.channel(name).on('postgres_changes', {
      event: 'INSERT', schema: 'public', table: 'telemetry_events', filter: 'id=eq.' + readingId,
    }, onReading);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('Realtime subscription timed out: ' + name)), 10000);
      channel.subscribe(status => {
        if (status === 'SUBSCRIBED') { clearTimeout(timeout); resolve(); }
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') { clearTimeout(timeout); reject(Error(name + ': ' + status)); }
      });
    });
  }
  let foreign = 0, anonymous = 0, events = 0, viewerEvents = 0;
  await subscribe(owner, 'synthetic-owner-' + drive, () => { events++; });
  await subscribe(viewer, 'synthetic-viewer-' + drive, () => { viewerEvents++; });
  await subscribe(other, 'synthetic-other-' + drive, () => { foreign++; });
  try { await subscribe(anon, 'synthetic-anon-' + drive, () => { anonymous++; }); }
  catch { /* Server-side subscription rejection also denies delivery. */ }
  const started = new Date().toISOString();
  const parent = { id: drive, profile_id: driver, status: 'active', started_at: started, last_seen_at: started };
  assert.deepEqual(ok(await write(owner, 'drive_sessions', parent)), ['1']);
  const event = { id: readingId, session_id: drive, event_type: 'vitals', sequence_number: 1, bpm: 76, spo2: 98, received_at: started };
  assert.deepEqual(ok(await write(owner, 'telemetry_events', event)), ['1']);
  assert.deepEqual(ok(await write(owner, 'telemetry_events', event)), ['1']);
  for (let i = 0; i < 60 && (!events || !viewerEvents); i++) await new Promise(r => setTimeout(r, 250));
  assert.equal(events, 1, 'Owner should receive one Realtime reading');
  assert.equal(viewerEvents, 1, 'Viewer should receive one Realtime reading');
  assert.equal(foreign + anonymous, 0);
  marker('authorized live Realtime, no cross-driver or anonymous data, duplicate-safe replay');

  const saved = { ...parent, ended_at: new Date().toISOString(), status: 'completed', duration_seconds: 1 };
  assert.deepEqual(ok(await write(owner, 'drive_sessions', saved, '1')), ['2']);
  assert.equal(ok(await owner.from('session_summaries').select('session_id').eq('session_id', drive)).length, 1);
  assert.equal(ok(await other.from('drive_sessions').select('id').eq('id', drive)).length, 0);
  deny(await anon.from('drive_sessions').select('id'));
  assert.equal(ok(await viewer.from('session_summaries').select('session_id').eq('session_id', drive)).length, 1);
  assert.equal(ok(await viewer.from('telemetry_events').select('id').eq('id', readingId)).length, 1);
  deny(await write(viewer, 'drive_sessions', saved, '2'));
  deny(await owner.from('drive_sessions').delete().eq('id', drive));
  marker('saved drive visible in owned dashboard summary; REST deletion disabled');

  const alert = { id: randomUUID(), session_id: drive, kind: 'bpm_high', started_at: started };
  const interrupted = createClient(url, key, {
    accessToken: async () => auth.session.access_token,
    global: { fetch: async (input, init) => {
      await fetch(input, init);
      throw Error('Synthetic interruption after hosted acceptance');
    } },
  });
  const lostReply = await write(interrupted, 'drive_alerts', alert).then(result => !!result.error, () => true);
  assert.ok(lostReply);
  assert.deepEqual(ok(await write(owner, 'drive_alerts', alert)), ['1']);
  assert.equal(ok(await owner.from('drive_alerts').select('id').eq('id', alert.id)).length, 1);
  const threshold = { id: randomUUID(), profile_id: driver, at: started, reason: 'drive', drives: 1,
    learned: 0, mean: 76, sd: 2, high_warn: 110, low_warn: 45, spo2_warn: 90 };
  ok(await write(owner, 'threshold_history', threshold));
  assert.equal(ok(await other.from('threshold_history').select('id').eq('id', threshold.id)).length, 0);
  marker('alert lost acknowledgment recovery and owner-scoped threshold history');

  // Construct a valid PPGA file with the app codec on a designated synthetic session.
  const { foldArchive } = await import('../lib/archive/codec.ts');
  const { deflateRawSync, inflateRawSync } = await import('node:zlib');
  const bytes = foldArchive({ sessionId: drive, profileId: driver, startedAt: started, sampleRateHz: 100,
    createdBy: 'synthetic', endedAt: saved.ended_at }, [{
    seq: 1, espT0Ms: 0, receivedAtMs: Date.parse(started), sampleCount: 1, heartRate: 76, spo2: 98, flags: 0, quality: 90,
  }], [1], [2], { deflate: deflateRawSync, inflate: inflateRawSync });
  const sha = createHash('sha256').update(bytes).digest('hex');
  const path = drive + '-' + sha + '.ppga';
  const metadata = { session_id: drive, format: 'PPGA', format_version: 1, sample_rate_hz: 100,
    sample_count: 1, frame_count: 1, raw_bytes: 8, packed_bytes: bytes.length, sha256: sha, storage_path: path };
  deny(await write(owner, 'session_archives', metadata));
  ok(await owner.storage.from('session-archives').upload(path, bytes, { upsert: false }));
  ok(await write(owner, 'session_archives', metadata));
  const downloaded = ok(await owner.storage.from('session-archives').download(path));
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), Buffer.from(bytes));
  const viewerDownload = ok(await viewer.storage.from('session-archives').download(path));
  assert.deepEqual(Buffer.from(await viewerDownload.arrayBuffer()), Buffer.from(bytes));
  deny(await anon.storage.from('session-archives').download(path));
  deny(await other.storage.from('session-archives').download(path));
  deny(await other.storage.from('session-archives').upload(drive+'-'+'c'.repeat(64)+'.ppga', bytes));
  await owner.storage.from('session-archives').remove([path]);
  ok(await owner.storage.from('session-archives').download(path));
  marker('independent archive retry, round-trip hash, Storage scope and deletion block');
} finally {
  await Promise.all([owner.removeAllChannels(), other.removeAllChannels(), anon.removeAllChannels(), viewer.removeAllChannels()]);
}
