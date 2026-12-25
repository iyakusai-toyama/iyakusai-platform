import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { DEMO_SITE, DemoSiteStats } from '../../src/server/site-stats/demo.js';
import { SiteStatsService } from '../../src/server/site-stats/service.js';
import { ADMIN, seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// ログ › Webサイトの閲覧数 over HTTP in the demo composition (persona cookie): the committee members read it, temporary
// staff are answered 404, there is nothing to write, and without the service its meta says it is off.

const MEMBER = 'u-member';
const TEMP = 'u-temp-staff';

let app: FastifyInstance;

async function build(on = true) {
  const seed = await seedState();
  seed.users.push(
    { id: MEMBER, displayName: '合成 委員', roleLabel: '企画課', email: 'member@example.invalid', canManageAccess: false },
    { id: TEMP, displayName: '合成 臨時', roleLabel: '臨時スタッフ', email: 'temp@example.invalid', canManageAccess: false },
  );
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => T0, siteStats: on ? new SiteStatsService({ site: DEMO_SITE, source: new DemoSiteStats() }) : null });
}

async function call(userId: string | null, url: string, method: 'GET' | 'POST' = 'GET') {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, ...(method === 'POST' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}), ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}) },
    ...(method === 'POST' ? { payload: {} } : {}),
  });
  return { status: res.statusCode, json: res.json() as Record<string, unknown> };
}

afterEach(async () => {
  await app?.close();
});

describe('GET /api/site-stats', () => {
  it('committee members read the three periods; 28 days without one', async () => {
    await build();
    for (const who of [MEMBER, ADMIN]) {
      expect((await call(who, '/api/site-stats/meta')).json).toEqual({ enabled: true, site: DEMO_SITE });
      expect(await call(who, '/api/site-stats')).toMatchObject({ status: 200, json: { site: DEMO_SITE, days: 28, problem: null } });
    }
    for (const days of [7, 28, 90]) {
      const { json } = await call(MEMBER, `/api/site-stats?days=${days}`);
      expect(json.days).toBe(days);
      expect(json.daily).toHaveLength(days);
    }
  });

  it('refuses another period, temporary staff, a visitor and any writing', async () => {
    await build();
    for (const q of ['days=30', 'days=', 'days=7&days=28', 'property=1']) expect((await call(MEMBER, `/api/site-stats?${q}`)).status, q).toBe(400);
    for (const url of ['/api/site-stats', '/api/site-stats/meta']) {
      expect((await call(TEMP, url)).status).toBe(404);
      expect((await call(null, url)).status).toBe(401);
      expect((await call(ADMIN, url, 'POST')).status).toBe(404);
    }
  });

  it('says it is off without site-stats.json', async () => {
    await build(false);
    expect(await call(MEMBER, '/api/site-stats/meta')).toEqual({ status: 200, json: { enabled: false, site: null } });
    expect((await call(MEMBER, '/api/site-stats')).status).toBe(404);
  });
});
