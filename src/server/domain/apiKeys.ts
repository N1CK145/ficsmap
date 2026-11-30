import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db/db.js';
import type { ApiKeyDto, ApiKeyInput } from '../../shared/api.js';
import { API_KEY_RE, MAX_API_KEYS_PER_USER } from '../../shared/saveUpload.js';
import { HttpError } from '../errors.js';

/**
 * API keys of an account: a key acts for its user without a session cookie. Today it only uploads saves
 * (`POST /api/saves`), and only to worlds the user owns or administers at the time of the upload. The key is
 * `fsk_<id>_<secret>`; only the SHA-256 of the secret is stored. The id finds the row, the secret is compared in
 * constant time, so a guess learns nothing from timing. Revoking sets `revoked_at`; a revoked key never works again.
 */

export interface ApiKeyRow {
  id: number;
  user_id: number;
  label: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

const hashSecret = (secret: string): Buffer => createHash('sha256').update(secret).digest();

function toDto(r: ApiKeyRow): ApiKeyDto {
  return { id: r.id, label: r.label, createdAt: r.created_at, lastUsedAt: r.last_used_at };
}

const COLUMNS = 'id, user_id, label, created_at, last_used_at, revoked_at';

/** Creates a key; the secret is returned this once. 409 `limit_reached` beyond MAX_API_KEYS_PER_USER active ones. */
export function createApiKey(db: Db, userId: number, input: ApiKeyInput, now: number): { key: ApiKeyDto; secret: string } {
  const secret = randomBytes(32).toString('base64url');
  return db.transaction(() => {
    const { n } = db.prepare('SELECT count(*) AS n FROM api_keys WHERE user_id = ? AND revoked_at IS NULL').get(userId) as { n: number };
    if (n >= MAX_API_KEYS_PER_USER) {
      throw new HttpError(409, 'limit_reached', `An account has at most ${MAX_API_KEYS_PER_USER} API keys`);
    }
    const id = Number(db.prepare('INSERT INTO api_keys(user_id, label, secret_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(userId, input.label, hashSecret(secret), now).lastInsertRowid);
    const row = db.prepare(`SELECT ${COLUMNS} FROM api_keys WHERE id = ?`).get(id) as ApiKeyRow;
    return { key: toDto(row), secret: `fsk_${id}_${secret}` };
  })();
}

/** The account's active keys, newest first. */
export function listApiKeys(db: Db, userId: number): ApiKeyDto[] {
  const rows = db.prepare(`SELECT ${COLUMNS} FROM api_keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id DESC`)
    .all(userId) as ApiKeyRow[];
  return rows.map(toDto);
}

/** Revokes one active key of this account; 404 when there is none with this id. */
export function revokeApiKey(db: Db, userId: number, id: number, now: number): void {
  const { changes } = db.prepare('UPDATE api_keys SET revoked_at = ? WHERE user_id = ? AND id = ? AND revoked_at IS NULL')
    .run(now, userId, id);
  if (changes === 0) throw new HttpError(404, 'not_found', 'Not found');
}

/** The id in a well-formed key (`fsk_<id>_…`), for rate limiting; undefined otherwise. */
export function apiKeyId(key: string): string | undefined {
  return API_KEY_RE.exec(key)?.[1];
}

/** The active key row for this key, or null: malformed, unknown, revoked or a wrong secret all look the same. */
export function authenticateApiKey(db: Db, key: string): ApiKeyRow | null {
  const m = API_KEY_RE.exec(key);
  if (!m) return null;
  const row = db.prepare(`SELECT ${COLUMNS}, secret_hash FROM api_keys WHERE id = ?`)
    .get(Number(m[1])) as (ApiKeyRow & { secret_hash: Buffer }) | undefined;
  // Hash and compare even without a row, so an unknown id costs the same as a wrong secret.
  const expected = row?.secret_hash ?? Buffer.alloc(32);
  const ok = timingSafeEqual(hashSecret(m[2]!), expected);
  if (!row || !ok || row.revoked_at !== null) return null;
  const { secret_hash: _hash, ...rest } = row;
  return rest;
}

export function touchApiKey(db: Db, id: number, now: number): void {
  db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(now, id);
}
