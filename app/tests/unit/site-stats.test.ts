import { generateKeyPairSync, createVerify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sitePageUrl, siteDeviceLabel, siteSourceLabel, type SiteStatsFigures, type SiteStatsRange } from '../../src/shared/site-stats.js';
import { ConfigError } from '../../src/server/auth.js';
import { GOOGLE_TOKEN_URL } from '../../src/server/google/service-account.js';
import { HttpError } from '../../src/server/http/http-error.js';
import { loadSiteStatsConfig, SITE_STATS_CONFIG_FILE, validateSiteStatsConfig } from '../../src/server/site-stats/config.js';
import { DemoSiteStats } from '../../src/server/site-stats/demo.js';
import { GoogleSiteStats, parseSiteStats, SITE_STATS_API, SiteStatsError, siteStatsRequests, type SiteStatsFailure } from '../../src/server/site-stats/google.js';
import { SITE_STATS_PROBLEMS, siteStatsRange, SiteStatsService } from '../../src/server/site-stats/service.js';

// ログ › Webサイトの閲覧数 (2026-12-25): site-stats.json, the request to Google Analytics and its answer, and the readings
// kept in memory. Google is a stand-in; the key, the property and the site are synthetic.

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const KEY = { clientEmail: 'stats@demo-project.iam.gserviceaccount.com', privateKey };
const CONFIG = { key: KEY, propertyId: '123456789', siteHost: 'www.festival.example' };
/** 2026-12-25 09:00 in Japan. */
const NOW = Date.parse('2026-12-25T00:00:00Z');
const RANGE = siteStatsRange(7, new Date(NOW));

const report = (dims: string[], metrics: string[], rows: [string[], number[]][], metadata: Record<string, unknown> = { timeZone: 'Asia/Tokyo' }) => ({
  dimensionHeaders: dims.map((name) => ({ name })),
  metricHeaders: metrics.map((name) => ({ name, type: 'TYPE_INTEGER' })),
  ...(rows.length > 0 ? { rows: rows.map(([d, m]) => ({ dimensionValues: d.map((value) => ({ value })), metricValues: m.map((v) => ({ value: String(v) })) })) } : {}),
  rowCount: rows.length,
  metadata,
  kind: 'analyticsData#runReport',
});

const ANSWER = {
  kind: 'analyticsData#batchRunReports',
  reports: [
    report(['dateRange'], ['screenPageViews', 'activeUsers', 'sessions'], [[['previous'], [40, 9, 12]], [['current'], [120, 30, 45]], [['today'], [5, 2, 2]]]),
    report(['date'], ['screenPageViews', 'activeUsers'], [[['20261224'], [70, 20]], [['20261218'], [50, 12]]]),
    report(['pagePath', 'pageTitle'], ['screenPageViews'], [[['/2026/', 'ホーム'], [60]], [['/2026/timetable.html', '旧い題'], [10]], [['/2026/timetable.html', 'タイムテーブル'], [30]], [['(other)', '(other)'], [15]], [['/x', '(not set)'], [5]]]),
    report(['sessionDefaultChannelGroup'], ['sessions'], [[['Organic Search'], [30]], [['Direct'], [15]]]),
    report(['deviceCategory'], ['sessions'], [[['desktop'], [10]], [['mobile'], [35]]], { timeZone: 'Asia/Tokyo', subjectToThresholding: true }),
  ],
};

