import { useTranslation } from 'react-i18next';
import { typeById } from '../../../shared/collectibleTypes.js';
import type { Item } from '../../../shared/dataset.js';
import { detectLocale } from '../../../shared/i18n.js';
import type { WorldCtx } from '../../app/feature.js';
import { Button } from '../../components/Button.js';
import { PoiImage } from './PoiImage.js';
import { usePoiImages } from './usePoiImages.js';

/**
 * The item panel's picture: the collectible in the game, when the dataset has one (part `poi-images`), with the credit
 * and "Report picture" under it. Nothing without a picture.
 */
export function ItemPicture({ item, ctx }: { item: Item; ctx: WorldCtx }) {
  const { t, i18n } = useTranslation();
  const entry = usePoiImages(ctx.me.datasetVersion)?.get(item.name);
  if (!entry) return null;
  const biome = ctx.index.ds.biomes[item.biome]?.name[detectLocale([i18n.language])];
  const name = [t(typeById(item.type).labelKey), biome && `${biome}\u00a0${item.seq}`].filter(Boolean).join(', ');
  return (
    <section className="border-b border-line p-3" data-testid="item-picture">
      <PoiImage picture={{ poiId: item.name, entry, name }} ctx={ctx}>
        {report => (
          <div className="mt-1 flex items-center justify-between gap-2">
            <span className="min-w-0 text-xs leading-snug text-muted">{t('poiImage.credit')}</span>
            <Button variant="ghost" size="sm" onClick={report}>{t('poiImage.report')}</Button>
          </div>
        )}
      </PoiImage>
    </section>
  );
}
