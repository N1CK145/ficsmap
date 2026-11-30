import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppDeps } from '../app.js';
import type { SaveUploadResultDto } from '../../shared/api.js';
import { MAX_SAVE_UPLOAD_BYTES, SAVE_UPLOADS_PER_HOUR } from '../../shared/saveUpload.js';
import { HttpError } from '../errors.js';
import { authenticateUploadToken, touchUploadToken, uploadTokenId, type UploadTokenRow } from '../domain/uploadTokens.js';
import { apiKeyId, authenticateApiKey, touchApiKey, type ApiKeyRow } from '../domain/apiKeys.js';
import { applyUpload, findUploadWorld, planUpload } from '../domain/saveUpload.js';
import { getWorld, type WorldRow } from '../domain/worlds.js';
import { recordActivity } from '../domain/activity.js';
import { readSaveHeader } from '../parse/header.js';
import { SaveParseError, type SaveParser } from '../parse/pool.js';

declare module 'fastify' {
  interface FastifyRequest {
    uploadToken?: UploadTokenRow;
    apiKey?: ApiKeyRow;
  }
}

/**
 * The route patterns; `app.ts` exempts them from the cookie CSRF check (they take a bearer token, never a cookie).
 * `ACCOUNT_SAVE_UPLOAD_ROUTE` takes an account API key and picks the world; `SAVE_UPLOAD_ROUTE` a world's upload token.
 */
export const ACCOUNT_SAVE_UPLOAD_ROUTE = '/api/saves';
export const SAVE_UPLOAD_ROUTE = '/api/worlds/:id/saves';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BEARER = /^Bearer[ ]+([^\s]+)$/i;
/** Seconds a script should wait when the parse queue is full. */
const BUSY_RETRY_AFTER = 60;

function bearer(req: FastifyRequest): string | undefined {
  return BEARER.exec(req.headers.authorization ?? '')?.[1];
}

/**
 * The file name a script sends in `X-Save-Name` (percent-encoded UTF-8; raw bytes are accepted too), reduced to a
 * plain name: no path, no control characters, at most 255 characters. Only shown as the world's last import.
 */
export function saveFileName(header: unknown, sessionName: string): string {
  let name = typeof header === 'string' ? header : '';
  try {
    name = decodeURIComponent(name);
  } catch {
    name = Buffer.from(name, 'latin1').toString('utf8');
  }
  name = name.split(/[\\/]/).pop() ?? '';
  name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255);
  return name || `${sessionName.slice(0, 250) || 'save'}.sav`;
}

/** What the two upload routes share once the caller is known. */
interface UploadTarget {
  /** The world, or a function that picks it from the save's session (an account key). */
  world: WorldRow | ((sessionName: string) => WorldRow);
  /** Saves of another session than the world's are accepted. */
  anySession: boolean;
  userId: number;
  /** For the log line. */
  by: Record<string, number>;
}

/**
 * The save watcher's upload. `Authorization: Bearer <key>`, the raw `.sav` as `application/octet-stream` (at most
 * MAX_SAVE_UPLOAD_BYTES), optional `X-Save-Name`. The key is checked before the body is read. The header decides the
 * world (account key) and the plan (session, newer or older, duplicate) without parsing; then the save is parsed in a
 * worker (`parse/pool.ts`) and applied (`domain/saveUpload.ts`). Answers 201 `imported`/`snapshot` or 200 `duplicate`
 * (`SaveUploadResultDto`).
 * - `POST /api/saves` with an account API key: the world is the one of the key's user (as owner or admin) whose
 *   session is the save's (`findUploadWorld`); 409 `no_world` or `ambiguous_world` otherwise.
 * - `POST /api/worlds/:id/saves` with an upload token of that world (older scripts).
 */
