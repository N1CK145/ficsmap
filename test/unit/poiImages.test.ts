import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { OPTIONAL_PARTS, selectParts } from '../../scripts/build-dataset.js';
import {
  encodePoiImage, hasPoiShots, planPoiImages, PoiImageBuildError, poiImageSummary, readChoices, readManual, writePoiImages,
} from '../../scripts/poi-images.js';
import {
  caveEntranceId, caveEntranceIds, parseCaveEntranceId, poiImageIndexUrl, poiImageUrl, type PoiImageIndex,
} from '../../src/shared/poiImages.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'poi-images-')); dirs.push(d); return d; };

/** A tiny solid picture (synthetic, no game content). */
async function picture(path: string, colour: { r: number; g: number; b: number }, format: 'jpeg' | 'png', w = 32, h = 18) {
  const img = sharp({ create: { width: w, height: h, channels: 3, background: colour } });
  writeFileSync(path, await (format === 'jpeg' ? img.jpeg() : img.png()).toBuffer());
}

const lines = (...rows: unknown[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';

/** A screenshot folder: picks for A_1 (view-2), B_2 (none), C_3 (undone), E_1-entrance-1 (view-1, overridden by a manual photo). */
async function shots(): Promise<string> {
  const dir = tmp();
  for (const [id, views] of [['A_1', ['view-1', 'view-2']], ['C_3', ['view-1']], ['cave-1-entrance-1', ['view-1']]] as const) {
    mkdirSync(join(dir, 'raw', id), { recursive: true });
    for (const v of views) await picture(join(dir, 'raw', id, `${v}.jpg`), { r: 200, g: 40, b: 40 }, 'jpeg');
  }
  writeFileSync(join(dir, 'choices.jsonl'), lines(
    { id: 'A_1', view: 'view-1.jpg', at: 't1' },
    { id: 'B_2', view: null, at: 't2' },
    { id: 'A_1', view: 'view-2.jpg', at: 't3' },
    { id: 'C_3', view: 'view-1.jpg', at: 't4' },
    { id: 'C_3', undo: true, at: 't5' },
    { id: 'cave-1-entrance-1', view: 'view-1.jpg', at: 't6' },
  ));
  mkdirSync(join(dir, 'manual'));
  await picture(join(dir, 'manual', 'cave-1-entrance-1.png'), { r: 20, g: 60, b: 200 }, 'png', 64, 36);
  await picture(join(dir, 'manual', 'cave-1-entrance-2.png'), { r: 20, g: 200, b: 60 }, 'png', 40, 40);
  writeFileSync(join(dir, 'manual', 'manifest.jsonl'), lines(
    { id: 'cave-1-entrance-1', kind: 'cave_entrance', photo: 'cave-1-entrance-1.png' },
    { id: 'cave-1-entrance-2', kind: 'cave_entrance', photo: null },
    { id: 'cave-1-entrance-2', kind: 'cave_entrance', photo: 'cave-1-entrance-2.png' },
    { id: 'cave-1-entrance-3', kind: 'cave_entrance', photo: null },
  ));
  return dir;
}

describe('readChoices / readManual', () => {
  it('the last line of an id wins, undo removes the pick, null means no usable picture', () => {
    const picks = readChoices(lines({ id: 'A', view: 'v1.jpg' }, { id: 'B', view: null }, { id: 'A', view: 'v2.jpg' }, { id: 'C', view: 'v.jpg' }, { id: 'C', undo: true }));
    expect([...picks]).toEqual([['A', 'v2.jpg'], ['B', null]]);
  });

  it('collects broken lines as problems', () => {
    const problems: string[] = [];
    readChoices('{"id":"A","view":"v.jpg"}\nnot json\n[1]\n{"view":"x"}\n\n', problems);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain(':2');
  });

  it('manual: photo null is skipped, the last line wins', () => {
    expect([...readManual(lines({ id: 'E', photo: null }, { id: 'E', photo: 'e.png' }, { id: 'F', photo: null }))])
      .toEqual([['E', 'e.png'], ['F', null]]);
  });
});

describe('planPoiImages', () => {
  it('takes the picked view, a manual picture over it, and counts POIs without a picture', async () => {
    const dir = await shots();
    const plan = planPoiImages(dir);
    expect(plan.inputs.map(i => [i.id, i.source, i.path.slice(dir.length)])).toEqual([
      ['A_1', 'auto', '/raw/A_1/view-2.jpg'],
      ['cave-1-entrance-1', 'manual', '/manual/cave-1-entrance-1.png'],
      ['cave-1-entrance-2', 'manual', '/manual/cave-1-entrance-2.png'],
    ]);
    expect(plan.none).toBe(1);
    expect(plan.unknown).toEqual([]);
  });

  it('leaves out POIs the dataset does not know', async () => {
    const plan = planPoiImages(await shots(), new Set(['A_1', 'cave-1-entrance-1']));
    expect(plan.inputs.map(i => i.id)).toEqual(['A_1', 'cave-1-entrance-1']);
    expect(plan.unknown).toEqual(['cave-1-entrance-2']);
  });

  it('fails on a missing file and on unsafe names', async () => {
    const dir = await shots();
    writeFileSync(join(dir, 'choices.jsonl'), lines({ id: 'A_1', view: 'view-9.jpg' }, { id: 'X/../Y', view: 'v.jpg' }, { id: 'A_2', view: '../A_1/view-1.jpg' }));
    let error: unknown;
    try { planPoiImages(dir); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(PoiImageBuildError);
    const problems = (error as PoiImageBuildError).problems.join('\n');
    expect(problems).toContain('view-9.jpg is missing');
    expect(problems).toContain('"X/../Y" is not a safe file name');
    expect(problems).toContain('unsafe view file name "../A_1/view-1.jpg"');
  });

  it('hasPoiShots: picks or manual pictures', async () => {
    expect(hasPoiShots(tmp())).toBe(false);
    expect(hasPoiShots(await shots())).toBe(true);
  });
});

describe('writePoiImages', () => {
  it('writes a small and a large webp per POI and an index with sizes, hash and source', async () => {
    const dir = await shots();
    const out = tmp();
    mkdirSync(join(out, 'poi-images'));
    writeFileSync(join(out, 'poi-images', 'OLD_1.webp'), 'stale');
    const result = await writePoiImages(dir, out, { concurrency: 2 });
    expect(result).toMatchObject({ auto: 1, hd: 0, manual: 2, none: 1, unknown: [] });
    const index = JSON.parse(readFileSync(join(out, 'poi-images', 'index.json'), 'utf8')) as PoiImageIndex;
    expect(Object.keys(index)).toEqual(['A_1', 'cave-1-entrance-1', 'cave-1-entrance-2']);
    // The small picture always fills 960x540; the large one keeps the (tiny) source's size, never scaled up.
    expect(index.A_1).toEqual({
      small: { file: 'A_1.small.webp', w: 960, h: 540 },
      large: { file: 'A_1.large.webp', w: 32, h: 18 },
      hash: expect.stringMatching(/^[0-9a-f]{12}$/),
      source: 'auto',
    });
    expect(index['cave-1-entrance-1']).toMatchObject({ source: 'manual', large: { w: 64, h: 36 } });
    expect(index['cave-1-entrance-2']!.large).toMatchObject({ w: 40, h: 40 });
    for (const e of Object.values(index)) {
      for (const f of [e.small, e.large]) {
        const meta = await sharp(join(out, 'poi-images', f.file)).metadata();
        expect([meta.format, meta.width, meta.height]).toEqual(['webp', f.w, f.h]);
      }
    }
    // The square manual picture is cropped to fill the small size, not letterboxed: its edge keeps its colour.
    const { data } = await sharp(join(out, 'poi-images', 'cave-1-entrance-2.small.webp')).raw().toBuffer({ resolveWithObject: true });
    expect(data[1]).toBeGreaterThan(150);
    expect(existsSync(join(out, 'poi-images', 'OLD_1.webp'))).toBe(false);
    expect(result.bytes.small).toBeGreaterThan(0);
    expect(result.bytes.large).toBeGreaterThan(0);
    expect(poiImageSummary(result)).toMatch(/^3 pictures \(1 auto, 0 of them Full HD; 2 manual\), 1 POIs without a usable picture, \d+\.\d MB small \+ \d+\.\d MB large$/);
  });

  it('takes the Full HD shot of a picked POI from raw-hd/ when there is one', async () => {
    const dir = await shots();
    mkdirSync(join(dir, 'raw-hd', 'A_1'), { recursive: true });
    mkdirSync(join(dir, 'raw-hd', 'B_2'), { recursive: true });
    await picture(join(dir, 'raw-hd', 'A_1', 'view-1.jpg'), { r: 10, g: 10, b: 10 }, 'jpeg', 48, 27);
    // B_2 has no usable picture: a Full HD shot of it does not count.
    await picture(join(dir, 'raw-hd', 'B_2', 'view-1.jpg'), { r: 10, g: 10, b: 10 }, 'jpeg', 48, 27);
    const out = tmp();
    const result = await writePoiImages(dir, out);
    expect(result).toMatchObject({ auto: 1, hd: 1, manual: 2, none: 1 });
    const index = JSON.parse(readFileSync(join(out, 'poi-images', 'index.json'), 'utf8')) as PoiImageIndex;
    expect(index.A_1!.large).toMatchObject({ w: 48, h: 27 });
    expect(index.B_2).toBeUndefined();
    expect(poiImageSummary(result)).toContain('(1 auto, 1 of them Full HD; 2 manual)');
  });

  it('scales a large source down to fit 1920x1080, keeping its aspect', async () => {
    const dir = tmp();
    await picture(join(dir, 'big.png'), { r: 90, g: 90, b: 90 }, 'png', 3000, 1500);
    const img = await encodePoiImage(join(dir, 'big.png'));
    expect(img.largeSize).toEqual({ w: 1920, h: 960 });
    expect(img.smallSize).toEqual({ w: 960, h: 540 });
  });

  it('gives the same hashes for the same input', async () => {
    const dir = await shots();
    const a = tmp(), b = tmp();
    await writePoiImages(dir, a);
    await writePoiImages(dir, b);
    expect(readFileSync(join(a, 'poi-images', 'index.json'), 'utf8')).toBe(readFileSync(join(b, 'poi-images', 'index.json'), 'utf8'));
  });

  it('the summary names POIs left out', () => {
    expect(poiImageSummary({ auto: 2, manual: 0, none: 0, unknown: ['a', 'b', 'c', 'd', 'e', 'f'], hd: 1, bytes: { small: 1.5e6, large: 4.25e6 } }))
      .toBe('2 pictures (2 auto, 1 of them Full HD; 0 manual), 0 POIs without a usable picture, 6 left out for POIs not in the dataset (a, b, c, d, e, ...), 1.5 MB small + 4.3 MB large');
  });
});

describe('dataset part', () => {
  it('poi-images is a part of its own and optional in a full build', () => {
    expect([...selectParts(['poi-images'])]).toEqual(['poi-images']);
    expect(selectParts(undefined).has('poi-images')).toBe(true);
    expect(OPTIONAL_PARTS.has('poi-images')).toBe(true);
  });
});

describe('shared helpers', () => {
  it('cave entrance ids count each cave from 1 in file order', () => {
    const geojson = {
      features: [
        { properties: { kind: 'cave', id: 'sc-001' } },
        { properties: { kind: 'entrance', cave: 'sc-001' } },
        { properties: { kind: 'entrance', cave: 'sc-002' } },
        { properties: { kind: 'entrance', cave: 'sc-001' } },
      ],
    };
    expect(caveEntranceIds(geojson)).toEqual(['sc-001-entrance-1', 'sc-002-entrance-1', 'sc-001-entrance-2']);
    expect(caveEntranceIds(null)).toEqual([]);
    expect(caveEntranceId('cave-027', 3)).toBe('cave-027-entrance-3');
    expect(parseCaveEntranceId('cave-027-entrance-3')).toEqual({ cave: 'cave-027', n: 3 });
    expect(parseCaveEntranceId('BP_WAT1_2')).toBeNull();
  });

  it('URLs carry the hash and encode the parts', () => {
    const entry = { small: { file: 'A_1.small.webp', w: 960, h: 540 }, large: { file: 'A_1.large.webp', w: 1600, h: 900 }, hash: 'abc123', source: 'auto' as const };
    expect(poiImageUrl('1.2.5.0', entry, 'small')).toBe('/data/1.2.5.0/poi-images/A_1.small.webp?v=abc123');
    expect(poiImageUrl('1.2.5.0', entry, 'large')).toBe('/data/1.2.5.0/poi-images/A_1.large.webp?v=abc123');
    expect(poiImageIndexUrl('1 2')).toBe('/data/1%202/poi-images/index.json');
  });
});
