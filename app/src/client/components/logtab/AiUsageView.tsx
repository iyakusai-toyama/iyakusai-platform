import { useCallback, useState } from 'react';
import {
  AI_USAGE_DAYS,
  AI_USAGE_DEFAULT_DAYS,
  aiSourceLabel,
  aiUseLabel,
  aiUseNote,
  type AiUsageAmount,
  type AiUsageDays,
  type AiUsageFigures,
  type AiUsageResponse,
  type AiUsageShare,
} from '../../../shared/ai-usage';
import { dateLabel } from '../../../shared/calendar';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { axisYen } from '../books/ledger/chartScale';
import { LoadStatus } from '../LoadStatus';
import { DayChart, n, Ranking, readAt } from './StatsParts';

// 事務 › AI の使用量 (2027-01-01; ../../../../docs/ai-usage.md): what the committee's AI was used for lately, and how much. The uses
// by cost come first; then each day, and the models. One measure is drawn, so one colour.

const compact = new Intl.NumberFormat('ja-JP', { notation: 'compact', maximumFractionDigits: 1, useGrouping: 'always' });

function Figures({ usage, days }: { usage: AiUsageFigures; days: AiUsageDays }) {
  const yen = (usd: number) => {
    const value = usd * usage.usdJpy;
    return value > 0 && value < 1 ? '1 円未満' : `約 ${n(Math.round(value))} 円`;
  };
  const tokens = (a: AiUsageAmount) => compact.format(a.tokensIn + a.tokensOut);
  const rows = (shares: AiUsageShare[], name: (key: string) => string, note?: (key: string) => string | null) =>
    shares.map((s) => ({
      key: s.key,
      name: name(s.key),
      sub: note?.(s.key),
      value: s.usd,
      figure: `${yen(s.usd)}${usage.totals.usd > 0 ? `（${Math.round((s.usd / usage.totals.usd) * 100)}%）` : ''}・${n(s.calls)} 回`,
    }));

  return (
    <>
      <dl className="site-stats-totals ai-usage-totals">
        <div data-testid="ai-usage-total-cost">
          <dt>API に換算した額</dt>
          <dd>
            <span className="site-stats-number">{yen(usage.totals.usd)}</span>
            <span className="site-stats-compare">うち今日：{yen(usage.today.usd)}</span>
          </dd>
        </div>
        <div data-testid="ai-usage-total-calls">
          <dt>AI を使った回数</dt>
          <dd>
            <span className="site-stats-number">
              {n(usage.totals.calls)}
              <small> 回</small>
            </span>
            <span className="site-stats-compare">うち今日：{n(usage.today.calls)} 回</span>
          </dd>
        </div>
        <div data-testid="ai-usage-total-tokens">
          <dt>トークン</dt>
          <dd>
            <span className="site-stats-number">{tokens(usage.totals)}</span>
            <span className="site-stats-compare">うち今日：{tokens(usage.today)}</span>
          </dd>
        </div>
      </dl>
      <p className="hint">
        AI は定額の契約で使っているので、この額が請求されるわけではありません。使った量の目安です（1 ドル {n(usage.usdJpy)} 円で計算）。トークンは、AI が読んだ量（{compact.format(usage.totals.tokensIn)}）と書いた量（
        {compact.format(usage.totals.tokensOut)}）の合計です。
      </p>
      {usage.totals.calls === 0 ? (
        <p className="empty" data-testid="ai-usage-none">
          この期間の記録はありません。
        </p>
      ) : (
        <>
          <section aria-labelledby="ai-usage-uses">
            <h2 id="ai-usage-uses">何に使ったか</h2>
            <Ranking testId="ai-usage-use-list" rows={rows(usage.uses, aiUseLabel, aiUseNote)} />
          </section>
          <section aria-labelledby="ai-usage-daily">
            <h2 id="ai-usage-daily">日ごとの額（API に換算）</h2>
            <DayChart
              form="bars"
              days={usage.daily.map((d) => ({ date: d.date, value: d.usd * usage.usdJpy }))}
              label="日ごとの額のグラフ。左右の矢印キーで日を選べます。数字は下の表にもあります。"
              tick={axisYen}
              tipWidth={230}
              tip={(i) => (
                <>
                  <strong>
                    {yen(usage.daily[i]!.usd)}・{n(usage.daily[i]!.calls)} 回
                  </strong>
                  {usage.daily[i]!.uses.map((u) => (
                    <span key={u.key}>
                      {aiUseLabel(u.key)} {yen(u.usd)}
                    </span>
                  ))}
                </>
              )}
              testId="ai-usage"
            />
            <details className="site-stats-table">
              <summary>表で見る</summary>
              <table>
                <thead>
                  <tr>
                    <th scope="col">日付</th>
                    <th scope="col">額</th>
                    <th scope="col">回数</th>
                    <th scope="col">トークン</th>
                  </tr>
                </thead>
                <tbody>
                  {[...usage.daily].reverse().map((d) => (
                    <tr key={d.date}>
                      <th scope="row">{dateLabel(d.date)}</th>
                      <td>{yen(d.usd)}</td>
                      <td>{n(d.calls)}</td>
                      <td>{tokens(d)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          </section>
          <section aria-labelledby="ai-usage-models">
            <h2 id="ai-usage-models">使ったモデル</h2>
            <Ranking testId="ai-usage-model-list" rows={rows(usage.models, (key) => key)} />
          </section>
        </>
      )}
      {usage.partial.length > 0 && (
        <p className="hint" data-testid="ai-usage-partial">
          この {days} 日間の途中から数え始めたもの：
          {usage.partial.map((p) => `${aiSourceLabel(p.key)}（${p.from ? `${dateLabel(p.from)}から` : 'まだ記録がありません'}）`).join('、')}。それより前に使った分は入っていません。
        </p>
      )}
    </>
  );
}

/** What is left of the plan's week (2027-01-01). It is the same whatever the period, so it stands above the periods. */
function Week({ week }: { week: NonNullable<AiUsageFigures['week']> }) {
  return (
    <section aria-labelledby="ai-usage-week-title" data-testid="ai-usage-week">
      <h2 id="ai-usage-week-title">今週の残り</h2>
      {week.left === null ? (
        <p>{readAt(week.resetsAt)} に 100% に戻りました。今の残りは、次に AI を使うと出ます。</p>
      ) : (
        <>
          <p className="ai-usage-week">
            <span className="site-stats-number">{week.left}%</span>
            <span className="site-stats-compare">{readAt(week.resetsAt)} に 100% に戻ります</span>
          </p>
          <span className="site-stats-bar ai-usage-week-bar" aria-hidden="true">
            <span style={{ width: `${week.left}%` }} />
          </span>
          <p className="hint">Bot の AI の契約には 1 週間ごとの上限があり、その残りです。最後に AI を使った {readAt(week.at)} の時点の値で、同じアカウントをほかで使った分も引かれています。</p>
        </>
      )}
    </section>
  );
}

export function AiUsageView({ refresh }: { refresh: number }) {
  const [days, setDays] = useState<AiUsageDays>(AI_USAGE_DEFAULT_DAYS);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<AiUsageResponse>('GET', `/api/assistant/usage?days=${days}`, undefined, signal);
    },
    [refresh, days],
  );
  const loader = useLoader(load);
  const data = loader.data;

  return (
    <div className="site-stats" data-testid="ai-usage">
      <p className="hint">委員会の Bot や自動の処理が、生成 AI を何にどれだけ使ったかです。誰が使ったかは出しません。委員が自分で契約している AI の分は入りません。</p>
      {data?.usage?.week && <Week week={data.usage.week} />}
      <div className="logs-kinds site-stats-days" role="group" aria-label="期間">
        {AI_USAGE_DAYS.map((d) => (
          <button type="button" key={d} className={days === d ? undefined : 'secondary'} aria-pressed={days === d} onClick={() => setDays(d)} data-testid={`ai-usage-days-${d}`}>
            {d} 日間
          </button>
        ))}
      </div>
      <LoadStatus loader={loader} what="AI の使用量" />
      {data && !data.usage && (
        <p className="empty" data-testid="ai-usage-waiting">
          Bot から使用量の記録がまだ届いていません。Bot が動き出すと、5 分ほどで表示されます。
        </p>
      )}
      {data?.usage && (
        <>
          <p className="status" role="status" data-testid="ai-usage-range">
            {dateLabel(data.range.from)}〜{dateLabel(data.range.to)}の {data.days} 日間（{readAt(data.usage.updatedAt)} の時点）
          </p>
          {data.usage.stale && (
            <p className="status warning" role="alert" data-testid="ai-usage-stale">
              Bot から新しい記録が届いていないため、{readAt(data.usage.updatedAt)} までの分を表示しています。
            </p>
          )}
          <Figures usage={data.usage} days={data.days} />
        </>
      )}
    </div>
  );
}
