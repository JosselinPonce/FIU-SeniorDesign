import { sha256 } from '@noble/hashes/sha2.js';
import { createClient } from '@supabase/supabase-js';
import { TELEMETRY_HOLD_KEY } from '../buildProfile';
import { getDatabase } from './database';

const APPROVAL = 'secure_telemetry_v1_approval';
const url = process.env.EXPO_PUBLIC_TELEMETRY_SUPABASE_URL;
const key = process.env.EXPO_PUBLIC_TELEMETRY_SUPABASE_PUBLISHABLE_KEY;
const boundedFetch: typeof fetch = async (input, init) => {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const signal = init?.signal;
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 12000);
  try { return await fetch(input, { ...init, signal: controller.signal }); }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
};
const client = url && /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(url) && key?.startsWith('sb_publishable_') ? createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: boundedFetch },
}) : null;

let account: string | null = null;
let generation = 0;
let enabledSession = false;
client?.auth.onAuthStateChange((event, session) => {
  const next = session?.user.id ?? null;
  if (event === 'SIGNED_OUT' || next !== account) { generation++; enabledSession = false; }
  account = next;
});

export async function secureApproval(profileId?: string) {
  const current = account;
  const epoch = generation;
  if (!client || !current || !enabledSession) return null;
  const { data } = await client.auth.getSession();
  if (!data.session || !data.session.expires_at || data.session.expires_at <= Date.now() / 1000 || data.session.user.id !== current || epoch !== generation) return null;
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ value: string }>("SELECT value FROM app_settings WHERE key = ? AND NOT EXISTS (SELECT 1 FROM app_settings WHERE key = ? AND value = 'true')", [APPROVAL, TELEMETRY_HOLD_KEY]);
  const approval = row?.value.split(':');
  if (epoch !== generation || approval?.length !== 2 || approval[0] !== current || (profileId && approval[1] !== profileId)) return null;
  return { account: current, driver: approval[1], token: data.session.access_token, epoch };
}

export async function approveSecureTelemetry(profileId: string, email: string, password: string) {
  if (!client) return false;
  enabledSession = false;
  generation++;
  const db = await getDatabase();
  await db.runAsync('DELETE FROM app_settings WHERE key = ?', [APPROVAL]);
  const response = await client.auth.signInWithPassword({ email: email.trim(), password });
  const session = response.data.session;
  if (response.error || !session) return false;
  const { data, error } = await client.rpc('verify_secure_telemetry_v1', { driver: profileId });
  if (error || data !== true || account !== session.user.id) return false;
  const epoch = generation;
  await db.withExclusiveTransactionAsync(async tx => {
    await tx.runAsync('INSERT OR REPLACE INTO app_settings(key,value) VALUES (?,?)', [APPROVAL, session.user.id + ':' + profileId]);
    await tx.runAsync('DELETE FROM app_settings WHERE key = ?', [TELEMETRY_HOLD_KEY]);
  });
  enabledSession = epoch === generation && account === session.user.id;
  return enabledSession;
}

export async function pauseSecureTelemetry() {
  enabledSession = false;
  generation++;
  const db = await getDatabase();
  await db.withExclusiveTransactionAsync(async tx => {
    await tx.runAsync('DELETE FROM app_settings WHERE key = ?', [APPROVAL]);
    await tx.runAsync('INSERT OR REPLACE INTO app_settings(key,value) VALUES (?,?)', [TELEMETRY_HOLD_KEY, 'true']);
  });
  await client?.auth.signOut({ scope: 'local' });
}

type Row = Record<string, unknown>;
function operation(token: string) {
  if (!key || !url) throw Error('Telemetry configuration unavailable.');
  return createClient(url, key, {
    accessToken: async () => token,
    global: { fetch: boundedFetch },
  });
}

