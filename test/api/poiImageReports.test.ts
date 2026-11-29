import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { addMember, makeTestApp, testConfig } from './helpers.js';
import { forgejoTracker, type IssueTracker } from '../../src/server/issueTracker.js';
import { POI_IMAGE_REPORTS_PER_HOUR } from '../../src/server/http/poiImageReports.js';
import type { PoiImageIndex } from '../../src/shared/poiImages.js';

const json = { origin: 'https://ficsmap.test', 'content-type': 'application/json' };
const HASH = 'abcdef012345';
const TOKEN = 'tracker-secret-token';

/** A dataset folder with only a picture index (the reports check against it). */
function datasetWithPictures(ids: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'poi-reports-'));
  mkdirSync(join(dir, 'test', 'poi-images'), { recursive: true });
  const index: PoiImageIndex = Object.fromEntries(ids.map(id => [id, { small: { file: `${id}.small.webp`, w: 960, h: 540 }, large: { file: `${id}.large.webp`, w: 1600, h: 900 }, hash: HASH, source: id.includes('entrance') ? 'manual' : 'auto' }]));
  writeFileSync(join(dir, 'test', 'poi-images', 'index.json'), JSON.stringify(index));
  return dir;
}

async function setup(opts: { issueTracker?: IssueTracker | null; pictures?: boolean } = {}) {
  const probe = await makeTestApp();
  const item = probe.deps.dataset.items[0]!;
  await probe.app.close();
  const datasetDir = opts.pictures === false ? mkdtempSync(join(tmpdir(), 'poi-none-')) : datasetWithPictures([item.name, 'sc-001-entrance-2']);
  const logs: unknown[] = [];
  const t = await makeTestApp({
    config: { ...testConfig, datasetDir },
    ...(opts.issueTracker !== undefined && { issueTracker: opts.issueTracker }),
  });
  t.app.log.error = ((obj: unknown) => { logs.push(obj); }) as typeof t.app.log.error;
  const owner = await t.login('owner-1');
  const world = (await t.app.inject({ method: 'POST', url: '/api/worlds', headers: { ...json, cookie: owner }, payload: { name: 'W' } })).json() as { id: string };
  const report = (cookie: string, payload: object, worldId = world.id) =>
    t.app.inject({ method: 'POST', url: `/api/worlds/${worldId}/poi-image-reports`, headers: { ...json, cookie }, payload });
  const rows = () => t.deps.db.prepare('SELECT * FROM poi_image_reports ORDER BY id').all() as Record<string, unknown>[];
  return { ...t, owner, world, item, report, rows, logs };
}

function fakeTracker() {
  const createIssue = vi.fn(async (_issue: { title: string; body: string }) => ({ number: 17, url: 'https://git.test/o/r/issues/17' }));
  return { createIssue };
}

