/**
 * Opens issues on a Forgejo or Gitea repository (`ISSUE_TRACKER_URL`, the repository's API base such as
 * `https://git.example.com/api/v1/repos/<owner>/<repo>`). Used for reports of POI pictures. The token
 * (`ISSUE_TRACKER_TOKEN`, scope `write:issue`) goes only into the Authorization header, never into errors or logs.
 */

export interface IssueTrackerConfig {
  /** The repository's API base, without a trailing slash. */
  url: string;
  token: string;
  /** Label names or ids to put on every issue (names are looked up once via `GET {url}/labels`). */
  labels: string[];
}

export interface CreatedIssue { number: number; url: string }

export interface IssueTracker {
  createIssue(issue: { title: string; body: string }): Promise<CreatedIssue>;
}

/** How long one request to the tracker may take. */
const TIMEOUT_MS = 10_000;
/** Labels per page when looking up label names (Forgejo's maximum page size is 50). */
const LABEL_PAGE = 50;
const MAX_LABEL_PAGES = 10;

export class IssueTrackerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IssueTrackerError';
  }
}

/**
 * A tracker on the Forgejo/Gitea API: `POST {url}/issues` with `{title, body, labels}` (label ids). Label names are
 * resolved to ids on the first issue; names the repository does not have are left out (reported through `warn`), and
 * when the lookup fails the issue is opened without labels.
 */
export function forgejoTracker(
  config: IssueTrackerConfig,
  opts: { fetch?: typeof fetch; warn?: (message: string) => void } = {},
): IssueTracker {
  const doFetch = opts.fetch ?? fetch;
  const base = config.url.replace(/\/+$/, '');
  const headers = { authorization: `token ${config.token}`, accept: 'application/json' };
  let labelIds: number[] | undefined;

  const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw new IssueTrackerError(`${method} ${path}: no answer (${e instanceof Error ? e.name : 'error'})`);
    }
    if (!res.ok) throw new IssueTrackerError(`${method} ${path}: HTTP ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new IssueTrackerError(`${method} ${path}: the answer is not JSON`);
    }
  };

  const resolveLabels = async (): Promise<number[]> => {
    if (labelIds) return labelIds;
    const ids = config.labels.filter(l => /^\d+$/.test(l)).map(Number);
    const names = config.labels.filter(l => !/^\d+$/.test(l));
    if (names.length > 0) {
      const byName = new Map<string, number>();
      for (let page = 1; page <= MAX_LABEL_PAGES; page++) {
        const list = await request('GET', `/labels?limit=${LABEL_PAGE}&page=${page}`);
        if (!Array.isArray(list)) throw new IssueTrackerError('GET /labels: not a list');
        for (const l of list as { id?: unknown; name?: unknown }[]) {
          if (typeof l.id === 'number' && typeof l.name === 'string') byName.set(l.name.toLowerCase(), l.id);
        }
        if (list.length < LABEL_PAGE) break;
      }
      const missing = names.filter(n => !byName.has(n.toLowerCase()));
      if (missing.length) opts.warn?.(`issue tracker: no label named ${missing.join(', ')}`);
      ids.push(...names.flatMap(n => byName.get(n.toLowerCase()) ?? []));
    }
    labelIds = ids;
    return ids;
  };

  return {
    async createIssue({ title, body }) {
      let labels: number[] = [];
      if (config.labels.length > 0) {
        try {
          labels = await resolveLabels();
        } catch (e) {
          opts.warn?.(`issue tracker: labels left out (${(e as Error).message})`);
        }
      }
      const issue = await request('POST', '/issues', { title, body, ...(labels.length > 0 && { labels }) }) as { number?: unknown; html_url?: unknown };
      if (typeof issue.number !== 'number' || typeof issue.html_url !== 'string') throw new IssueTrackerError('POST /issues: no issue number in the answer');
      return { number: issue.number, url: issue.html_url };
    },
  };
}
