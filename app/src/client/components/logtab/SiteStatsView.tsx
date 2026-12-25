import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { dateLabel } from '../../../shared/calendar';
import {
  SITE_STATS_DAYS,
  SITE_STATS_DEFAULT_DAYS,
  SITE_STATS_TIME_ZONE,
  siteDeviceLabel,
  sitePageUrl,
  siteSourceLabel,
  type SiteStatsCounts,
  type SiteStatsDay,
  type SiteStatsDays,
  type SiteStatsResponse,
  type SiteStatsShare,
} from '../../../shared/site-stats';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { niceTicks } from '../books/ledger/chartScale';
import { LoadStatus } from '../LoadStatus';

// ログ › Webサイトの閲覧数 (2026-12-25; ../../../../docs/site-stats.md): the public website's figures from Google Analytics:
// three numbers, the views of each day (a line, with its table), the pages, where the visits came from and the devices.
// One measure is drawn, so one colour (the data-visualisation palette's first slot, checked on every theme's ground).

const n = (value: number) => value.toLocaleString('ja-JP');

/** 12/25 14:05, in Japan. */
function readAt(iso: string): string {
  const jst = new Date(Date.parse(iso) + 9 * 3_600_000);
  return `${jst.getUTCMonth() + 1}/${jst.getUTCDate()} ${String(jst.getUTCHours()).padStart(2, '0')}:${String(jst.getUTCMinutes()).padStart(2, '0')}`;
}

const shortDate = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

const MEASURES: { key: keyof SiteStatsCounts; label: string; unit: string; note: string }[] = [
  { key: 'views', label: '閲覧数', unit: '回', note: 'ページが表示された回数' },
  { key: 'visitors', label: '訪問者数', unit: '人', note: '同じ端末とブラウザは、期間の中で 1 人と数えます' },
  { key: 'visits', label: '訪問回数', unit: '回', note: 'サイトに来てから離れるまでを 1 回と数えます' },
];

const TIP_WIDTH = 160;

