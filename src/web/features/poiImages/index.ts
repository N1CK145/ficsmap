import type { FeatureModule, WorldCtx } from '../../app/feature.js';
import { ItemPicture } from './ItemPicture.js';
import { usePoiImages } from './usePoiImages.js';

/** Loads the picture index when a world opens, so the item panel shows a picture without a jump when it opens. */
function PoiImagesPrefetch({ ctx }: { ctx: WorldCtx }) {
  usePoiImages(ctx.me.datasetVersion);
  return null;
}

/**
 * In-game pictures of collectibles and cave entrances (dataset part `poi-images`, optional): the first section of the
 * item panel, the entrances in the cave box (caves feature, `EntrancePictures`), each with "Report picture", which
 * reports it to the server (`POST /api/worlds/:id/poi-image-reports`). A dataset without pictures shows nothing.
 */
export const poiImagesFeature: FeatureModule = {
  id: 'poiImages',
  headerItems: [{ id: 'poi-images-prefetch', order: 100, Component: PoiImagesPrefetch }],
  itemDetailSections: [{ id: 'picture', order: 5, applies: () => true, Component: ItemPicture }],
};
