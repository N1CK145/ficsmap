import { API_KEY_RE, MAX_API_KEYS_PER_USER, SAVE_UPLOADS_PER_HOUR } from '../../src/shared/saveUpload.js';
import { addMember, makeTestApp } from './helpers.js';
import { fakeParser, fakeSaveBytes } from './fakeSave.js';

/** Account API keys (`/api/me/api-keys`) and the account upload (`POST /api/saves`), which picks the world by session. */

const ORIGIN = 'https://ficsmap.test';
const json = { origin: ORIGIN, 'content-type': 'application/json' };
const T1 = Date.UTC(2026, 10, 1, 12);
const T2 = Date.UTC(2026, 10, 2, 12);

async function setup() {
  const t = await makeTestApp({ now: () => 9_000, saveParser: fakeParser() });
  const owner = await t.login('owner-1');
  const mkWorld = async (name: string, cookie = owner) =>
    (await t.app.inject({ method: 'POST', url: '/api/worlds', headers: { ...json, cookie }, payload: { name } })).json() as { id: string };
  const createKey = (cookie = owner, payload: object = { label: 'PC' }) =>
    t.app.inject({ method: 'POST', url: '/api/me/api-keys', headers: { ...json, cookie }, payload });
  const key = async (cookie = owner) => (await createKey(cookie)).json().secret as string;
  /** Gives a world its session the old way: an upload with one of its world tokens. */
  const giveSession = async (worldId: string, session: string, cookie = owner) => {
    const tok = (await t.app.inject({ method: 'POST', url: `/api/worlds/${worldId}/upload-tokens`, headers: { ...json, cookie }, payload: { label: 'x' } })).json().secret as string;
    const res = await t.app.inject({
      method: 'POST', url: `/api/worlds/${worldId}/saves`,
      headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${tok}` }, payload: fakeSaveBytes(session, T1),
    });
    expect(res.statusCode).toBe(201);
  };
  const upload = (secret: string | undefined, body: Buffer, headers: Record<string, string> = {}) =>
    t.app.inject({
      method: 'POST', url: '/api/saves',
      headers: { 'content-type': 'application/octet-stream', ...(secret ? { authorization: `Bearer ${secret}` } : {}), ...headers },
      payload: body,
    });
  return { ...t, owner, mkWorld, createKey, key, giveSession, upload };
}

describe('account api keys', () => {
  it('a user creates a key (secret once), lists it without secret and revokes it', async () => {
    const { app, owner, createKey, deps } = await setup();
    const res = await createKey(owner, { label: '  Gaming PC  ' });
    expect(res.statusCode).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    const created = res.json();
    expect(created.secret).toMatch(API_KEY_RE);
    expect(created.key).toEqual({ id: expect.any(Number), label: 'Gaming PC', createdAt: 9_000, lastUsedAt: null });
    const row = deps.db.prepare('SELECT * FROM api_keys').get() as Record<string, unknown>;
    expect(JSON.stringify(row)).not.toContain(API_KEY_RE.exec(created.secret)![2]);

    const list = await app.inject({ url: '/api/me/api-keys', headers: { cookie: owner } });
    expect(list.json()).toEqual([created.key]);
    expect(list.body).not.toContain(created.secret);
    const del = (cookie: string) => app.inject({ method: 'DELETE', url: `/api/me/api-keys/${created.key.id}`, headers: { origin: ORIGIN, cookie } });
    expect((await del(owner)).statusCode).toBe(204);
    expect((await app.inject({ url: '/api/me/api-keys', headers: { cookie: owner } })).json()).toEqual([]);
    expect((await del(owner)).statusCode).toBe(404);
  });

  it('keys belong to their account; signed-out users get 401; a bad label is 400', async () => {
    const { app, createKey, login, createUser } = await setup();
    const id = (await createKey()).json().key.id;
    createUser('stranger');
    const stranger = await login('stranger');
    expect((await app.inject({ url: '/api/me/api-keys', headers: { cookie: stranger } })).json()).toEqual([]);
    expect((await app.inject({ method: 'DELETE', url: `/api/me/api-keys/${id}`, headers: { origin: ORIGIN, cookie: stranger } })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/me/api-keys' })).statusCode).toBe(401);
    expect((await createKey(stranger, { label: '   ' })).statusCode).toBe(400);
    expect((await createKey(stranger, { label: 'x'.repeat(81) })).statusCode).toBe(400);
    expect((await createKey(stranger, { label: 'x', anySession: true })).statusCode).toBe(400);
  });

  it(`allows ${MAX_API_KEYS_PER_USER} active keys per account (409 limit_reached)`, async () => {
    const { createKey } = await setup();
    for (let i = 0; i < MAX_API_KEYS_PER_USER; i++) expect((await createKey()).statusCode).toBe(201);
    const over = await createKey();
    expect(over.statusCode).toBe(409);
    expect(over.json().error).toBe('limit_reached');
  });
});

describe('account save upload', () => {
  it('sends each save to the world of its session, with the world in the answer and the key\'s last use', async () => {
    const { app, owner, mkWorld, giveSession, key, upload, deps } = await setup();
    const season = await mkWorld('Season');
    const letz = await mkWorld('Letz');
    await giveSession(season.id, 'Season 1.2 - Normal');
    await giveSession(letz.id, 'Letz Fetz');
    const k = await key();
    const a = await upload(k, fakeSaveBytes('Letz Fetz', T2), { 'x-save-name': encodeURIComponent('Letz Fetz_autosave_0.sav') });
    expect(a.statusCode).toBe(201);
    expect(a.json()).toMatchObject({ status: 'imported', sessionName: 'Letz Fetz', world: { id: letz.id, name: 'Letz' } });
    const b = await upload(k, fakeSaveBytes('Season 1.2 - Normal', T2));
    expect(b.json()).toMatchObject({ status: 'imported', world: { id: season.id, name: 'Season' } });
    const w = (await app.inject({ url: `/api/worlds/${letz.id}`, headers: { cookie: owner } })).json();
    expect(w.lastImport).toMatchObject({ sessionName: 'Letz Fetz', fileName: 'Letz Fetz_autosave_0.sav' });
    expect((await upload(k, fakeSaveBytes('Letz Fetz', T2))).json()).toMatchObject({ status: 'duplicate', world: { id: letz.id } });
    expect(deps.db.prepare('SELECT last_used_at FROM api_keys').pluck().get()).toBe(9_000);
  });

  it('409 no_world without a world of that session, 409 ambiguous_world with several', async () => {
    const { mkWorld, giveSession, key, upload } = await setup();
    const k = await key();
    // A world without any save has no session yet and is never picked.
    await mkWorld('Empty');
    const none = await upload(k, fakeSaveBytes('S', T2));
    expect(none.statusCode).toBe(409);
    expect(none.json().error).toBe('no_world');
    const w1 = await mkWorld('One');
    const w2 = await mkWorld('Two');
    await giveSession(w1.id, 'S');
    expect((await upload(k, fakeSaveBytes('S', T2))).json().world.id).toBe(w1.id);
    await giveSession(w2.id, 'S');
    const both = await upload(k, fakeSaveBytes('S', T2 + 1000));
    expect(both.statusCode).toBe(409);
    expect(both.json()).toMatchObject({ error: 'ambiguous_world' });
    expect(both.json().message).toContain('"One", "Two"');
  });

  it('only worlds the key\'s user owns or administers now: a plain member\'s upload finds none', async () => {
    const { owner, mkWorld, giveSession, key, upload, login, createUser, deps } = await setup();
    const w = await mkWorld('Shared');
    await giveSession(w.id, 'S', owner);
    const otherId = createUser('other');
    addMember(deps.db, w.id, otherId);
    const other = await login('other');
    const k = await key(other);
    const res = await upload(k, fakeSaveBytes('S', T2));
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('no_world');
    deps.db.prepare("UPDATE world_members SET role = 'admin' WHERE world_id = ? AND user_id = ?").run(w.id, otherId);
    const ok = await upload(k, fakeSaveBytes('S', T2));
    expect(ok.statusCode).toBe(201);
    expect(ok.json().world.id).toBe(w.id);
    // Back to member: the key stops reaching the world at once.
    deps.db.prepare("UPDATE world_members SET role = 'member' WHERE world_id = ? AND user_id = ?").run(w.id, otherId);
    expect((await upload(k, fakeSaveBytes('S', T2 + 1000))).statusCode).toBe(409);
  });

  it('needs a valid, active key; world tokens, cookies, wrong secrets and revoked keys are 401; no Origin needed', async () => {
    const { app, owner, mkWorld, giveSession, key, upload } = await setup();
    const w = await mkWorld('W');
    await giveSession(w.id, 'S');
    const body = fakeSaveBytes('S', T2);
    expect((await upload(undefined, body)).statusCode).toBe(401);
    expect((await upload(undefined, body, { cookie: owner, origin: ORIGIN })).statusCode).toBe(401);
    expect((await upload('nonsense', body)).headers['www-authenticate']).toBe('Bearer');
    const tok = (await app.inject({ method: 'POST', url: `/api/worlds/${w.id}/upload-tokens`, headers: { ...json, cookie: owner }, payload: { label: 'x' } })).json().secret;
    expect((await upload(tok, body)).statusCode).toBe(401);
    const k = await key();
    expect((await upload(k.slice(0, -1) + (k.endsWith('A') ? 'B' : 'A'), body)).statusCode).toBe(401);
    // A key does not work on the world route.
    const onWorld = await app.inject({
      method: 'POST', url: `/api/worlds/${w.id}/saves`,
      headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${k}` }, payload: body,
    });
    expect(onWorld.statusCode).toBe(401);
    expect((await upload(k, body, { 'content-type': 'text/plain' })).statusCode).toBe(415);
    expect((await upload(k, body)).statusCode).toBe(201);
    const id = (await app.inject({ url: '/api/me/api-keys', headers: { cookie: owner } })).json()[0].id;
    await app.inject({ method: 'DELETE', url: `/api/me/api-keys/${id}`, headers: { origin: ORIGIN, cookie: owner } });
    expect((await upload(k, fakeSaveBytes('S', T2 + 1000))).statusCode).toBe(401);
  });

  it(`allows ${SAVE_UPLOADS_PER_HOUR} uploads per key and hour (429)`, async () => {
    const { mkWorld, giveSession, key, upload } = await setup();
    const w = await mkWorld('W');
    await giveSession(w.id, 'S');
    const k = await key();
    const other = await key();
    for (let i = 0; i < SAVE_UPLOADS_PER_HOUR; i++) expect([200, 201]).toContain((await upload(k, fakeSaveBytes('S', T1))).statusCode);
    expect((await upload(k, fakeSaveBytes('S', T1))).statusCode).toBe(429);
    expect((await upload(other, fakeSaveBytes('S', T1))).statusCode).toBe(200);
  });

  it('keys are gone with their account', async () => {
    const { key, deps } = await setup();
    await key();
    deps.db.prepare('DELETE FROM users').run();
    expect(deps.db.prepare('SELECT count(*) AS n FROM api_keys').get()).toEqual({ n: 0 });
  });
});
