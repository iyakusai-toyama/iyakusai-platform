import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { SITE_STATS_DAYS, SITE_STATS_DEFAULT_DAYS, type SiteStatsDays, type SiteStatsMeta, type SiteStatsResponse } from '../../shared/site-stats.js';
import { DomainError, type User } from '../domain/types.js';
import type { SiteStatsService } from './service.js';

// ログ › Webサイトの閲覧数 (2026-12-25, ../../../docs/site-stats.md): read-only, for the same people as システムの更新.

export interface SiteStatsRouteDeps {
  /** The committee member asking, or null (temporary staff and accounts without Discord are answered 404). */
  viewer: (request: FastifyRequest) => User | null;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
}

const query = z.strictObject({ days: z.enum(SITE_STATS_DAYS.map(String) as [string, ...string[]]).optional() });

export function registerSiteStatsRoutes(app: FastifyInstance, service: SiteStatsService | null, deps: SiteStatsRouteDeps): void {
  const member = (request: FastifyRequest): void => {
    if (!deps.viewer(request)) throw new DomainError('not_found', '対象が見つからないか、閲覧権限がありません。');
  };
  app.get('/api/site-stats/meta', async (request): Promise<SiteStatsMeta> => {
    member(request);
    return { enabled: service !== null, site: service?.site ?? null };
  });
  if (!service) return;
  app.get('/api/site-stats', async (request): Promise<SiteStatsResponse> => {
    member(request);
    const { days } = deps.parse(query, request.query);
    return service.view(days === undefined ? SITE_STATS_DEFAULT_DAYS : (Number(days) as SiteStatsDays));
  });
}
