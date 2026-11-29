import { useTranslation } from 'react-i18next';
import { caveEntranceId } from '../../../shared/poiImages.js';
import type { WorldCtx } from '../../app/feature.js';
import { PoiImage } from './PoiImage.js';
import { usePoiImages } from './usePoiImages.js';

/**
 * The pictures of a cave's entrances (the cave box): two per row, each labelled with its entrance number and opening
 * large (with "Report picture") on a click. Nothing when the dataset has none of them.
 */
export function EntrancePictures({ cave, caveNumber, entrances, ctx }: {
  cave: string; caveNumber: number; entrances: number; ctx: WorldCtx;
}) {
  const { t } = useTranslation();
  const index = usePoiImages(ctx.me.datasetVersion);
  if (!index) return null;
  const pictures = Array.from({ length: entrances }, (_, k) => ({ n: k + 1, id: caveEntranceId(cave, k + 1) }))
    .flatMap(({ n, id }) => {
      const entry = index.get(id);
      return entry ? [{ n, id, entry }] : [];
    });
  if (pictures.length === 0) return null;
  return (
    <ul aria-label={t('poiImage.entrances')} className="grid grid-cols-2 gap-1.5 p-2" data-testid="entrance-pictures">
      {pictures.map(p => (
        <li key={p.id}>
          <PoiImage
            picture={{ poiId: p.id, entry: p.entry, name: t('poiImage.entranceName', { cave: caveNumber, n: p.n }) }}
            label={t('poiImage.entrance', { n: p.n })}
            ctx={ctx}
          />
        </li>
      ))}
    </ul>
  );
}
