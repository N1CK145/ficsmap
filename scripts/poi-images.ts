/**
 * The dataset part `poi-images`: one in-game picture per point of interest, from the maintainer's screenshot folder
 * (`--poi-shots`, default `data-local/poi-shots`; game content, never in the repository):
 *
 * - `raw/<poiId>/<view>.jpg`: the automatic shots, several views per POI (1600x900);
 * - `raw-hd/<poiId>/view-1.jpg`: the picked view taken again in Full HD (1920x1080); used instead of the picked view
 *   when it exists;
 * - `choices.jsonl`: the maintainer's pick per POI, lines `{"id", "view", "undo"?}`; `view` null = no usable
 *   picture; the last line of an id wins, a line with `"undo": true` takes the pick back;
 * - `manual/<file>` with `manual/manifest.jsonl` (`{"id", "photo"}`, `photo` null = skipped, last line wins): pictures
 *   taken by hand (cave entrances). A manual picture wins over a picked one.
 *
 * Writes two webp files per POI into `poi-images/`: `<poiId>.small.webp` (960x540, cropped to fill) and
 * `<poiId>.large.webp` (the source's size, scaled down to fit 1920x1080, never up), and `poi-images/index.json`
 * (src/shared/poiImages.ts).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import {
  POI_ID_RE, POI_IMAGE_LARGE_MAX, POI_IMAGE_SMALL, POI_IMAGES_DIR, type PoiImageFile, type PoiImageIndex, type PoiImageSource,
} from '../src/shared/poiImages.js';

export class PoiImageBuildError extends Error {
  constructor(public problems: string[]) {
    super(`poi-images failed:\n- ${problems.join('\n- ')}`);
    this.name = 'PoiImageBuildError';
  }
}

/** webp quality of the small and the large pictures. */
export const POI_IMAGE_QUALITY = { small: 80, large: 85 } as const;

/** A plain file name: no folders, no `..`. */
const FILE_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const safeFile = (f: string) => FILE_RE.test(f) && f !== '.' && f !== '..';

/** The input files of the part inside `--poi-shots`. */
export function poiShotInputs(dir: string): { choices: string; manualManifest: string } {
  return { choices: join(dir, 'choices.jsonl'), manualManifest: join(dir, 'manual', 'manifest.jsonl') };
}

/** Whether `dir` holds what the part needs (the picks, or hand-taken pictures). */
export function hasPoiShots(dir: string): boolean {
  const { choices, manualManifest } = poiShotInputs(dir);
  return existsSync(choices) || existsSync(manualManifest);
}

/** JSON lines; blank lines are skipped, a broken line is a problem (with its line number). */
function jsonLines(text: string, name: string, problems: string[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    try {
      const v = JSON.parse(line) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v)) out.push(v as Record<string, unknown>);
      else problems.push(`${name}:${i + 1}: not an object`);
    } catch {
      problems.push(`${name}:${i + 1}: not JSON`);
    }
  });
  return out;
}

/**
 * The picks of `choices.jsonl`: POI id → view file, or null for "no usable picture". The last line of an id wins; a
 * line with `undo: true` removes the pick.
 */
export function readChoices(text: string, problems: string[] = []): Map<string, string | null> {
  const picks = new Map<string, string | null>();
  for (const line of jsonLines(text, 'choices.jsonl', problems)) {
    if (typeof line.id !== 'string') { problems.push(`choices.jsonl: a line without an id: ${JSON.stringify(line)}`); continue; }
    if (line.undo === true) { picks.delete(line.id); continue; }
    if (line.view !== null && typeof line.view !== 'string') { problems.push(`choices.jsonl: ${line.id} has a bad view ${JSON.stringify(line.view)}`); continue; }
    picks.set(line.id, line.view);
  }
  return picks;
}

/** The hand-taken pictures of `manual/manifest.jsonl`: POI id → file, or null when skipped. The last line of an id wins. */
export function readManual(text: string, problems: string[] = []): Map<string, string | null> {
  const photos = new Map<string, string | null>();
  for (const line of jsonLines(text, 'manual/manifest.jsonl', problems)) {
    if (typeof line.id !== 'string') { problems.push(`manual/manifest.jsonl: a line without an id: ${JSON.stringify(line)}`); continue; }
    const photo = line.photo ?? null;
    if (photo !== null && typeof photo !== 'string') { problems.push(`manual/manifest.jsonl: ${line.id} has a bad photo ${JSON.stringify(photo)}`); continue; }
    photos.set(line.id, photo);
  }
  return photos;
}

/** `hd`: an automatic picture from `raw-hd/` (else from `raw/`). */
export interface PoiImageInput { id: string; path: string; source: PoiImageSource; hd: boolean }

export interface PoiImagePlan {
  inputs: PoiImageInput[];
  /** POIs picked as "no usable picture" (and without a manual one). */
  none: number;
  /** POIs with a picture that `known` does not list: left out. */
  unknown: string[];
}

/**
 * Which picture each POI gets: the manual one if there is one, else the picked view in Full HD (`raw-hd/`), else the
 * picked view itself. With `known` (the dataset's
 * collectibles and cave entrances) pictures of other POIs are left out. Fails on unsafe ids or file names and on
 * missing files.
 */