describe('POST /api/worlds/:id/poi-image-reports', () => {
  it('stores the report and opens an issue with title, deep link and reporter', async () => {
    const tracker = fakeTracker();
    const { owner, world, item, report, rows } = await setup({ issueTracker: tracker });
    const res = await report(owner, { poiId: item.name, hash: HASH, reason: 'wrong_place', comment: '  wrong cave  ' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ id: 1, duplicate: false });
    expect(rows()).toEqual([expect.objectContaining({
      world_id: world.id, poi_id: item.name, image_hash: HASH, reason: 'wrong_place', comment: 'wrong cave',
      issue_number: 17, issue_url: 'https://git.test/o/r/issues/17',
    })]);
    const issue = tracker.createIssue.mock.calls[0]![0];
    expect(issue.title).toBe(`POI-Bild gemeldet: ${item.type} ${item.name}`);
    expect(issue.body).toContain(`https://ficsmap.test/w/${world.id}?item=${item.name}`);
    expect(issue.body).toContain('**Grund:** Falscher Ort');
    expect(issue.body).toContain('wrong cave');
    expect(issue.body).toMatch(/\| Gemeldet von \| Nutzer Nr\. \d+ in ficsmap \|/);
    expect(issue.body).not.toContain('user-owner-1');
    expect(issue.body).toContain('| Datensatz | `test` |');
  });

  it('links a cave entrance to its cave', async () => {
    const tracker = fakeTracker();
    const { owner, world, report } = await setup({ issueTracker: tracker });
    expect((await report(owner, { poiId: 'sc-001-entrance-2', hash: HASH, reason: 'not_visible' })).statusCode).toBe(201);
    const issue = tracker.createIssue.mock.calls[0]![0];
    expect(issue.title).toBe('POI-Bild gemeldet: cave_entrance sc-001-entrance-2');
    expect(issue.body).toContain(`https://ficsmap.test/w/${world.id}?cave=sc-001`);
    expect(issue.body).toContain('von Hand');
  });

  it('a second report of the same picture by the same member returns the first, without a new issue', async () => {
    const tracker = fakeTracker();
    const { owner, item, report, rows } = await setup({ issueTracker: tracker });
    await report(owner, { poiId: item.name, hash: HASH, reason: 'other' });
    const again = await report(owner, { poiId: item.name, hash: HASH, reason: 'wrong_object', comment: 'still' });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ id: 1, duplicate: true });
    expect(rows()).toHaveLength(1);
    expect(tracker.createIssue).toHaveBeenCalledTimes(1);
  });

  it('another member may report the same picture', async () => {
    const { owner, world, item, report, rows, deps, createUser, login } = await setup({ issueTracker: null });
    addMember(deps.db, world.id, createUser('m2'));
    const m2 = await login('m2');
    expect((await report(owner, { poiId: item.name, hash: HASH, reason: 'other' })).statusCode).toBe(201);
    expect((await report(m2, { poiId: item.name, hash: HASH, reason: 'other' })).statusCode).toBe(201);
    expect(rows()).toHaveLength(2);
  });

  it('without a tracker the report is stored without an issue', async () => {
    const { owner, item, report, rows } = await setup({ issueTracker: null });
    expect((await report(owner, { poiId: item.name, hash: HASH, reason: 'other' })).statusCode).toBe(201);
    expect(rows()[0]).toMatchObject({ issue_number: null, issue_url: null });
  });

  it('the default tracker comes from the config (Forgejo API, mocked fetch)', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ number: 3, html_url: 'https://git.test/o/r/issues/3' }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const probe = await makeTestApp();
      const item = probe.deps.dataset.items[0]!;
      await probe.app.close();
      const t = await makeTestApp({
        config: { ...testConfig, datasetDir: datasetWithPictures([item.name]), issueTracker: { url: 'https://git.test/api/v1/repos/o/r', token: TOKEN, labels: [] } },
      });
      const owner = await t.login('owner-1');
      const world = (await t.app.inject({ method: 'POST', url: '/api/worlds', headers: { ...json, cookie: owner }, payload: { name: 'W' } })).json() as { id: string };
      const res = await t.app.inject({ method: 'POST', url: `/api/worlds/${world.id}/poi-image-reports`, headers: { ...json, cookie: owner }, payload: { poiId: item.name, hash: HASH, reason: 'other' } });
      expect(res.statusCode).toBe(201);
      expect(JSON.stringify(res.json())).not.toContain(TOKEN);
      const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
      expect(calls.map(c => c[0])).toEqual(['https://git.test/api/v1/repos/o/r/issues']);
      expect((calls[0]![1].headers as Record<string, string>).authorization).toBe(`token ${TOKEN}`);
      expect(t.deps.db.prepare('SELECT issue_number FROM poi_image_reports').get()).toEqual({ issue_number: 3 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a failing tracker still stores the report, answers success and logs without the token; a repeat retries the issue', async () => {
    let fail = true;
    const fetchMock = vi.fn(async () => (fail
      ? new Response('{"message":"bad"}', { status: 500 })
      : new Response(JSON.stringify({ number: 8, html_url: 'https://git.test/o/r/issues/8' }), { status: 201 })));
    const tracker = forgejoTracker({ url: 'https://git.test/api/v1/repos/o/r', token: TOKEN, labels: [] }, { fetch: fetchMock as unknown as typeof fetch });
    const { owner, item, report, rows, logs } = await setup({ issueTracker: tracker });
    const res = await report(owner, { poiId: item.name, hash: HASH, reason: 'other' });
    expect(res.statusCode).toBe(201);
    expect(rows()[0]).toMatchObject({ issue_number: null });
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).toContain('HTTP 500');
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
    fail = false;
    const again = await report(owner, { poiId: item.name, hash: HASH, reason: 'other' });
    expect(again.json()).toEqual({ id: 1, duplicate: true });
    expect(rows()[0]).toMatchObject({ issue_number: 8, issue_url: 'https://git.test/o/r/issues/8' });
  });

  it('only members may report: 401 without login, 404 for a non-member', async () => {
    const { owner, world, item, report, createUser, login, app } = await setup({ issueTracker: null });
    const anon = await app.inject({ method: 'POST', url: `/api/worlds/${world.id}/poi-image-reports`, headers: json, payload: { poiId: item.name, hash: HASH, reason: 'other' } });
    expect(anon.statusCode).toBe(401);
    createUser('stranger');
    const stranger = await login('stranger');
    expect((await report(stranger, { poiId: item.name, hash: HASH, reason: 'other' })).statusCode).toBe(404);
    expect((await report(owner, { poiId: item.name, hash: HASH, reason: 'other' })).statusCode).toBe(201);
  });

  it('validates the body and accepts only pictures the dataset serves now', async () => {
    const { owner, item, report, rows } = await setup({ issueTracker: null });
    for (const bad of [
      { poiId: item.name, hash: HASH, reason: 'ugly' },
      { poiId: item.name, hash: HASH, reason: 'other', comment: 'x'.repeat(501) },
      { poiId: '../etc', hash: HASH, reason: 'other' },
      { poiId: item.name, reason: 'other' },
    ]) {
      const res = await report(owner, bad);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('invalid_body');
    }
    expect((await report(owner, { poiId: item.name, hash: '000000000000', reason: 'other' })).statusCode).toBe(404);
    expect((await report(owner, { poiId: 'Unknown_1', hash: HASH, reason: 'other' })).statusCode).toBe(404);
    expect(rows()).toEqual([]);
  });

  it('a dataset without pictures answers 404', async () => {
    const { owner, item, report } = await setup({ issueTracker: null, pictures: false });
    expect((await report(owner, { poiId: item.name, hash: HASH, reason: 'other' })).statusCode).toBe(404);
  });

  it(`allows ${POI_IMAGE_REPORTS_PER_HOUR} reports per member and hour`, async () => {
    const { owner, item, report } = await setup({ issueTracker: null });
    for (let i = 0; i < POI_IMAGE_REPORTS_PER_HOUR; i++) {
      expect((await report(owner, { poiId: item.name, hash: HASH, reason: 'other' })).statusCode).toBeLessThan(300);
    }
    const res = await report(owner, { poiId: item.name, hash: HASH, reason: 'other' });
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toBe('rate_limited');
  });
});
