import { describe, expect, it, vi } from 'vitest';
import { forgejoTracker, IssueTrackerError } from '../../src/server/issueTracker.js';

const TOKEN = 'secret-token-value';
const BASE = 'https://git.example.test/api/v1/repos/owner/repo';

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown }

/** A fetch that answers by "METHOD path?query" with [status, json]. */
function mockFetch(routes: Record<string, [number, unknown] | Error>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const answer = routes[`${method} ${url.slice(BASE.length)}`];
    if (!answer) return new Response('{}', { status: 404 });
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify(answer[1]), { status: answer[0], headers: { 'content-type': 'application/json' } });
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const created: [number, unknown] = [201, { number: 42, html_url: 'https://git.example.test/owner/repo/issues/42', id: 9 }];

describe('forgejoTracker', () => {
  it('opens an issue with the token in the Authorization header', async () => {
    const { fetch, calls } = mockFetch({ 'POST /issues': created });
    const tracker = forgejoTracker({ url: `${BASE}/`, token: TOKEN, labels: [] }, { fetch });
    await expect(tracker.createIssue({ title: 'T', body: 'B' })).resolves.toEqual({ number: 42, url: 'https://git.example.test/owner/repo/issues/42' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: `${BASE}/issues`, method: 'POST', body: { title: 'T', body: 'B' } });
    expect(calls[0]!.headers.authorization).toBe(`token ${TOKEN}`);
  });

  it('looks label names up once (over pages), takes ids as they are and warns about unknown names', async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => ({ id: 100 + i, name: `l${i}` }));
    const { fetch, calls } = mockFetch({
      'GET /labels?limit=50&page=1': [200, page1],
      'GET /labels?limit=50&page=2': [200, [{ id: 7, name: 'POI-Bild' }]],
      'POST /issues': created,
    });
    const warn = vi.fn();
    const tracker = forgejoTracker({ url: BASE, token: TOKEN, labels: ['poi-bild', '3', 'missing'] }, { fetch, warn });
    await tracker.createIssue({ title: 'T', body: 'B' });
    await tracker.createIssue({ title: 'T2', body: 'B2' });
    expect(calls.map(c => `${c.method} ${c.url.slice(BASE.length)}`)).toEqual([
      'GET /labels?limit=50&page=1', 'GET /labels?limit=50&page=2', 'POST /issues', 'POST /issues',
    ]);
    expect(calls[2]!.body).toEqual({ title: 'T', body: 'B', labels: [3, 7] });
    expect(warn).toHaveBeenCalledWith('issue tracker: no label named missing');
  });

  it('opens the issue without labels when the label lookup fails', async () => {
    const { fetch, calls } = mockFetch({ 'GET /labels?limit=50&page=1': [403, { message: 'no' }], 'POST /issues': created });
    const warn = vi.fn();
    await forgejoTracker({ url: BASE, token: TOKEN, labels: ['bug'] }, { fetch, warn }).createIssue({ title: 'T', body: 'B' });
    expect(calls[1]!.body).toEqual({ title: 'T', body: 'B' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('labels left out'));
  });

  it('fails with an error that names the status but never the token', async () => {
    const { fetch } = mockFetch({ 'POST /issues': [401, { message: 'token is required' }] });
    const err = await forgejoTracker({ url: BASE, token: TOKEN, labels: [] }, { fetch }).createIssue({ title: 'T', body: 'B' }).then(() => new Error('resolved'), (e: unknown) => e as Error);
    expect(err).toBeInstanceOf(IssueTrackerError);
    expect(err.message).toBe('POST /issues: HTTP 401');
    expect(err.message).not.toContain(TOKEN);
  });

  it('fails on a network error and on an answer without an issue number', async () => {
    const net = mockFetch({ 'POST /issues': new TypeError(`fetch failed for ${TOKEN}`) });
    const e1 = await forgejoTracker({ url: BASE, token: TOKEN, labels: [] }, { fetch: net.fetch }).createIssue({ title: 'T', body: 'B' }).then(() => new Error('resolved'), (e: unknown) => e as Error);
    expect(e1.message).toBe('POST /issues: no answer (TypeError)');
    const odd = mockFetch({ 'POST /issues': [201, { id: 1 }] });
    await expect(forgejoTracker({ url: BASE, token: TOKEN, labels: [] }, { fetch: odd.fetch }).createIssue({ title: 'T', body: 'B' }))
      .rejects.toThrow('no issue number');
  });
});
