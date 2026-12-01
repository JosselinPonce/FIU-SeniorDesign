import { STANDALONE_DEMO, SECURE_TELEMETRY_RELEASE, SHOWCASE_DIRECT_TELEMETRY, TELEMETRY_HOLD_KEY } from '../buildProfile';
import { getDatabase } from './database';

export type TelemetryMode = 'available' | 'standalone' | 'held';

const showcaseApproval = 'showcase_direct_telemetry_driver';
export const isTelemetryUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

export async function showcaseTelemetryDriver(): Promise<string | undefined> {
  if (!SHOWCASE_DIRECT_TELEMETRY) return;
  try {
    const db = await getDatabase();
    const approval = await db.getFirstAsync<{ value: string }>(
      'SELECT s.value FROM app_settings s JOIN driver_profiles p ON p.id = s.value WHERE s.key = ?', [showcaseApproval]);
    return isTelemetryUuid(approval?.value) ? approval.value : undefined;
  } catch { return undefined; }
}

export async function setShowcaseTelemetryConsent(driver?: string) {
  const { serializeCloudWrite } = await import('./cloudWrites');
  return serializeCloudWrite(async () => {
    if (!SHOWCASE_DIRECT_TELEMETRY || (driver !== undefined && !isTelemetryUuid(driver))) return false;
    const db = await getDatabase();
    if (!driver) {
      await db.runAsync('DELETE FROM app_settings WHERE key = ?', [showcaseApproval]);
      return true;
    }
    const result = await db.runAsync('INSERT OR REPLACE INTO app_settings(key,value) SELECT ?,id FROM driver_profiles WHERE id = ?', [showcaseApproval, driver]);
    return result.changes === 1;
  });
}

export async function telemetryMode(profileId?: string): Promise<TelemetryMode> {
  if (SECURE_TELEMETRY_RELEASE) {
    try { return await (await import('./secureTelemetry')).secureApproval(profileId) ? 'available' : 'held'; }
    catch { return 'held'; }
  }
  if (SHOWCASE_DIRECT_TELEMETRY) {
    const approved = await showcaseTelemetryDriver();
    return approved && (!profileId || profileId === approved) ? 'available' : 'held';
  }
  if (STANDALONE_DEMO) return 'standalone';
  try {
    const db = await getDatabase();
    const hold = await db.getFirstAsync<{ value: string }>('SELECT value FROM app_settings WHERE key = ?', [TELEMETRY_HOLD_KEY]);
    return hold?.value === 'true' ? 'held' : 'available';
  } catch { return 'held'; }
}

export async function telemetryAllowed(profileId?: string): Promise<boolean> {
  return await telemetryMode(profileId) === 'available';
}

/** Called only after explicit confirmation in a non-demo build. */
export async function resumeTelemetry(): Promise<boolean> {
  if (STANDALONE_DEMO || SECURE_TELEMETRY_RELEASE) return false;
  const db = await getDatabase();
  await db.runAsync('DELETE FROM app_settings WHERE key = ?', [TELEMETRY_HOLD_KEY]);
  return true;
}

/** Boundary around every transport operation on the shared telemetry client. */
export function guardTelemetryFetch(fetcher: typeof fetch): typeof fetch {
  return async (input, init) => {
    if (SECURE_TELEMETRY_RELEASE || !await telemetryAllowed()) throw new Error('Shared telemetry synchronization is disabled.');
    return fetcher(input, init);
  };
}
