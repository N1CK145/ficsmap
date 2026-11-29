import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  loadPoiImageIndex, poiKind, poiLink, PoiImageReportSchema, reportIssue, type PoiImageReportRow,
} from '../../src/server/domain/poiImageReports.js';

const row = (over: Partial<PoiImageReportRow> = {}): PoiImageReportRow => ({
  id: 5, world_id: 'w-1', poi_id: 'BP_WAT1_2', image_hash: 'abcdef012345', reason: 'wrong_object', comment: null,
  reporter_id: 1, created_at: 0, issue_number: null, issue_url: null, ...over,
});

describe('PoiImageReportSchema', () => {
  const ok = { poiId: 'BP_WAT1_2', hash: 'abcdef012345', reason: 'not_visible' };
  it('accepts a report with and without a comment, trimmed', () => {
    expect(PoiImageReportSchema.parse(ok)).toEqual(ok);
    expect(PoiImageReportSchema.parse({ ...ok, comment: '  hidden behind a rock  ' }).comment).toBe('hidden behind a rock');
    expect(PoiImageReportSchema.parse({ ...ok, poiId: 'sc-001-entrance-2' }).poiId).toBe('sc-001-entrance-2');
  });
  it('rejects bad ids, hashes, reasons and long comments', () => {
    for (const bad of [
      { ...ok, poiId: '../x' }, { ...ok, poiId: '' }, { ...ok, hash: 'XYZ' }, { ...ok, reason: 'ugly' },
      { ...ok, comment: 'x'.repeat(501) }, { poiId: 'A' },
    ]) expect(PoiImageReportSchema.safeParse(bad).success).toBe(false);
  });
});

describe('poiKind and poiLink', () => {
  it('collectible type, cave entrance or poi', () => {
    expect(poiKind('BP_WAT1_2', 'mercer_sphere')).toBe('mercer_sphere');
    expect(poiKind('sc-001-entrance-2', undefined)).toBe('cave_entrance');
    expect(poiKind('Other_1', undefined)).toBe('poi');
  });
  it('links a collectible by item and an entrance by its cave', () => {
    expect(poiLink('https://ficsmap.test/', 'w-1', 'BP_WAT1_2')).toBe('https://ficsmap.test/w/w-1?item=BP_WAT1_2');
    expect(poiLink('https://ficsmap.test', 'w-1', 'sc-001-entrance-2')).toBe('https://ficsmap.test/w/w-1?cave=sc-001');
  });
});

describe('reportIssue', () => {
  const base = { kind: 'mercer_sphere', entry: { small: { file: 'BP_WAT1_2.small.webp', w: 960, h: 540 }, large: { file: 'BP_WAT1_2.large.webp', w: 1600, h: 900 }, hash: 'abcdef012345', source: 'auto' as const }, link: 'https://ficsmap.test/w/w-1?item=BP_WAT1_2', datasetVersion: '1.2.5.0', reporterName: 'Ada' };
  it('has a German title and body with everything the maintainer needs', () => {
    const { title, body } = reportIssue({ ...base, report: row() });
    expect(title).toBe('POI-Bild gemeldet: mercer_sphere BP_WAT1_2');
    expect(body).toContain('**Grund:** Falsches Objekt');
    expect(body).toContain('_(keiner)_');
    expect(body).toContain('| POI | mercer_sphere `BP_WAT1_2` |');
    expect(body).toContain('| Karte | https://ficsmap.test/w/w-1?item=BP_WAT1_2 |');
    expect(body).toContain('| Bild | `abcdef012345` (automatisch, `BP_WAT1_2.large.webp`) |');
    expect(body).toContain('| Datensatz | `1.2.5.0` |');
    expect(body).toContain('| Gemeldet von | `Ada` |');
  });
  it('fences the comment so it cannot break out, and defuses names', () => {
    const { body } = reportIssue({ ...base, reporterName: 'A|b`c', report: row({ reason: 'other', comment: 'see ```code``` @someone' }) });
    expect(body).toContain('**Grund:** Sonstiges');
    expect(body).toContain('````text\nsee ```code``` @someone\n````');
    expect(body).toContain("| Gemeldet von | `A b'c` |");
  });
});

describe('loadPoiImageIndex', () => {
  it('reads the served dataset\'s index, null without one, again after a change', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poi-index-'));
    expect(loadPoiImageIndex(dir, 'v1')).toBeNull();
    mkdirSync(join(dir, 'v1', 'poi-images'), { recursive: true });
    const file = join(dir, 'v1', 'poi-images', 'index.json');
    writeFileSync(file, JSON.stringify({ A_1: { hash: 'aaaaaaaaaaaa' } }));
    utimesSync(file, 1000, 1000);
    expect(loadPoiImageIndex(dir, 'v1')?.A_1?.hash).toBe('aaaaaaaaaaaa');
    writeFileSync(file, JSON.stringify({ A_1: { hash: 'bbbbbbbbbbbb' } }));
    utimesSync(file, 2000, 2000);
    expect(loadPoiImageIndex(dir, 'v1')?.A_1?.hash).toBe('bbbbbbbbbbbb');
  });
});
