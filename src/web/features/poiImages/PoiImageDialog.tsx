import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  POI_IMAGE_COMMENT_MAX, POI_IMAGE_REPORT_REASONS, poiImageUrl, type PoiImageEntry, type PoiImageReportDto,
  type PoiImageReportInput, type PoiImageReportReason,
} from '../../../shared/poiImages.js';
import { api, ApiClientError } from '../../app/api.js';
import type { ToastApi } from '../../components/Toast.js';
import { Button } from '../../components/Button.js';
import { Dialog } from '../../components/Dialog.js';
import { FIELD_LABEL } from '../../components/Field.js';

export interface PoiPicture {
  poiId: string;
  entry: PoiImageEntry;
  /** What the picture shows ("Somersloop, Grass Fields 12"): the dialog's title and, in a sentence, the alt text. */
  name: string;
}

/** The picture large ("view") or the form to report it ("report"). */
export type PoiImageDialogMode = 'view' | 'report';

/**
 * A POI picture in a dialog: large, with the credit and "Report picture", which turns the dialog into the report form
 * (reason, optional comment). A sent report shows a toast and closes the dialog.
 */
export function PoiImageDialog({ picture, mode, onMode, onClose, worldId, version, toast }: {
  picture: PoiPicture | null; mode: PoiImageDialogMode; onMode(mode: PoiImageDialogMode): void; onClose(): void;
  worldId: string; version: string; toast: ToastApi;
}) {
  const { t } = useTranslation();
  return (
    <Dialog
      open={picture !== null}
      onClose={onClose}
      title={mode === 'report' ? t('poiImage.reportTitle') : picture?.name}
      widthClass={mode === 'report' ? 'max-w-md' : 'max-w-5xl'}
    >
      {picture && (mode === 'view'
        ? (
          <div className="flex flex-col gap-3">
            {/* The large file loads only now; the small one (already loaded for the thumbnail) shows meanwhile. */}
            <img
              src={poiImageUrl(version, picture.entry, 'large')}
              alt={t('poiImage.alt', { name: picture.name })}
              width={picture.entry.large.w}
              height={picture.entry.large.h}
              className="h-auto w-full bg-bg bg-cover object-contain"
              style={{ backgroundImage: `url("${poiImageUrl(version, picture.entry, 'small')}")` }}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted">{t('poiImage.credit')}</span>
              <Button variant="ghost" size="sm" onClick={() => onMode('report')}>{t('poiImage.report')}</Button>
            </div>
          </div>
        )
        : <ReportForm picture={picture} worldId={worldId} version={version} toast={toast} onDone={onClose} />)}
    </Dialog>
  );
}

function ReportForm({ picture, worldId, version, toast, onDone }: {
  picture: PoiPicture; worldId: string; version: string; toast: ToastApi; onDone(): void;
}) {
  const { t } = useTranslation();
  const ids = { reasons: useId(), comment: useId(), count: useId() };
  const [reason, setReason] = useState<PoiImageReportReason | null>(null);
  const [comment, setComment] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async () => {
    if (!reason) return;
    setSending(true);
    setError(null);
    const body: PoiImageReportInput = { poiId: picture.poiId, hash: picture.entry.hash, reason, ...(comment.trim() && { comment: comment.trim() }) };
    try {
      const res = await api<PoiImageReportDto>('POST', `/api/worlds/${encodeURIComponent(worldId)}/poi-image-reports`, body);
      toast.show({ message: t(res.duplicate ? 'poiImage.alreadySent' : 'poiImage.sent') });
      onDone();
    } catch (e) {
      const code = e instanceof ApiClientError ? e.code : null;
      setError(t(code === 'rate_limited' ? 'poiImage.rateLimited' : code === 'not_found' ? 'poiImage.gone' : 'poiImage.failed'));
      setSending(false);
    }
  };

  return (
    <form className="flex flex-col gap-4" onSubmit={e => { e.preventDefault(); void send(); }}>
      <img
        src={poiImageUrl(version, picture.entry, 'small')}
        alt={t('poiImage.alt', { name: picture.name })}
        width={picture.entry.small.w}
        height={picture.entry.small.h}
        className="aspect-video h-auto w-full bg-bg object-cover"
      />
      <fieldset className="flex flex-col gap-1.5">
        <legend id={ids.reasons} className={`${FIELD_LABEL} mb-1.5`}>{t('poiImage.reason')}</legend>
        {POI_IMAGE_REPORT_REASONS.map(r => (
          <label key={r} className="flex min-h-8 cursor-pointer items-center gap-2 max-[899px]:min-h-11">
            <input
              type="radio"
              name={ids.reasons}
              value={r}
              checked={reason === r}
              onChange={() => setReason(r)}
              className="size-4 shrink-0 accent-accent focus-ring max-[899px]:size-5"
            />
            <span>{t(`poiImage.reasons.${r}`)}</span>
          </label>
        ))}
      </fieldset>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.comment} className={FIELD_LABEL}>{t('poiImage.comment')}</label>
        <textarea
          id={ids.comment}
          value={comment}
          maxLength={POI_IMAGE_COMMENT_MAX}
          rows={3}
          aria-describedby={ids.count}
          onChange={e => setComment(e.target.value)}
          className="chamfer resize-y border border-edge bg-bg px-3 py-2 text-fg transition-colors placeholder:text-muted hover:border-muted focus-ring max-[899px]:text-base"
        />
        <div id={ids.count} className="flex justify-between gap-2 text-xs text-muted">
          <span>{t('poiImage.publicHint')}</span>
          <span className="tabular-nums">{t('poiImage.commentCount', { count: comment.length, max: POI_IMAGE_COMMENT_MAX })}</span>
        </div>
      </div>
      {error && <p role="alert" className="text-sm text-conflict">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onDone}>{t('common.cancel')}</Button>
        <Button type="submit" variant="primary" disabled={!reason || sending}>{t('poiImage.send')}</Button>
      </div>
    </form>
  );
}