/** The views of each day: one line, a crosshair with the day's figures under the pointer or by the arrow keys. */
function DailyChart({ daily }: { daily: SiteStatsDay[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [at, setAt] = useState<number | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(Math.max(260, Math.floor(el.clientWidth)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const last = daily.length - 1;
  const ticks = niceTicks(0, Math.max(4, ...daily.map((d) => d.views)));
  const top = ticks[ticks.length - 1]!;
  const m = { left: 48, right: 14, top: 12, bottom: 26 };
  const height = 220;
  const plotW = width - m.left - m.right;
  const plotH = height - m.top - m.bottom;
  const x = (i: number) => m.left + (last === 0 ? plotW / 2 : (i / last) * plotW);
  const y = (v: number) => m.top + (1 - v / top) * plotH;
  const line = daily.map((d, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(d.views).toFixed(1)}`).join('');
  // Dates under the axis, at least 56px apart, counted back from the last day so that it always has its date.
  const every = Math.max(1, Math.ceil(56 / (plotW / Math.max(1, last))));
  const shown = at === null ? null : daily[at];
  // The figures stand beside the day, on the side with room, so that they do not cover it.
  const beside = at === null ? 0 : x(at) + 12 + TIP_WIDTH <= width ? x(at) + 12 : Math.max(0, x(at) - 12 - TIP_WIDTH);

  const point = (event: PointerEvent<HTMLDivElement>) => {
    const left = event.currentTarget.getBoundingClientRect().left;
    setAt(Math.max(0, Math.min(last, Math.round(((event.clientX - left - m.left) / plotW) * last))));
  };
  const key = (event: KeyboardEvent) => {
    const from = at ?? last;
    const to = { ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: last }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    setAt(Math.max(0, Math.min(last, to)));
  };

  return (
    <div
      ref={ref}
      className="site-stats-plot"
      tabIndex={0}
      role="group"
      aria-label="日ごとの閲覧数のグラフ。左右の矢印キーで日を選べます。数字は下の表にもあります。"
      onPointerMove={point}
      onPointerDown={point}
      onPointerLeave={() => setAt(null)}
      onFocus={() => setAt((i) => i ?? last)}
      onBlur={() => setAt(null)}
      onKeyDown={key}
      data-testid="site-stats-chart"
    >
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={m.left} x2={width - m.right} y1={y(t)} y2={y(t)} className={t === 0 ? 'site-stats-axis' : 'site-stats-grid'} />
            <text x={m.left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="site-stats-tick">
              {n(t)}
            </text>
          </g>
        ))}
        {daily.map((d, i) =>
          (last - i) % every === 0 ? (
            <text key={d.date} x={x(i)} y={height - 8} textAnchor={i === last && last > 0 ? 'end' : i === 0 && last > 0 ? 'start' : 'middle'} className="site-stats-tick">
              {shortDate(d.date)}
            </text>
          ) : null,
        )}
        {at !== null && <line x1={x(at)} x2={x(at)} y1={m.top} y2={m.top + plotH} className="site-stats-axis" />}
        <path d={line} className="site-stats-line" />
        {shown && <circle cx={x(at!)} cy={y(shown.views)} r={5} className="site-stats-dot" />}
      </svg>
      {shown && (
        <div className="site-stats-tip" role="status" style={{ left: beside, width: TIP_WIDTH }} data-testid="site-stats-tip">
          <span className="site-stats-tip-day">{dateLabel(shown.date)}</span>
          <span>
            閲覧数 <strong>{n(shown.views)}</strong> 回
          </span>
          <span>
            訪問者数 <strong>{n(shown.visitors)}</strong> 人
          </span>
        </div>
      )}
    </div>
  );
}

/** Rows by size: a name, a bar and a figure. The bars start from 0 and share one scale in a list. */
function Ranking({ rows, testId }: { rows: { key: string; name: string; sub?: string | null; href?: string | null; value: number; figure: string }[]; testId: string }) {
  const top = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ol className="site-stats-ranks" data-testid={testId}>
      {rows.map((r) => (
        <li key={r.key}>
          <span className="site-stats-name">
            {r.href ? (
              <a href={r.href} target="_blank" rel="noopener noreferrer">
                {r.name}
              </a>
            ) : (
              r.name
            )}
            {r.sub && <span className="site-stats-path">{r.sub}</span>}
          </span>
          <span className="site-stats-figure">{r.figure}</span>
          <span className="site-stats-bar" aria-hidden="true">
            <span style={{ width: `${(r.value / top) * 100}%` }} />
          </span>
        </li>
      ))}
    </ol>
  );
}

function shareRows(shares: SiteStatsShare[], label: (key: string) => string) {
  const total = shares.reduce((sum, s) => sum + s.visits, 0);
  return shares.map((s) => ({ key: s.key, name: label(s.key), value: s.visits, figure: `${n(s.visits)} 回（${Math.round((s.visits / total) * 100)}%）` }));
}

export function SiteStatsView({ refresh }: { refresh: number }) {
  const [days, setDays] = useState<SiteStatsDays>(SITE_STATS_DEFAULT_DAYS);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<SiteStatsResponse>('GET', `/api/site-stats?days=${days}`, undefined, signal);
    },
    [refresh, days],
  );
  const stats = useLoader(load);
  const data = stats.data;
  const none = data !== null && data.totals.views === 0 && data.totals.visits === 0;

  return (
    <div className="site-stats" data-testid="site-stats">
      <p className="hint">
        公開している Webサイト{data ? `（${data.site}）` : ''}がどれだけ見られたかを、Google アナリティクスから読み込んで表示します。個人は分かりません。計測を受け付けないブラウザの分は入りません。
      </p>
      <div className="logs-kinds site-stats-days" role="group" aria-label="期間">
        {SITE_STATS_DAYS.map((d) => (
          <button type="button" key={d} className={days === d ? undefined : 'secondary'} aria-pressed={days === d} onClick={() => setDays(d)} data-testid={`site-stats-days-${d}`}>
            {d} 日間
          </button>
        ))}
      </div>
      <LoadStatus loader={stats} what="Webサイトの閲覧数" />
      {data && (
        <>
          <p className="status" role="status" data-testid="site-stats-range">
            {dateLabel(data.range.from)}〜{dateLabel(data.range.to)}の {data.days} 日間（{readAt(data.fetchedAt)} に読み込み）
          </p>
          {data.problem && !stats.error && (
            <p className="status warning" role="alert" data-testid="site-stats-problem">
              最新の数字を読み込めなかったため、{readAt(data.fetchedAt)} の数字を表示しています。{data.problem}
            </p>
          )}
          {data.timeZone !== null && data.timeZone !== SITE_STATS_TIME_ZONE && (
            <p className="status warning" role="status" data-testid="site-stats-zone">
              Google アナリティクスのタイムゾーンが日本ではないため（{data.timeZone}）、日付の区切りが日本時間とずれています。
            </p>
          )}
          <dl className="site-stats-totals">
            {MEASURES.map((k) => (
              <div key={k.key} data-testid={`site-stats-total-${k.key}`}>
                <dt>{k.label}</dt>
                <dd>
                  <span className="site-stats-number">
                    {n(data.totals[k.key])}
                    <small> {k.unit}</small>
                  </span>
                  <span className="site-stats-compare">
                    前の {data.days} 日間：{n(data.previous[k.key])} {k.unit}
                  </span>
                  <span className="site-stats-compare">
                    今日（途中）：{n(data.today[k.key])} {k.unit}
                  </span>
                  <span className="hint">{k.note}</span>
                </dd>
              </div>
            ))}
          </dl>
          {none ? (
            <p className="empty" data-testid="site-stats-none">
              この期間の記録はありません。Webサイトに計測のタグが入っていないときも、ここは 0 になります。
            </p>
          ) : (
            <>
              <section aria-labelledby="site-stats-daily">
                <h2 id="site-stats-daily">日ごとの閲覧数</h2>
                <DailyChart daily={data.daily} />
                <details className="site-stats-table">
                  <summary>表で見る</summary>
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">日付</th>
                        <th scope="col">閲覧数</th>
                        <th scope="col">訪問者数</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...data.daily].reverse().map((d) => (
                        <tr key={d.date}>
                          <th scope="row">{dateLabel(d.date)}</th>
                          <td>{n(d.views)}</td>
                          <td>{n(d.visitors)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </details>
              </section>
              <section aria-labelledby="site-stats-pages">
                <h2 id="site-stats-pages">よく見られたページ</h2>
                <Ranking
                  testId="site-stats-page-list"
                  rows={data.pages.map((p) => ({
                    key: p.path ?? '',
                    name: p.path === null ? 'ページを特定できないもの' : p.title || p.path,
                    sub: p.title ? p.path : null,
                    href: sitePageUrl(data.site, p.path),
                    value: p.views,
                    figure: `${n(p.views)} 回`,
                  }))}
                />
                {data.pageCount > data.pages.length && <p className="hint">見られた {n(data.pageCount)} ページのうち、多い順に {data.pages.length} 件を表示しています。</p>}
              </section>
              <div className="site-stats-pair">
                <section aria-labelledby="site-stats-sources">
                  <h2 id="site-stats-sources">どこから来たか</h2>
                  <Ranking testId="site-stats-source-list" rows={shareRows(data.sources, siteSourceLabel)} />
                </section>
                <section aria-labelledby="site-stats-devices">
                  <h2 id="site-stats-devices">使われた端末</h2>
                  <Ranking testId="site-stats-device-list" rows={shareRows(data.devices, siteDeviceLabel)} />
                </section>
              </div>
            </>
          )}
          <p className="hint">
            直近 2 日ほどの数字は、Google の集計が終わるまで変わることがあります。{data.withheld && '人数が少ないため、Google が一部の数字を出していません。'}
          </p>
        </>
      )}
    </div>
  );
}