export function planPoiImages(dir: string, known?: ReadonlySet<string>): PoiImagePlan {
  const problems: string[] = [];
  const { choices, manualManifest } = poiShotInputs(dir);
  const picks = existsSync(choices) ? readChoices(readFileSync(choices, 'utf8'), problems) : new Map<string, string | null>();
  const manual = existsSync(manualManifest) ? readManual(readFileSync(manualManifest, 'utf8'), problems) : new Map<string, string | null>();
  const chosen = new Map<string, PoiImageInput>();
  let none = 0;
  for (const [id, view] of picks) {
    if (view === null) { none++; continue; }
    const hd = join(dir, 'raw-hd', id, 'view-1.jpg');
    chosen.set(id, existsSync(hd) ? { id, path: hd, source: 'auto', hd: true } : { id, path: join(dir, 'raw', id, view), source: 'auto', hd: false });
    if (!safeFile(view)) problems.push(`choices.jsonl: ${id} has an unsafe view file name ${JSON.stringify(view)}`);
  }
  for (const [id, photo] of manual) {
    if (photo === null) continue;
    if (picks.get(id) === null) none--;
    chosen.set(id, { id, path: join(dir, 'manual', photo), source: 'manual', hd: false });
    if (!safeFile(photo)) problems.push(`manual/manifest.jsonl: ${id} has an unsafe file name ${JSON.stringify(photo)}`);
  }
  const unknown: string[] = [];
  const inputs: PoiImageInput[] = [];
  for (const input of [...chosen.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (!POI_ID_RE.test(input.id)) { problems.push(`POI id ${JSON.stringify(input.id)} is not a safe file name`); continue; }
    if (known && !known.has(input.id)) { unknown.push(input.id); continue; }
    if (!existsSync(input.path)) { problems.push(`${input.id}: ${input.path} is missing`); continue; }
    inputs.push(input);
  }
  if (problems.length) throw new PoiImageBuildError(problems);
  return { inputs, none, unknown };
}

export interface EncodedPoiImage { small: Buffer; large: Buffer; smallSize: { w: number; h: number }; largeSize: { w: number; h: number } }

/** One picture as two webp files (small: cropped to fill 960x540; large: the source's size, at most 1920x1080), metadata dropped. */
export async function encodePoiImage(path: string): Promise<EncodedPoiImage> {
  const [small, large] = await Promise.all([
    sharp(path).resize(POI_IMAGE_SMALL.w, POI_IMAGE_SMALL.h, { fit: 'cover', position: 'centre' })
      .webp({ quality: POI_IMAGE_QUALITY.small }).toBuffer({ resolveWithObject: true }),
    sharp(path).resize(POI_IMAGE_LARGE_MAX.w, POI_IMAGE_LARGE_MAX.h, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: POI_IMAGE_QUALITY.large }).toBuffer({ resolveWithObject: true }),
  ]);
  return {
    small: small.data, large: large.data,
    smallSize: { w: small.info.width, h: small.info.height }, largeSize: { w: large.info.width, h: large.info.height },
  };
}

export interface PoiImageResult { auto: number; /** Of them from `raw-hd/`. */ hd: number; manual: number; none: number; unknown: string[]; bytes: { small: number; large: number } }

/**
 * Writes `<out>/poi-images/` from `--poi-shots`: replaces the folder (pictures dropped since the last build go), two
 * webp files per POI and `index.json`. `concurrency` pictures are encoded at once.
 */
export async function writePoiImages(
  dir: string, out: string, opts: { known?: ReadonlySet<string>; log?: (line: string) => void; concurrency?: number } = {},
): Promise<PoiImageResult> {
  const plan = planPoiImages(dir, opts.known);
  const target = join(out, POI_IMAGES_DIR);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  const index: PoiImageIndex = {};
  const bytes = { small: 0, large: 0 };
  let next = 0;
  const worker = async () => {
    while (next < plan.inputs.length) {
      const input = plan.inputs[next++]!;
      const img = await encodePoiImage(input.path);
      const write = (size: 'small' | 'large', data: Buffer, px: { w: number; h: number }): PoiImageFile => {
        const file = `${input.id}.${size}.webp`;
        writeFileSync(join(target, file), data);
        bytes[size] += data.byteLength;
        return { file, ...px };
      };
      index[input.id] = {
        small: write('small', img.small, img.smallSize),
        large: write('large', img.large, img.largeSize),
        hash: createHash('sha256').update(img.small).update(img.large).digest('hex').slice(0, 12),
        source: input.source,
      };
      if (next % 200 === 0) opts.log?.(`  ${next}/${plan.inputs.length} pictures`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 4) }, worker));
  // Sorted by id, so a rebuild from the same input gives the same file.
  const sorted: PoiImageIndex = {};
  for (const id of Object.keys(index).sort()) sorted[id] = index[id]!;
  writeFileSync(join(target, 'index.json'), JSON.stringify(sorted));
  const count = (s: PoiImageSource) => Object.values(sorted).filter(e => e.source === s).length;
  const hd = plan.inputs.filter(i => i.hd).length;
  return { auto: count('auto'), hd, manual: count('manual'), none: plan.none, unknown: plan.unknown, bytes };
}

/** The summary line of the dataset build. */
export function poiImageSummary(r: PoiImageResult): string {
  const unknown = r.unknown.length
    ? `, ${r.unknown.length} left out for POIs not in the dataset (${r.unknown.slice(0, 5).join(', ')}${r.unknown.length > 5 ? ', ...' : ''})`
    : '';
  return `${r.auto + r.manual} pictures (${r.auto} auto, ${r.hd} of them Full HD; ${r.manual} manual), ${r.none} POIs without a usable picture${unknown}, ${(r.bytes.small / 1e6).toFixed(1)} MB small + ${(r.bytes.large / 1e6).toFixed(1)} MB large`;
}
