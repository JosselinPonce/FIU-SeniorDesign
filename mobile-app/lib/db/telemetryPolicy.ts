import { STANDALONE_DEMO, SECURE_TELEMETRY_RELEASE, TELEMETRY_HOLD_KEY } from '../buildProfile';
import { getDatabase } from './database';

export type TelemetryMode = 'available' | 'standalone' | 'held';

export async function telemetryMode(profileId?: string): Promise<TelemetryMode> {
  if (SECURE_TELEMETRY_RELEASE) {
    try { return await (await import('./secureTelemetry')).secureApproval(profileId) ? 'available' : 'held'; }
    catch { return 'held'; }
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