describe('site-stats.json', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-site-stats-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const mailConfig = () => path.join(dir, 'mailbox.json');

  it('is off without the file, and reads the key, the property and the host', () => {
    expect(loadSiteStatsConfig(mailConfig())).toBeNull();
    const keyFile = path.join(dir, 'key.json');
    writeFileSync(keyFile, JSON.stringify({ type: 'service_account', client_email: KEY.clientEmail, private_key: privateKey }), { mode: 0o600 });
    writeFileSync(path.join(dir, SITE_STATS_CONFIG_FILE), JSON.stringify({ version: 1, serviceAccountKeyFile: keyFile, propertyId: '123456789', siteHost: 'www.festival.example' }));
    expect(loadSiteStatsConfig(mailConfig())).toEqual(CONFIG);
    writeFileSync(path.join(dir, SITE_STATS_CONFIG_FILE), '{ "version": 1, ');
    expect(() => loadSiteStatsConfig(mailConfig())).toThrow(/JSON として読み込めません/);
  });

  it('refuses a measurement or container ID, an address in place of the host, and unknown keys', () => {
    const base = { version: 1, serviceAccountKeyFile: 'x', propertyId: '123456789', siteHost: 'www.festival.example' };
    expect(validateSiteStatsConfig(base, KEY)).toEqual(CONFIG);
    for (const propertyId of ['G-TEST000001', 'GTM-TEST0001', 123456789, '', '12 34', undefined]) expect(() => validateSiteStatsConfig({ ...base, propertyId }, KEY), String(propertyId)).toThrow(/プロパティ ID（数字だけ）/);
    for (const siteHost of ['https://www.festival.example', 'www.festival.example/', 'WWW.festival.example', 'localhost', 'a..example', undefined]) expect(() => validateSiteStatsConfig({ ...base, siteHost }, KEY), String(siteHost)).toThrow(/siteHost/);
    expect(() => validateSiteStatsConfig({ ...base, version: 2 }, KEY)).toThrow(/version は 1/);
    expect(() => validateSiteStatsConfig({ ...base, measurementId: 'G-TEST000001' }, KEY)).toThrow(/知らない項目があります: measurementId/);
    expect(() => validateSiteStatsConfig([], KEY)).toThrow(ConfigError);
  });

  it('has an example of the right form', () => {
    const example = JSON.parse(readFileSync(path.resolve('deploy/unified/site-stats.example.json'), 'utf8')) as unknown;
    expect(validateSiteStatsConfig(example, KEY)).toMatchObject({ propertyId: '123456789', siteHost: 'www.example.jp' });
  });
});

describe('the period', () => {
  it('ends yesterday in Japan, with as many days before it to compare', () => {
    expect(RANGE).toEqual({ from: '2026-12-18', to: '2026-12-24', previousFrom: '2026-12-11', previousTo: '2026-12-17', today: '2026-12-25' });
    // 00:30 in Japan is still the day before in UTC.
    expect(siteStatsRange(28, new Date('2026-12-31T15:30:00Z'))).toEqual({ from: '2026-12-04', to: '2026-12-31', previousFrom: '2026-11-06', previousTo: '2026-12-03', today: '2027-01-01' });
  });
});

