import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import type { PoiImageReportDto } from '../../shared/poiImages.js';
import { makeWorldGuards } from '../auth/guards.js';
import { HttpError } from '../errors.js';
import { forgejoTracker, type IssueTracker } from '../issueTracker.js';
import {
  createReport, findOwnReport, loadPoiImageIndex, poiKind, poiLink, PoiImageReportSchema, reportIssue, setReportIssue,
  type PoiImageReportRow,
} from '../domain/poiImageReports.js';

/** Reports per member and hour. */
export const POI_IMAGE_REPORTS_PER_HOUR = 10;

/**
 * `POST /api/worlds/:id/poi-image-reports`: a member reports a picture of the served dataset. The report is stored,
 * then an issue is opened on the configured tracker (`deps.issueTracker`, default from `ISSUE_TRACKER_*`). A failing or
 * missing tracker does not fail the report; it is logged. A second report of the same picture by the same member
 * returns the first one (and retries its issue when that failed).
 */
export function registerPoiImageReportRoutes(app: FastifyInstance, deps: AppDeps): void {
  const { db, config, dataset } = deps;
  const now = deps.now ?? Date.now;
  const { requireMember } = makeWorldGuards(db);
  const tracker: IssueTracker | null = deps.issueTracker !== undefined
    ? deps.issueTracker
    : config.issueTracker && forgejoTracker(config.issueTracker, { warn: m => app.log.warn(m) });

  const openIssue = async (report: PoiImageReportRow, reporterName: string, log: FastifyBaseLogger): Promise<void> => {
    if (!tracker || report.issue_number !== null) return;
    const entry = loadPoiImageIndex(config.datasetDir, config.datasetVersion)?.[report.poi_id];
    if (!entry) return;
    const issue = reportIssue({
      report, entry, reporterName,
      kind: poiKind(report.poi_id, dataset.byName.get(report.poi_id)?.type),
      link: poiLink(config.publicUrl, report.world_id, report.poi_id),
      datasetVersion: config.datasetVersion,
    });
    try {
      setReportIssue(db, report.id, await tracker.createIssue(issue));
    } catch (e) {
      // Only the message: it never holds the token.
      log.error({ report: report.id, error: (e as Error).message }, 'POI picture report: opening the issue failed');
    }
  };

  app.post('/api/worlds/:id/poi-image-reports', {
    preHandler: requireMember,
    config: {
      rateLimit: {
        max: POI_IMAGE_REPORTS_PER_HOUR,
        timeWindow: '1 hour',
        keyGenerator: (req: { user?: { id: number }; ip: string }) => (req.user ? `poi-report:u${req.user.id}` : req.ip),
      },
    },
  }, async (req, reply): Promise<PoiImageReportDto> => {
    const input = PoiImageReportSchema.parse(req.body);
    const entry = loadPoiImageIndex(config.datasetDir, config.datasetVersion)?.[input.poiId];
    // Only pictures the dataset serves now: an unknown POI or an old hash (the picture was replaced) is not found.
    if (!entry || entry.hash !== input.hash) throw new HttpError(404, 'not_found', 'No such picture');
    const user = req.user!;
    const existing = findOwnReport(db, user.id, input.poiId, input.hash);
    if (existing) {
      await openIssue(existing, user.display_name, req.log);
      return { id: existing.id, duplicate: true };
    }
    const report = createReport(db, {
      worldId: req.world!.id, poiId: input.poiId, hash: input.hash, reason: input.reason,
      comment: input.comment || null, reporterId: user.id,
    }, now());
    await openIssue(report, user.display_name, req.log);
    return reply.code(201).send({ id: report.id, duplicate: false });
  });
}
