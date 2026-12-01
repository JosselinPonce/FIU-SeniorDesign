import { telemetryAllowed, showcaseTelemetryDriver } from './telemetryPolicy';
/**
 * Pushes locally recorded drives to Supabase.
 *
 * Design rules this follows, in order of importance:
 *
 * 1. **Local SQLite is the source of truth.** Sync is a background convenience.
 *    A failed upload must never lose or alter a recorded drive, so nothing here
 *    deletes local rows — it only advances `sync_status`.
 * 2. **Idempotent by construction.** Every row already carries a phone-generated
 *    UUID, so uploads are `upsert`s keyed on that id. Re-running after a partial
 *    failure re-sends the same rows harmlessly; no duplicates, no ID remapping.
 * 3. **Parents before children.** Profiles, then sessions, then telemetry, so a
 *    foreign key never points at a row that has not landed yet.
 * 4. **Manual catch-up.** The active session is streamed by liveSync.ts; this
 *    uploads whatever that missed (drives recorded offline, failed pushes).
 *    The app stays fully usable with the radio off either way.
 */
import { syncProfiles } from './profileSync';
import { getDatabase } from './database';
import { LiveUploader } from './liveSync';
import { SECURE_TELEMETRY_RELEASE, SHOWCASE_DIRECT_TELEMETRY } from '../buildProfile';

export type SyncResult = {
  profiles: number;
  sessions: number;
  events: number;
  errors: string[];
};

/**
 * Uploads every finished session that is still `local` -- drives recorded
 * with no signal, or whose final live push failed. Each goes through the same
 * path as the end of a live drive (LiveUploader.finish): profile, session,
 * telemetry, alerts, then the folded archive to Storage.
 *
 * Only *finished* sessions: an active one is being streamed live already.
 */
export async function syncToSupabase(profileId?: string): Promise<SyncResult> {
  if (SHOWCASE_DIRECT_TELEMETRY) profileId ??= await showcaseTelemetryDriver();
  if (SECURE_TELEMETRY_RELEASE) profileId = (await (await import('./secureTelemetry')).secureApproval(profileId).catch(() => null))?.driver;
  if (((SECURE_TELEMETRY_RELEASE || SHOWCASE_DIRECT_TELEMETRY) && !profileId) || !await telemetryAllowed(profileId)) return { profiles: 0, sessions: 0, events: 0, errors: [] };
  const db = await getDatabase();
  const pending = await db.getAllAsync<{ id: string; n: number }>(
    `SELECT s.id, (SELECT COUNT(*) FROM telemetry_events e
                   WHERE e.session_id = s.id AND e.sync_status = 'local') AS n
     FROM drive_sessions s
     WHERE (s.sync_status = 'local'
       OR EXISTS (SELECT 1 FROM telemetry_events WHERE session_id=s.id AND sync_status='local')
       OR EXISTS (SELECT 1 FROM drive_alerts WHERE session_id=s.id AND sync_status='local')
       OR EXISTS (SELECT 1 FROM session_archives WHERE session_id=s.id AND sync_status='local')
       OR EXISTS (SELECT 1 FROM threshold_history WHERE profile_id=s.profile_id AND sync_status='local'))
       AND s.status != 'active' AND (? IS NULL OR s.profile_id = ?)
     ORDER BY s.started_at`, [profileId ?? null, profileId ?? null],
  );
  const profileResult = await syncProfiles(profileId);
  const result: SyncResult = { ...profileResult, sessions: 0, events: 0 };
  const up = new LiveUploader(() => 'pi_lost');
  for (const s of pending) {
    await up.finish(s.id);
    if (up.status.lastError) {
      result.errors.push(up.status.lastError);
      continue; // A conflicting drive must not block unrelated drives.
    }
    result.sessions += 1;
    result.events += s.n;
  }
  return result;
}

/** How much is waiting to upload, for a "Sync (N)" button. */
export async function pendingCount(profileId: string): Promise<{ profiles: number; sessions: number; events: number }> {
  const db = await getDatabase();
  const s = await db.getFirstAsync<{ c: number }>(
    `SELECT COUNT(*) AS c FROM drive_sessions s
     WHERE status != 'active' AND profile_id = ? AND (sync_status = 'local'
       OR EXISTS (SELECT 1 FROM telemetry_events WHERE session_id=s.id AND sync_status='local')
       OR EXISTS (SELECT 1 FROM drive_alerts WHERE session_id=s.id AND sync_status='local')
       OR EXISTS (SELECT 1 FROM session_archives WHERE session_id=s.id AND sync_status='local')
       OR EXISTS (SELECT 1 FROM threshold_history WHERE profile_id=s.profile_id AND sync_status='local'))`, [profileId],
  );
  const e = await db.getFirstAsync<{ c: number }>(
    "SELECT COUNT(*) AS c FROM telemetry_events e JOIN drive_sessions s ON s.id = e.session_id WHERE e.sync_status = 'local' AND s.profile_id = ?", [profileId],
  );
  const p = await db.getFirstAsync<{ c: number }>("SELECT COUNT(*) AS c FROM app_settings q JOIN driver_profiles p ON q.key = 'profile_sync:' || p.id WHERE p.id = ?", [profileId]);
  return { profiles: p?.c ?? 0, sessions: s?.c ?? 0, events: e?.c ?? 0 };
}
