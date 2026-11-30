import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../app.js';
import type { ApiKeyDto, CreatedApiKeyDto } from '../../shared/api.js';
import { MAX_API_KEY_LABEL } from '../../shared/saveUpload.js';
import { requireUser } from '../auth/guards.js';
import { HttpError } from '../errors.js';
import { createApiKey, listApiKeys, revokeApiKey } from '../domain/apiKeys.js';

const Body = z.object({ label: z.string().trim().min(1).max(MAX_API_KEY_LABEL) }).strict();
const KEY_ID = /^[1-9][0-9]{0,15}$/;

/**
 * The signed-in account's API keys (used by the save watcher, `POST /api/saves`):
 * - `GET /api/me/api-keys`: the active keys, without secrets.
 * - `POST /api/me/api-keys` `{label}`: 201 `{key, secret}`; the secret is shown this once.
 * - `DELETE /api/me/api-keys/:kid`: revokes it (204).
 */
export function registerApiKeyRoutes(app: FastifyInstance, deps: AppDeps): void {
  const { db } = deps;
  const now = deps.now ?? Date.now;

  app.get('/api/me/api-keys', { preHandler: requireUser }, async (req, reply): Promise<ApiKeyDto[]> => {
    reply.header('Cache-Control', 'no-store');
    return listApiKeys(db, req.user!.id);
  });

  app.post('/api/me/api-keys', {
    preHandler: requireUser,
    config: { rateLimit: { max: 30, timeWindow: '1 hour' } },
  }, async (req, reply): Promise<CreatedApiKeyDto> => {
    const body = Body.parse(req.body);
    const created = createApiKey(db, req.user!.id, body, now());
    return reply.code(201).header('Cache-Control', 'no-store').send(created);
  });

  app.delete('/api/me/api-keys/:kid', { preHandler: requireUser }, async (req, reply) => {
    const kid = (req.params as { kid?: string }).kid ?? '';
    if (!KEY_ID.test(kid)) throw new HttpError(404, 'not_found', 'Not found');
    revokeApiKey(db, req.user!.id, Number(kid), now());
    return reply.code(204).send();
  });
}
