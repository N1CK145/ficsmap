import { useQuery } from '@tanstack/react-query';
import type { ApiKeyDto, ApiKeyInput, CreatedApiKeyDto, UploadTokenDto } from '../../../shared/api.js';
import { api } from '../../app/api.js';
import { queryKeys } from '../../app/queryKeys.js';

const path = (worldId: string, id?: number) =>
  `/api/worlds/${encodeURIComponent(worldId)}/upload-tokens${id === undefined ? '' : `/${id}`}`;

/** The world's active upload tokens from scripts made per world (owner and admins); new scripts use API keys. */
export function useUploadTokens(worldId: string) {
  return useQuery({ queryKey: queryKeys.uploadTokens(worldId), queryFn: () => api<UploadTokenDto[]>('GET', path(worldId)) });
}

export function revokeUploadToken(worldId: string, id: number): Promise<void> {
  return api<void>('DELETE', path(worldId, id));
}

const keysPath = (id?: number) => `/api/me/api-keys${id === undefined ? '' : `/${id}`}`;

/** The signed-in account's active API keys. */
export function useApiKeys() {
  return useQuery({ queryKey: queryKeys.apiKeys(), queryFn: () => api<ApiKeyDto[]>('GET', keysPath()) });
}

export function createApiKey(input: ApiKeyInput): Promise<CreatedApiKeyDto> {
  return api<CreatedApiKeyDto>('POST', keysPath(), input);
}

export function revokeApiKey(id: number): Promise<void> {
  return api<void>('DELETE', keysPath(id));
}