describe('Google Analytics', () => {
  const google = (reply: (url: string, init: RequestInit) => Response | Promise<Response>, now = () => NOW) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      return reply(String(url), init!);
    }) as typeof fetch;
    return { source: new GoogleSiteStats(CONFIG, fetchImpl, now), calls };
  };
  const token = () => Response.json({ access_token: 'synthetic-access-token-0001', expires_in: 3600, token_type: 'Bearer' });

  it('asks for five reports of the site alone, with the read-only scope, and reuses the token', async () => {
    const { source, calls } = google((url) => (url === GOOGLE_TOKEN_URL ? token() : Response.json(ANSWER)));
    await source.read(RANGE);
    await source.read(RANGE);
    expect(calls.map((c) => c.url)).toEqual([GOOGLE_TOKEN_URL, ...Array(2).fill(`${SITE_STATS_API}/properties/123456789:batchRunReports`)]);
    const assertion = new URLSearchParams(String(calls[0]!.init.body)).get('assertion')!;
    const [header, claims, signature] = assertion.split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'))).toMatchObject({ iss: KEY.clientEmail, scope: 'https://www.googleapis.com/auth/analytics.readonly' });
    expect(createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    expect((calls[1]!.init.headers as Record<string, string>).authorization).toBe('Bearer synthetic-access-token-0001');
    const { requests } = JSON.parse(String(calls[1]!.init.body)) as { requests: Record<string, unknown>[] };
    expect(requests).toEqual(siteStatsRequests(RANGE, 'www.festival.example'));
    // Google takes at most five reports in a request, and four date ranges in a report.
    expect(requests).toHaveLength(5);
    expect(requests[0]!.dateRanges).toHaveLength(3);
    for (const r of requests) expect(r.dimensionFilter).toEqual({ filter: { fieldName: 'hostName', stringFilter: { matchType: 'EXACT', value: 'www.festival.example' } } });
  });

  it('reads the answer by its headers: every day, a page once under its most viewed title, the largest first', () => {
    const f = parseSiteStats(ANSWER, RANGE);
    expect(f.totals).toEqual({ views: 120, visitors: 30, visits: 45 });
    expect(f.previous).toEqual({ views: 40, visitors: 9, visits: 12 });
    expect(f.today).toEqual({ views: 5, visitors: 2, visits: 2 });
    expect(f.daily.map((d) => [d.date, d.views, d.visitors])).toEqual([
      ['2026-12-18', 50, 12],
      ['2026-12-19', 0, 0],
      ['2026-12-20', 0, 0],
      ['2026-12-21', 0, 0],
      ['2026-12-22', 0, 0],
      ['2026-12-23', 0, 0],
      ['2026-12-24', 70, 20],
    ]);
    expect(f.pages).toEqual([
      { path: '/2026/', title: 'ホーム', views: 60 },
      { path: '/2026/timetable.html', title: 'タイムテーブル', views: 40 },
      { path: null, title: '', views: 15 },
      { path: '/x', title: '', views: 5 },
    ]);
    expect(f.pageCount).toBe(3);
    expect(f.sources).toEqual([{ key: 'Organic Search', visits: 30 }, { key: 'Direct', visits: 15 }]);
    expect(f.devices).toEqual([{ key: 'mobile', visits: 35 }, { key: 'desktop', visits: 10 }]);
    expect(f).toMatchObject({ timeZone: 'Asia/Tokyo', withheld: true });
  });

  it('takes a property with nothing recorded as 0, and makes plain text of a title sent from outside', () => {
    const empty = parseSiteStats({ reports: Array.from({ length: 5 }, () => ({ rowCount: 0, metadata: { timeZone: 'Asia/Tokyo', emptyReason: 'x' } })) }, RANGE);
    expect(empty.totals).toEqual({ views: 0, visitors: 0, visits: 0 });
    expect(empty.daily).toHaveLength(7);
    expect(empty).toMatchObject({ pages: [], pageCount: 0, sources: [], devices: [], withheld: false });
    const odd = structuredClone(ANSWER);
    odd.reports[2] = report(['pagePath', 'pageTitle'], ['screenPageViews'], [[['/a', `題\u202e\u0000\n${'あ'.repeat(300)}`], [1]]]);
    const title = parseSiteStats(odd, RANGE).pages[0]!.title;
    expect(title).toHaveLength(200);
    expect(title.startsWith('題 あ')).toBe(true);
  });

  it('refuses an answer of another form', () => {
    const bad = structuredClone(ANSWER) as { reports: { rows?: { metricValues: unknown[] }[] }[] };
    bad.reports[0]!.rows![0]!.metricValues = [{ value: '-1' }, { value: '1' }, { value: '1' }];
    for (const answer of [null, {}, { reports: [] }, { reports: ANSWER.reports.slice(0, 4) }, bad]) expect(() => parseSiteStats(answer, RANGE)).toThrow(SiteStatsError);
  });

  it('says what kind of failure it was, and nothing of the answer', async () => {
    const disabled = { error: { code: 403, status: 'PERMISSION_DENIED', message: 'secret words', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED' }] } };
    const cases: [SiteStatsFailure, (url: string) => Response | Promise<Response>][] = [
      ['token', (url) => (url === GOOGLE_TOKEN_URL ? Response.json({ error: 'invalid_grant' }, { status: 400 }) : Response.json(ANSWER))],
      ['api_disabled', (url) => (url === GOOGLE_TOKEN_URL ? token() : Response.json(disabled, { status: 403 }))],
      ['forbidden', (url) => (url === GOOGLE_TOKEN_URL ? token() : Response.json({ error: { status: 'PERMISSION_DENIED', message: 'secret words' } }, { status: 403 }))],
      ['rate_limited', (url) => (url === GOOGLE_TOKEN_URL ? token() : new Response('secret words', { status: 429 }))],
      ['server', (url) => (url === GOOGLE_TOKEN_URL ? token() : new Response('secret words', { status: 503 }))],
      ['invalid', (url) => (url === GOOGLE_TOKEN_URL ? token() : new Response('<html>secret words'))],
      ['network', () => Promise.reject(new TypeError('fetch failed: secret words'))],
      ['timeout', () => Promise.reject(new DOMException('secret words', 'TimeoutError'))],
    ];
    for (const [failure, reply] of cases) {
      const err = await google(reply).source.read(RANGE).then(() => null, (e: unknown) => e);
      expect(err, failure).toBeInstanceOf(SiteStatsError);
      expect((err as SiteStatsError).failure).toBe(failure);
      expect(String(err)).not.toContain('secret');
      expect(SITE_STATS_PROBLEMS[failure]).toMatch(/。$/);
    }
  });

  it('mints the token again after Google refused it', async () => {
    let refused = false;
    const { source, calls } = google((url) => {
      if (url === GOOGLE_TOKEN_URL) return token();
      if (refused) return Response.json(ANSWER);
      refused = true;
      return new Response('', { status: 401 });
    });
    await expect(source.read(RANGE)).rejects.toMatchObject({ failure: 'token' });
    await source.read(RANGE);
    expect(calls.filter((c) => c.url === GOOGLE_TOKEN_URL)).toHaveLength(2);
  });
});

describe('the readings kept in memory', () => {
  let now = NOW;
  let fail: SiteStatsFailure | null = null;
  const read = vi.fn(async (range: SiteStatsRange): Promise<SiteStatsFigures> => {
    if (fail) throw new SiteStatsError(fail);
    return parseSiteStats(ANSWER, range);
  });
  const service = () => new SiteStatsService({ site: 'www.festival.example', source: { read }, now: () => now });
  let said: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    now = NOW;
    fail = null;
    read.mockClear();
    said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => said.mockRestore());

  it('asks Google once for people who open it together, and again after half an hour or midnight', async () => {
    const s = service();
    const [a, b] = await Promise.all([s.view(7), s.view(7)]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ site: 'www.festival.example', days: 7, range: RANGE, fetchedAt: '2026-12-25T00:00:00.000Z', problem: null });
    now += 29 * 60_000;
    await s.view(7);
    expect(read).toHaveBeenCalledTimes(1);
    await s.view(28);
    expect(read).toHaveBeenCalledTimes(2);
    now += 60_000;
    await s.view(7);
    expect(read).toHaveBeenCalledTimes(3);
    now = Date.parse('2026-12-25T14:50:00Z');
    await s.view(7);
    now += 15 * 60_000;
    expect((await s.view(7)).range.today).toBe('2026-12-26');
    expect(read).toHaveBeenCalledTimes(5);
  });

  it('keeps the figures it had when Google fails, says why, and waits a minute before the next try', async () => {
    const s = service();
    await s.view(7);
    now += 31 * 60_000;
    fail = 'server';
    expect(await s.view(7)).toMatchObject({ fetchedAt: '2026-12-25T00:00:00.000Z', totals: { views: 120 }, problem: SITE_STATS_PROBLEMS.server });
    await s.view(7);
    expect(read).toHaveBeenCalledTimes(2);
    fail = null;
    now += 61_000;
    expect((await s.view(7)).problem).toBeNull();
    expect(said).toHaveBeenCalledTimes(1);
  });

  it('answers 503 with the reason when it has never read any', async () => {
    fail = 'forbidden';
    const err = await service().view(28).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 503, body: { error: 'google_unavailable', message: SITE_STATS_PROBLEMS.forbidden } });
  });
});