export function registerSaveRoutes(app: FastifyInstance, deps: AppDeps & { saveParser: SaveParser }): void {
  const { db, dataset, hub, saveParser } = deps;
  const now = deps.now ?? Date.now;

  const refuse = (reply: FastifyReply, what: string): never => {
    reply.header('WWW-Authenticate', 'Bearer');
    throw new HttpError(401, 'unauthorized', `Invalid or revoked ${what}`);
  };
  const checkContentType = (req: FastifyRequest): void => {
    if (!/^application\/octet-stream\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
      throw new HttpError(415, 'invalid_body', 'The body must be a .sav file sent as application/octet-stream');
    }
  };
  /** Per key (its id); a request without a well-formed key counts against its IP. */
  const rateLimit = (prefix: string, idOf: (key: string) => string | undefined) => ({
    max: SAVE_UPLOADS_PER_HOUR,
    timeWindow: '1 hour',
    keyGenerator: (req: FastifyRequest) => {
      const id = idOf(bearer(req) ?? '');
      return id ? `saves:${prefix}:${id}` : `saves:ip:${req.ip}`;
    },
  });

  async function receive(req: FastifyRequest, reply: FastifyReply, target: UploadTarget): Promise<SaveUploadResultDto> {
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) throw new HttpError(400, 'invalid_body', 'The body must be a .sav file');
    // A copy the worker can own (the request's buffer may share memory with others).
    const buffer = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
    const header = readSaveHeader(buffer);
    if (!header) throw new HttpError(400, 'invalid_body', 'The file has no readable Satisfactory save header');
    const pick = (): WorldRow => (typeof target.world === 'function' ? target.world(header.sessionName) : target.world);
    const duplicate = (world: WorldRow) => reply.code(200).send({
      status: 'duplicate', sessionName: header.sessionName, saveTime: header.saveTime, snapshot: true, world: { id: world.id, name: world.name },
    } satisfies SaveUploadResultDto);

    const first = pick();
    if (planUpload(db, first, header, target.anySession) === 'duplicate') return duplicate(first);

    let parsed;
    try {
      parsed = await saveParser.parse(buffer);
    } catch (err) {
      if (!(err instanceof SaveParseError)) throw err;
      if (err.code === 'busy' || err.code === 'timeout') {
        reply.header('Retry-After', String(BUSY_RETRY_AFTER));
        throw new HttpError(503, 'busy', err.message);
      }
      throw new HttpError(400, 'invalid_body', err.message);
    }
    // The worlds may have changed while the save was parsed (a browser import, another upload, a role): pick and plan again.
    const world = typeof target.world === 'function' ? pick() : getWorld(db, first.id);
    if (!world) throw new HttpError(404, 'not_found', 'Not found');
    const result = { ...parsed.result, meta: { ...parsed.result.meta, sessionName: header.sessionName, saveTime: header.saveTime } };
    const plan = planUpload(db, world, header, target.anySession);
    if (plan === 'duplicate') return duplicate(world);
    const { dto, events } = await applyUpload(db, dataset, {
      world, plan, result, userId: target.userId, now: now(),
      fileName: saveFileName(req.headers['x-save-name'], header.sessionName),
    });
    for (const e of events) hub!.broadcast(world.id, e);
    const kind = events.some(e => e.type === 'import') ? 'import' : events.some(e => e.type === 'snapshots') ? 'snapshots' : null;
    if (kind) recordActivity(db, world.id, { kind, userId: target.userId }, now());
    req.log.info({ world: world.id, ...target.by, status: dto.status, parseMs: parsed.timing.parseMs, totalMs: parsed.timing.totalMs, bytes: body.length }, 'save uploaded');
    return reply.code(201).send(dto);
  }

  void app.register(async scope => {
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_SAVE_UPLOAD_BYTES }, async (_req: FastifyRequest, body: Buffer) => body);

    scope.post(ACCOUNT_SAVE_UPLOAD_ROUTE, {
      bodyLimit: MAX_SAVE_UPLOAD_BYTES,
      // Before the body is read: an unknown or revoked key never gets the server to buffer a save.
      onRequest: async (req, reply) => {
        const key = bearer(req);
        const row = key ? authenticateApiKey(db, key) : null;
        if (!row) return refuse(reply, 'API key');
        checkContentType(req);
        req.apiKey = row;
      },
      config: { rateLimit: rateLimit('key', apiKeyId) },
    }, async (req, reply): Promise<SaveUploadResultDto> => {
      const key = req.apiKey!;
      touchApiKey(db, key.id, now());
      return receive(req, reply, {
        world: sessionName => findUploadWorld(db, key.user_id, sessionName),
        anySession: false,
        userId: key.user_id,
        by: { apiKey: key.id },
      });
    });

    scope.post(SAVE_UPLOAD_ROUTE, {
      bodyLimit: MAX_SAVE_UPLOAD_BYTES,
      // Before the body is read: an unknown or revoked token never gets the server to buffer a save.
      onRequest: async (req, reply) => {
        const id = (req.params as { id?: string }).id ?? '';
        const token = bearer(req);
        const row = token && UUID_RE.test(id) ? authenticateUploadToken(db, id, token) : null;
        const world = row ? getWorld(db, id) : undefined;
        if (!row || !world) return refuse(reply, 'upload token');
        checkContentType(req);
        req.uploadToken = row;
        req.world = world;
      },
      config: { rateLimit: rateLimit('token', uploadTokenId) },
    }, async (req, reply): Promise<SaveUploadResultDto> => {
      const token = req.uploadToken!;
      touchUploadToken(db, token.id, now());
      return receive(req, reply, {
        world: req.world!,
        anySession: token.any_session === 1,
        userId: token.created_by ?? req.world!.owner_id,
        by: { token: token.id },
      });
    });
  });
}
