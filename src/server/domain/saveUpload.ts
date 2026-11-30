import type { Db } from '../db/db.js';
import type { DatasetIndex } from '../../shared/dataset.js';
import type { SaveUploadResultDto } from '../../shared/api.js';
import type { ExtractResult } from '../../shared/extract.js';
import type { FactorySnapshot } from '../../shared/factory/snapshot.js';
import type { SseEvent } from '../../shared/sse.js';
import { HttpError } from '../errors.js';
import { applyImport } from './importSave.js';
import { encodeSnapshot, parseSnapshot, storeSnapshot } from './snapshots.js';
import { lastImportOf, type WorldRow } from './worlds.js';

/**
 * Rules of the save watcher's upload (`POST /api/saves`, and the older `POST /api/worlds/:id/saves`): which session a
 * world expects, which world a save of an account goes to, whether a save is newer than the world's last import (then
 * it is imported) or older (then only its factory snapshot is kept), and whether the world has it already.
 */

/** The session a world's saves belong to: its last import's, else its newest snapshot's, else none yet (as the browser's "Add older saves"). */
export function worldSession(db: Db, world: WorldRow): string | undefined {
  const fromImport = lastImportOf(world)?.sessionName;
  if (fromImport !== undefined) return fromImport;
  const r = db.prepare('SELECT session_name FROM factory_snapshots WHERE world_id = ? ORDER BY save_time DESC, id DESC LIMIT 1')
    .get(world.id) as { session_name: string } | undefined;
  return r?.session_name;
}

/**
 * The world a save of this session goes to when an account key uploads it: among the worlds the user owns or
 * administers now, the one whose session (`worldSession`) is the save's. 409 `no_world` when none is, 409
 * `ambiguous_world` (naming them) when several are. A world without any save yet has no session and is never picked.
 */
export function findUploadWorld(db: Db, userId: number, sessionName: string): WorldRow {
  const worlds = db.prepare(
    `SELECT w.* FROM worlds w JOIN world_members m ON m.world_id = w.id
      WHERE m.user_id = ? AND (w.owner_id = ? OR m.role = 'admin') ORDER BY w.name, w.id`,
  ).all(userId, userId) as WorldRow[];
  const matches = worlds.filter(w => worldSession(db, w) === sessionName);
  if (matches.length === 0) {
    throw new HttpError(409, 'no_world', `None of your worlds (as owner or admin) belongs to the session "${sessionName}"; import one of its saves into a world in the browser first`);
  }
  if (matches.length > 1) {
    const names = matches.map(w => `"${w.name}"`).join(', ');
    throw new HttpError(409, 'ambiguous_world', `Several of your worlds belong to the session "${sessionName}" (${names}); keep only one of them for this session`);
  }
  return matches[0]!;
}

export type UploadPlan = 'import' | 'snapshot' | 'duplicate';

/**
 * What to do with a save of this session and time. 409 `session_mismatch` for a save of another session than the
 * world's, unless the token accepts any session. Newer than the last import (or no import yet): `import`; else
 * `duplicate` when the world has its snapshot already, otherwise `snapshot`.
 */
export function planUpload(
  db: Db, world: WorldRow, save: { sessionName: string; saveTime: number }, anySession: boolean,
): UploadPlan {
  const expected = worldSession(db, world);
  if (!anySession && expected !== undefined && expected !== save.sessionName) {
    throw new HttpError(409, 'session_mismatch', `The save belongs to the session "${save.sessionName}", the world to "${expected}"`);
  }
  const last = lastImportOf(world);
  const newer = last?.saveTime === undefined || save.saveTime > Math.trunc(last.saveTime);
  if (newer) return 'import';
  const known = db.prepare('SELECT 1 FROM factory_snapshots WHERE world_id = ? AND session_name = ? AND save_time = ?')
    .get(world.id, save.sessionName, save.saveTime);
  return known ? 'duplicate' : 'snapshot';
}

export interface UploadInput {
  world: WorldRow;
  plan: Exclude<UploadPlan, 'duplicate'>;
  fileName: string;
  /** The parse result; `meta.saveTime` as the header gave it (see `readSaveHeader`). */
  result: ExtractResult;
  userId: number;
  now: number;
}

/**
 * Applies a parsed save: `import` runs the normal import (the same `applyImport` as `POST /import`) and stores the
 * snapshot; `snapshot` stores only the snapshot. A snapshot the world has no room for fails a `snapshot` upload (409
 * `limit_reached`) but not an import, which then says so in `note` (also `no_factory`, `invalid_factory`, and
 * `thinned` when the retention rule thinned the stored snapshot at once). Returns the answer and the events to broadcast.
 */
export async function applyUpload(
  db: Db, index: DatasetIndex, input: UploadInput,
): Promise<{ dto: SaveUploadResultDto; events: SseEvent[] }> {
  const { world, plan, result, userId, now } = input;
  const meta = { ...result.meta, saveTime: Math.trunc(result.meta.saveTime) };
  const events: SseEvent[] = [];
  const dto: SaveUploadResultDto = {
    status: plan === 'import' ? 'imported' : 'snapshot', sessionName: meta.sessionName, saveTime: meta.saveTime, snapshot: false,
    world: { id: world.id, name: world.name },
  };

  // Checked against the upload format (as a browser's upload would be) and encoded before anything is written. A
  // snapshot that does not fit is left out; the import still counts.
  let snapshot: { s: FactorySnapshot; gz: Buffer } | undefined;
  let note: string | undefined = result.factory ? undefined : 'no_factory';
  if (result.factory) {
    try {
      const s = parseSnapshot(result.factory);
      snapshot = { s, gz: await encodeSnapshot(s) };
    } catch {
      note = 'invalid_factory';
    }
  }

  if (plan === 'import') {
    const out = applyImport(db, world.id, {
      fileName: input.fileName,
      sessionName: meta.sessionName,
      saveTime: meta.saveTime,
      build: meta.build,
      collected: result.collected,
      ...(result.resourceNodes ? { resourceNodes: result.resourceNodes } : {}),
    }, index, userId, now);
    dto.newlyChecked = out.newlyChecked;
    dto.conflicts = out.conflicts;
    events.push({ type: 'import', rev: out.rev });
  }

  if (snapshot) {
    try {
      const { summary, rev, thinned } = storeSnapshot(db, world.id, snapshot.s, snapshot.gz, userId, now);
      // An old save whose hour, day or week of the timeline has a newer one is thinned at once (retention).
      if (thinned.includes(summary.id)) note = 'thinned';
      else dto.snapshot = true;
      events.push({ type: 'snapshots', rev });
    } catch (err) {
      if (plan !== 'import' || !(err instanceof HttpError) || err.code !== 'limit_reached') throw err;
      note = err.code;
    }
  }
  if (note) dto.note = note;
  return { dto, events };
}
