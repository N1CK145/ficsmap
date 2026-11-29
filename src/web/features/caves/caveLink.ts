import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router';
import type { WorldCtx } from '../../app/feature.js';
import { useUiStore } from '../../app/store.js';
import { boundsOf, useMapFit } from '../search/fit.js';
import { useCaveViewer } from './caveModels.js';
import { useCaveLayer, useCaves } from './useCaves.js';

/** The query parameter of a link to one cave: `/w/<world>?cave=<cave id>` (e.g. from a report of an entrance picture). */
export const CAVE_PARAM = 'cave';

/**
 * Opens a link to a cave: shows the map with the cave layer, fits the map to the cave and opens its box; an unknown cave
 * gets a toast. The parameter is then removed from the URL (replaced), like the item link's. Renders nothing.
 */
export function CaveLinkOpener({ ctx }: { ctx: WorldCtx }) {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const cave = params.get(CAVE_PARAM);
  const shapes = useCaves(ctx.me.datasetVersion, ctx.index.ds.bounds, cave !== null);
  const { toast } = ctx;

  useEffect(() => {
    if (cave === null || shapes === undefined) return;
    const k = shapes ? shapes.ids.indexOf(cave) : -1;
    const bounds = k >= 0 ? boundsOf(shapes!.caves[k]!) : null;
    if (bounds) {
      useUiStore.getState().setMainView('map');
      const layer = useCaveLayer.getState();
      if (!layer.visible) layer.toggle();
      useMapFit.getState().fit(bounds);
      useCaveViewer.getState().openPopup(cave, (bounds[0][0] + bounds[1][0]) / 2, (bounds[0][1] + bounds[1][1]) / 2);
    } else {
      toast.show({ message: t('caves.linkNotFound') });
    }
    setParams(p => {
      p.delete(CAVE_PARAM);
      return p;
    }, { replace: true });
  }, [cave, shapes, toast, t, setParams]);
  return null;
}
