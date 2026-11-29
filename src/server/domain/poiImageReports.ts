import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Db } from '../db/db.js';
import {
  parseCaveEntranceId, POI_ID_RE, POI_IMAGE_COMMENT_MAX, POI_IMAGE_HASH_RE, POI_IMAGE_REPORT_REASONS, POI_IMAGES_DIR,
  type PoiImageEntry, type PoiImageIndex, type PoiImageReportReason,
} from '../../shared/poiImages.js';

/** `POST /api/worlds/:id/poi-image-reports`; a blank comment counts as none. */
export const PoiImageReportSchema = z.object({
  poiId: z.string().regex(POI_ID_RE),
  hash: z.string().regex(POI_IMAGE_HASH_RE),
  reason: z.enum(POI_IMAGE_REPORT_REASONS),
  comment: z.string().trim().max(POI_IMAGE_COMMENT_MAX).optional(),
});

let cache: { path: string; mtimeMs: number; index: PoiImageIndex } | undefined;

/**
 * The picture index of the served dataset (`<datasetDir>/<version>/poi-images/index.json`), or null when the dataset
 * has no pictures. Read again when the file changes (a dataset deploy).
 */
export function loadPoiImageIndex(datasetDir: string, version: string): PoiImageIndex | null {
  const path = join(datasetDir, version, POI_IMAGES_DIR, 'index.json');
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return null;
  }
  try {
    // stat and read the same open file, so a deploy between the two cannot mix an old time with a new file
    const mtimeMs = fstatSync(fd).mtimeMs;
    if (cache?.path !== path || cache.mtimeMs !== mtimeMs) {
      cache = { path, mtimeMs, index: JSON.parse(readFileSync(fd, 'utf8')) as PoiImageIndex };
    }
    return cache.index;
  } finally {
    closeSync(fd);
  }
}

export interface PoiImageReportRow {
  id: number; world_id: string; poi_id: string; image_hash: string; reason: PoiImageReportReason; comment: string | null;
  reporter_id: number | null; created_at: number; issue_number: number | null; issue_url: string | null;
}

/** The member's earlier report of this picture (same POI and hash, in any world), if any. */
export function findOwnReport(db: Db, reporterId: number, poiId: string, hash: string): PoiImageReportRow | undefined {
  return db.prepare('SELECT * FROM poi_image_reports WHERE reporter_id = ? AND poi_id = ? AND image_hash = ? ORDER BY id LIMIT 1')
    .get(reporterId, poiId, hash) as PoiImageReportRow | undefined;
}

export function createReport(
  db: Db,
  r: { worldId: string; poiId: string; hash: string; reason: PoiImageReportReason; comment: string | null; reporterId: number },
  now: number,
): PoiImageReportRow {
  const id = Number(db.prepare(
    'INSERT INTO poi_image_reports(world_id, poi_id, image_hash, reason, comment, reporter_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(r.worldId, r.poiId, r.hash, r.reason, r.comment, r.reporterId, now).lastInsertRowid);
  return db.prepare('SELECT * FROM poi_image_reports WHERE id = ?').get(id) as PoiImageReportRow;
}

export function setReportIssue(db: Db, id: number, issue: { number: number; url: string }): void {
  db.prepare('UPDATE poi_image_reports SET issue_number = ?, issue_url = ? WHERE id = ?').run(issue.number, issue.url, id);
}

/** The kind of a POI for the issue: the collectible type, `cave_entrance`, or `poi`. */
export function poiKind(poiId: string, collectibleType: string | undefined): string {
  return collectibleType ?? (parseCaveEntranceId(poiId) ? 'cave_entrance' : 'poi');
}

/** The link that opens the POI: a collectible's item link, or for a cave entrance its cave. */
export function poiLink(publicUrl: string, worldId: string, poiId: string): string {
  const url = new URL(`/w/${encodeURIComponent(worldId)}`, publicUrl);
  const entrance = parseCaveEntranceId(poiId);
  if (entrance) url.searchParams.set('cave', entrance.cave);
  else url.searchParams.set('item', poiId);
  return url.href;
}

const REASON_DE: Record<PoiImageReportReason, string> = {
  wrong_object: 'Falsches Objekt',
  not_visible: 'Objekt nicht zu sehen',
  wrong_place: 'Falscher Ort',
  other: 'Sonstiges',
};

/** Text as a fenced block: a fence longer than any backtick run inside, so the text cannot end it or mention anyone. */
function fenced(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(m => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

/** Inline code for a table cell: no backticks, pipes or line breaks (display names are user input). */
const code = (text: string) => `\`${text.replace(/`/g, "'").replace(/[|\r\n]/g, ' ')}\``;

/** The issue for a report, in German (the maintainer's language). */
export function reportIssue(r: {
  report: PoiImageReportRow; kind: string; entry: PoiImageEntry; link: string; datasetVersion: string;
}): { title: string; body: string } {
  const { report } = r;
  return {
    title: `POI-Bild gemeldet: ${r.kind} ${report.poi_id}`,
    body: [
      `**Grund:** ${REASON_DE[report.reason]}`,
      '',
      '**Kommentar:**',
      report.comment ? fenced(report.comment) : '_(keiner)_',
      '',
      '| | |',
      '|---|---|',
      `| POI | ${r.kind} ${code(report.poi_id)} |`,
      `| Karte | ${r.link} |`,
      `| Bild | ${code(report.image_hash)} (${r.entry.source === 'manual' ? 'von Hand' : 'automatisch'}, ${code(r.entry.large.file)}) |`,
      `| Datensatz | ${code(r.datasetVersion)} |`,
      // The tracker may be public: the reporter only as the internal user number, never the display name.
      `| Gemeldet von | Nutzer Nr. ${report.reporter_id ?? '–'} in ficsmap |`,
      `| Meldung | Nr. ${report.id} in ficsmap |`,
    ].join('\n'),
  };
}
