import { sha256 } from '@noble/hashes/sha2.js';
import { createClient } from '@supabase/supabase-js';
import { sensiCloudAuth } from '../assistant/phoneCloudAuth';
import { serializeCloudWrite } from './cloudWrites';
import { TELEMETRY_HOLD_KEY } from '../buildProfile';
import { getDatabase } from './database';

const APPROVAL = 'secure_telemetry_same_project_v1_approval';
// Match the Ask Sensi endpoint and public key. Telemetry owns no Auth session.
const url = process.env.EXPO_PUBLIC_SUPABASE_URL;
const key = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
const configured = !!(url && /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(url) && key?.startsWith('sb_publishable_'));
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
type Credential = NonNullable<ReturnType<typeof sensiCloudAuth.cachedCredential>>;
let generation = 0;
let blocked = false;
let verification: { token: string; driver: string; until: number; pending: Promise<boolean> } | undefined;

function sameCredential(credential: Credential) {
  const current = sensiCloudAuth.cachedCredential();
  return current?.userId === credential.userId && current.token === credential.token &&
    current.revision === credential.revision;
}

function permissionCurrent(permission: { credential: Credential; epoch: number }) {
  return !blocked && permission.epoch === generation && sameCredential(permission.credential);
}

async function verifyOwner(token: string, driver: string): Promise<boolean> {
  if (!configured) return false;
  if (!verification || verification.token !== token || verification.driver !== driver || verification.until <= Date.now()) {
    const pending = (async () => {
      const { data, error } = await operation(token).rpc('verify_secure_telemetry_v1', { driver });
      return !error && data === true;
    })().catch(() => false);
    verification = { token, driver, until: Date.now() + 60_000, pending };
    void pending.then(ok => { if (!ok && verification?.pending === pending) verification = undefined; });
  }
  return verification.pending;
}

export async function secureApproval(profileId?: string) {
  const credential = sensiCloudAuth.cachedCredential();
  if (!configured || blocked || !credential) return null;
  const epoch = generation;
  const current = { credential, epoch };
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ value: string }>("SELECT value FROM app_settings WHERE key = ? AND NOT EXISTS (SELECT 1 FROM app_settings WHERE key = ? AND value = 'true')", [APPROVAL, TELEMETRY_HOLD_KEY]);
  const approval = row?.value.split(':');
  if (!permissionCurrent(current) || approval?.length !== 2 || approval[0] !== credential.userId || (profileId && approval[1] !== profileId)) return null;
  if (!await verifyOwner(credential.token, approval[1]) || !permissionCurrent(current)) return null;
  return { ...current, account: credential.userId, driver: approval[1], token: credential.token };
}

async function setHold(approval?: string) {
  const db = await getDatabase();
  await db.withExclusiveTransactionAsync(async tx => {
    if (approval) {
      await tx.runAsync('INSERT OR REPLACE INTO app_settings(key,value) VALUES (?,?)', [APPROVAL, approval]);
      await tx.runAsync('DELETE FROM app_settings WHERE key = ?', [TELEMETRY_HOLD_KEY]);
    } else {
      await tx.runAsync('DELETE FROM app_settings WHERE key = ?', [APPROVAL]);
      await tx.runAsync('INSERT OR REPLACE INTO app_settings(key,value) VALUES (?,?)', [TELEMETRY_HOLD_KEY, 'true']);
    }
  });
}

export async function approveSecureTelemetry(profileId: string) {
  if (!configured) return false;
  const credential = sensiCloudAuth.cachedCredential();
  blocked = true;
  const request = ++generation;
  verification = undefined;
  return serializeCloudWrite(async () => {
    if (request !== generation) return false;
    await setHold();
    if (!credential || !sameCredential(credential) || request !== generation ||
        !await verifyOwner(credential.token, profileId) || !sameCredential(credential) || request !== generation) return false;
    await setHold(credential.userId + ':' + profileId);
    if (request !== generation || !sameCredential(credential)) {
      await setHold();
      return false;
    }
    blocked = false;
    return true;
  });
}

export async function pauseSecureTelemetry() {
  blocked = true;
  generation++;
  verification = undefined;
  await serializeCloudWrite(() => setHold());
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
  if (!permissionCurrent(permission)) return { message: 'Telemetry authorization changed.' };
  const { data, error } = await operation(permission.token).rpc('write_secure_telemetry_v1', {
    driver, target: table, entries,
  });
  if (error || !permissionCurrent(permission) || !Array.isArray(data) || data.length !== rows.length ||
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
  if (!result.error) return permissionCurrent(permission) ? null : { message: 'Telemetry authorization changed.' };
  // Retries may encounter a blob already accepted before a metadata failure.
  const existing = await storage.download(path);
  if (!existing.data || existing.data.size !== bytes.byteLength) return { message: 'Waveform upload is still pending.' };
  const received = new Uint8Array(await readBlob(existing.data));
  if (received.some((byte, index) => byte !== expected[index])) return { message: 'Cloud waveform conflicts with the local archive.' };
  return permissionCurrent(permission) ? null : { message: 'Telemetry authorization changed.' };
}

export async function readSecureTelemetry(driver: string, session: string, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error('Invalid telemetry offset.');
  const permission = await secureApproval(driver);
  if (!permission) throw Error('Telemetry authorization is unavailable.');
  const api = operation(permission.token);
  const parent = await api.from('drive_sessions').select('id').eq('id', session).eq('profile_id', driver).maybeSingle();
  if (!parent.data || parent.error || !permissionCurrent(permission)) throw Error('Drive is unavailable.');
  const result = await api.from('telemetry_events').select('*').eq('session_id', session).order('sequence_number').order('id').range(offset, offset + 999);
  if (result.error || !permissionCurrent(permission)) throw Error('Cloud readings are unavailable.');
  return result.data;
}

export async function readSecureArchive(driver: string, session: string) {
  const permission = await secureApproval(driver);
  if (!permission) throw Error('Telemetry authorization is unavailable.');
  const api = operation(permission.token);
  const parent = await api.from('drive_sessions').select('id').eq('id', session).eq('profile_id', driver).maybeSingle();
  if (!parent.data || parent.error || !permissionCurrent(permission)) throw Error('Drive is unavailable.');
  const { data, error } = await api.from('session_archives').select('storage_path,sha256').eq('session_id', session).maybeSingle();
  if (error || !data || !permissionCurrent(permission)) throw Error('Waveform is unavailable.');
  const archive = await api.storage.from('session-archives').download(data.storage_path);
  if (archive.error || !archive.data || !permissionCurrent(permission)) throw Error('Waveform is unavailable.');
  const bytes = new Uint8Array(await readBlob(archive.data));
  if (digestArchive(bytes) !== data.sha256 || !permissionCurrent(permission)) throw Error('Waveform verification failed.');
  return bytes;
}
