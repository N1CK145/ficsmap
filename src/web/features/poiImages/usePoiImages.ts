import { useQuery } from '@tanstack/react-query';
import { poiImageIndexUrl, type PoiImageEntry, type PoiImageIndex } from '../../../shared/poiImages.js';
import { api, ApiClientError } from '../../app/api.js';
import { queryKeys } from '../../app/queryKeys.js';

/**
 * The pictures of a dataset version (`poi-images/index.json`) by POI id: `null` for a dataset built without them,
 * undefined while loading.
 */
export function usePoiImages(version: string): ReadonlyMap<string, PoiImageEntry> | null | undefined {
  return useQuery({
    queryKey: queryKeys.poiImages(version),
    queryFn: async () => {
      try {
        return new Map(Object.entries(await api<PoiImageIndex>('GET', poiImageIndexUrl(version))));
      } catch (e) {
        if (e instanceof ApiClientError && e.status === 404) return null;
        throw e;
      }
    },
    staleTime: Infinity,
  }).data;
}