describe('the screen’s words and links', () => {
  it('names the channels and the devices, and keeps a name it does not know', () => {
    expect(siteSourceLabel('Organic Search')).toBe('検索（Google など）');
    expect(siteSourceLabel('(not set)')).toBe('記録なし');
    expect(siteSourceLabel('Cross-network')).toBe('Cross-network');
    expect(siteDeviceLabel('mobile')).toBe('スマートフォン');
  });

  it('links to the site alone, whatever path was sent to Google', () => {
    const site = 'www.festival.example';
    expect(sitePageUrl(site, '/2026/timetable.html')).toBe('https://www.festival.example/2026/timetable.html');
    expect(sitePageUrl(site, '//evil.example/x')).toBe('https://www.festival.example//evil.example/x');
    for (const p of [null, '', 'javascript:alert(1)', '@evil.example/', '.evil.example/', ':81/']) expect(sitePageUrl(site, p), String(p)).toBeNull();
  });
});

describe('the demo’s figures', () => {
  it('are the same each time, and the parts add up to the whole', async () => {
    const source = new DemoSiteStats();
    const f = await source.read(RANGE);
    expect(await source.read(RANGE)).toEqual(f);
    const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
    expect(sum(f.daily.map((d) => d.views))).toBe(f.totals.views);
    expect(sum(f.pages.map((p) => p.views))).toBe(f.totals.views);
    expect(sum(f.sources.map((s) => s.visits))).toBe(f.totals.visits);
    expect(sum(f.devices.map((s) => s.visits))).toBe(f.totals.visits);
  });
});
