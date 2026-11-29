import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { poiImageUrl } from '../../../shared/poiImages.js';
import type { WorldCtx } from '../../app/feature.js';
import { PoiImageDialog, type PoiImageDialogMode, type PoiPicture } from './PoiImageDialog.js';

/**
 * A POI picture as a button that opens it large (16:9 box, so nothing moves while it loads; loaded lazily). It shows
 * the small file; the large one loads only in the dialog. `children`
 * renders under it and gets `report()` to open the report form directly.
 */
export function PoiImage({ picture, ctx, className = '', label, children }: {
  picture: PoiPicture; ctx: WorldCtx; className?: string;
  /** A short text over the picture's corner (e.g. "Entrance 2"). */
  label?: string;
  children?: (report: () => void) => ReactNode;
}) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<PoiImageDialogMode | null>(null);
  const version = ctx.me.datasetVersion;
  return (
    <>
      <button
        type="button"
        onClick={() => setMode('view')}
        aria-label={t('poiImage.enlarge', { name: picture.name })}
        className={`relative block aspect-video w-full overflow-hidden bg-bg focus-ring ${className}`}
      >
        <img
          src={poiImageUrl(version, picture.entry, 'small')}
          alt={t('poiImage.alt', { name: picture.name })}
          width={picture.entry.small.w}
          height={picture.entry.small.h}
          loading="lazy"
          decoding="async"
          className="size-full object-cover transition-[filter] duration-100 hover:brightness-110"
        />
        {label && <span className="absolute bottom-1 left-1 bg-bg/80 px-1.5 py-0.5 text-xs font-medium text-fg">{label}</span>}
      </button>
      {children?.(() => setMode('report'))}
      <PoiImageDialog
        picture={mode === null ? null : picture}
        mode={mode ?? 'view'}
        onMode={setMode}
        onClose={() => setMode(null)}
        worldId={ctx.worldId}
        version={version}
        toast={ctx.toast}
      />
    </>
  );
}
