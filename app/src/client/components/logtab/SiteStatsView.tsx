import { useCallback, useState } from 'react';
import { dateLabel } from '../../../shared/calendar';
import {
  SITE_STATS_DAYS,
  SITE_STATS_DEFAULT_DAYS,
  SITE_STATS_TIME_ZONE,
  siteDeviceLabel,
  sitePageUrl,
  siteSourceLabel,
  type SiteStatsCounts,
  type SiteStatsDays,
  type SiteStatsResponse,
  type SiteStatsShare,
} from '../../../shared/site-stats';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { DayChart, n, Ranking, readAt } from './StatsParts';

// 事務 › Webサイトの閲覧数 (2026-12-25; ../../../../docs/site-stats.md): the public website's figures from Google Analytics:
// three numbers, the views of each day (a line, with its table), the pages, where the visits came from and the devices.
// One measure is drawn, so one colour (the data-visualisation palette's first slot, checked on every theme's ground).

const MEASURES: { key: keyof SiteStatsCounts; label: string; unit: string; note: string }[] = [
  { key: 'views', label: '閲覧数', unit: '回', note: 'ページが表示された回数' },
  { key: 'visitors', label: '訪問者数', unit: '人', note: '同じ端末とブラウザは、期間の中で 1 人と数えます' },
  { key: 'visits', label: '訪問回数', unit: '回', note: 'サイトに来てから離れるまでを 1 回と数えます' },
];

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
                <DayChart
                  form="line"
                  days={data.daily.map((d) => ({ date: d.date, value: d.views }))}
                  label="日ごとの閲覧数のグラフ。左右の矢印キーで日を選べます。数字は下の表にもあります。"
                  tipWidth={160}
                  tip={(i) => (
                    <>
                      <span>
                        閲覧数 <strong>{n(data.daily[i]!.views)}</strong> 回
                      </span>
                      <span>
                        訪問者数 <strong>{n(data.daily[i]!.visitors)}</strong> 人
                      </span>
                    </>
                  )}
                  testId="site-stats"
                />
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