export async function writeSecureTelemetry(driver: string, table: string, rows: Row[]) {
  const permission = await secureApproval(driver);
  if (!permission) return { message: 'Telemetry authorization is unavailable.' };
  const db = await getDatabase();
  const id = (row: Row) => String(row.id ?? row.session_id);
  const revisionKey = (row: Row) => 'telemetry_rev:' + permission.account + ':' + table + ':' + id(row);
  const entries = await Promise.all(rows.map(async row => {
    const revision = await db.getFirstAsync<{ value: string }>('SELECT value FROM app_settings WHERE key = ?', [revisionKey(row)]);
    return { row, revision: revision?.value ?? null };
  }));
  if (permission.epoch !== generation) return { message: 'Telemetry authorization changed.' };
  const { data, error } = await operation(permission.token).rpc('write_secure_telemetry_v1', {
    driver, target: table, entries,
  });
  if (error || permission.epoch !== generation || !Array.isArray(data) || data.length !== rows.length ||
      !data.every(r => typeof r === 'string' && /^[1-9][0-9]*$/.test(r))) {
    return { message: 'Cloud upload paused. Check account access or resolve a conflicting cloud record.' };
  }
  await db.withExclusiveTransactionAsync(async tx => {
    for (let i = 0; i < rows.length; i++) {
      await tx.runAsync('INSERT OR REPLACE INTO app_settings(key,value) VALUES (?,?)', [revisionKey(rows[i]), data[i]]);
    }
  });
  return null;
}

function digestArchive(bytes: Uint8Array) {
  return Array.from(sha256(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

function readBlob(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(Error('Waveform could not be read.'));
    };
    reader.readAsArrayBuffer(blob);
  });
}

export async function uploadSecureArchive(driver: string, session: string, sha: string, bytes: ArrayBuffer) {
  const permission = await secureApproval(driver);
  if (!permission) return { message: 'Telemetry authorization is unavailable.' };
  const expected = new Uint8Array(bytes);
  if (digestArchive(expected) !== sha) return { message: 'Local waveform verification failed.' };
  const path = session + '-' + sha + '.ppga';
  const storage = operation(permission.token).storage.from('session-archives');
  const result = await storage.upload(path, bytes, { contentType: 'application/octet-stream', upsert: false });
  if (!result.error) return permission.epoch === generation ? null : { message: 'Telemetry authorization changed.' };
  // Retries may encounter a blob already accepted before a metadata failure.
  const existing = await storage.download(path);
  if (!existing.data || existing.data.size !== bytes.byteLength) return { message: 'Waveform upload is still pending.' };
  const received = new Uint8Array(await readBlob(existing.data));
  if (received.some((byte, index) => byte !== expected[index])) return { message: 'Cloud waveform conflicts with the local archive.' };
  return permission.epoch === generation ? null : { message: 'Telemetry authorization changed.' };
}

export async function readSecureTelemetry(driver: string, session: string, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error('Invalid telemetry offset.');
  const permission = await secureApproval(driver);
  if (!permission) throw Error('Telemetry authorization is unavailable.');
  const api = operation(permission.token);
  const parent = await api.from('drive_sessions').select('id').eq('id', session).eq('profile_id', driver).maybeSingle();
  if (!parent.data || parent.error || permission.epoch !== generation) throw Error('Drive is unavailable.');
  const result = await api.from('telemetry_events').select('*').eq('session_id', session).order('sequence_number').order('id').range(offset, offset + 999);
  if (result.error || permission.epoch !== generation) throw Error('Cloud readings are unavailable.');
  return result.data;
}

export async function readSecureArchive(driver: string, session: string) {
  const permission = await secureApproval(driver);
  if (!permission) throw Error('Telemetry authorization is unavailable.');
  const api = operation(permission.token);
  const parent = await api.from('drive_sessions').select('id').eq('id', session).eq('profile_id', driver).maybeSingle();
  if (!parent.data || parent.error || permission.epoch !== generation) throw Error('Drive is unavailable.');
  const { data, error } = await api.from('session_archives').select('storage_path,sha256').eq('session_id', session).maybeSingle();
  if (error || !data || permission.epoch !== generation) throw Error('Waveform is unavailable.');
  const archive = await api.storage.from('session-archives').download(data.storage_path);
  if (archive.error || !archive.data || permission.epoch !== generation) throw Error('Waveform is unavailable.');
  const bytes = new Uint8Array(await readBlob(archive.data));
  if (digestArchive(bytes) !== data.sha256 || permission.epoch !== generation) throw Error('Waveform verification failed.');
  return bytes;
}
