/**
 * In-game pictures of points of interest: the dataset part `poi-images` (scripts/poi-images.ts) writes one webp per
 * POI into `poi-images/`, plus `poi-images/index.json`. The item panel and the cave box show them; a member can report a
 * picture (`POST /api/worlds/:id/poi-image-reports`).
 *
 * A POI id is the actor name of a collectible (as in `collectibles.min.json`) or a cave entrance id
 * (`caveEntranceId`).
 */

/** The folder of the pictures inside a dataset version. */
export const POI_IMAGES_DIR = 'poi-images';

/** The small picture (item panel, cave box): always this size (16:9, cropped to fill). */
export const POI_IMAGE_SMALL = { w: 960, h: 540 } as const;
/** The large picture (dialog): the source's own size, scaled down to fit Full HD, never up. */
export const POI_IMAGE_LARGE_MAX = { w: 1920, h: 1080 } as const;

/** A POI id: also the picture's file name, so only safe characters. */
export const POI_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** A picture's content hash in the index (hex). */
export const POI_IMAGE_HASH_RE = /^[0-9a-f]{8,64}$/;

/** Where a picture comes from: picked from the automatic run, or taken by hand (cave entrances). */
export type PoiImageSource = 'auto' | 'manual';

/** One file of a picture: its name inside `poi-images/` and its size in pixels. */
export interface PoiImageFile { file: string; w: number; h: number }

/** The two sizes of a picture. */
export type PoiImageSize = 'small' | 'large';

export interface PoiImageEntry {
  /** 960x540, loaded when the POI is selected (item panel) or its cave box opens. */
  small: PoiImageFile;
  /** Up to 1920x1080 (the source's size), loaded only when the picture is opened large. */
  large: PoiImageFile;
  /** Short content hash of both files: part of the URLs (so the files may be cached forever) and of a report. */
  hash: string;
  source: PoiImageSource;
}

/** `poi-images/index.json`: POI id → picture. */
export type PoiImageIndex = Record<string, PoiImageEntry>;

/** The URL of one size of a POI's picture; the hash in the query keeps a replaced picture from being served from cache. */
export function poiImageUrl(version: string, entry: PoiImageEntry, size: PoiImageSize): string {
  return `/data/${encodeURIComponent(version)}/${POI_IMAGES_DIR}/${encodeURIComponent(entry[size].file)}?v=${encodeURIComponent(entry.hash)}`;
}

/** The URL of the picture index of a dataset version. */
export function poiImageIndexUrl(version: string): string {
  return `/data/${encodeURIComponent(version)}/${POI_IMAGES_DIR}/index.json`;
}

/**
 * The id of the n-th entrance (1-based) of a cave, counted in the order of the entrance points of `caves.geojson`:
 * `sc-001-entrance-2`.
 */
export function caveEntranceId(caveId: string, n: number): string {
  return `${caveId}-entrance-${n}`;
}

const ENTRANCE_RE = /^(.+)-entrance-(\d+)$/;

/** The cave and entrance number of a cave entrance id, or null for any other POI id. */
export function parseCaveEntranceId(id: string): { cave: string; n: number } | null {
  const m = ENTRANCE_RE.exec(id);
  return m ? { cave: m[1]!, n: Number(m[2]) } : null;
}

/** The entrance ids of a `caves.geojson` (each cave's entrance points numbered from 1 in file order). */
export function caveEntranceIds(geojson: unknown): string[] {
  const features = (geojson as { features?: { properties?: { kind?: unknown; cave?: unknown } }[] } | null)?.features ?? [];
  const perCave = new Map<string, number>();
  const ids: string[] = [];
  for (const f of features) {
    const p = f.properties;
    if (p?.kind !== 'entrance' || typeof p.cave !== 'string') continue;
    const n = (perCave.get(p.cave) ?? 0) + 1;
    perCave.set(p.cave, n);
    ids.push(caveEntranceId(p.cave, n));
  }
  return ids;
}

/** Why a member reports a picture. */
export const POI_IMAGE_REPORT_REASONS = ['wrong_object', 'not_visible', 'wrong_place', 'other'] as const;
export type PoiImageReportReason = typeof POI_IMAGE_REPORT_REASONS[number];

/** Longest comment of a report (characters). */
export const POI_IMAGE_COMMENT_MAX = 500;

/** `POST /api/worlds/:id/poi-image-reports`. */
export interface PoiImageReportInput {
  poiId: string;
  /** The hash of the picture the member saw (`PoiImageEntry.hash`). */
  hash: string;
  reason: PoiImageReportReason;
  comment?: string;
}

/** The answer: the stored report; `duplicate` when the member had reported this picture before (nothing new stored). */
export interface PoiImageReportDto {
  id: number;
  duplicate: boolean;
}
