import { useEffect, useId, useRef, useState } from 'react';
import { yen } from '../../../../shared/books';
import type { FinancialStatementRow, LedgerFinancialReport } from '../../../../shared/books-financial-report';
import { axisYen, niceTicks } from './chartScale';
import { money } from './ReportParts';
import './financial-charts.css';

// The charts of 財務レポート (2026-12-12): the months' income and spending (columns), the money and 正味財産 at each
// month's end (lines), each budget against what arose (meters) and where the spending went (ranked bars). They draw
// the server's figures (the tables of the report are their table view). Worked out here from those figures only: the
// scale, a meter's per cent (actual ÷ budget), and in the ranking the その他 (the 科目 past the seventh, added up)
// and each share (of the 科目 with spending above 0, added up).
// On screen the colours follow the theme (financial-charts.css), the two SVG charts fit the pane's width and show a
// tooltip on hover or keyboard focus; on paper they are drawn at a fixed width in the light colours, the spending
// columns with a 45° texture so that they stay apart from the income ones in black and white. The colours are the
// data-visualisation palette's slots, checked on every theme's surface and page ground (blue・orange; aqua・violet);
// the meters are in the theme's muted ink, since both 支出 and 収入 have them.

interface Palette {
  income: string;
  expense: string;
  /** The texture's lines on the spending columns (paper only): a darker step of the spending colour. */
  expenseInk: string;
  money: string;
  net: string;
  ink: string;
  muted: string;
  grid: string;
  axis: string;
  meter: string;
  track: string;
  over: string;
  surface: string;
  hover: string;
}

const SCREEN: Palette = {
  income: 'var(--fin-income)',
  expense: 'var(--fin-expense)',
  expenseInk: 'var(--fin-expense)',
  money: 'var(--fin-money)',
  net: 'var(--fin-net)',
  ink: 'var(--ink)',
  muted: 'var(--muted)',
  grid: 'var(--line-soft)',
  axis: 'var(--line)',
  meter: 'var(--fin-meter)',
  track: 'var(--fin-track)',
  over: 'var(--fin-over)',
  /** The ring around the end dots: the ground the charts sit on. */
  surface: 'var(--paper)',
  hover: 'var(--hover-strong)',
};

const PAPER: Palette = {
  income: '#2a78d6',
  expense: '#eb6834',
  expenseInk: '#a8431b',
  money: '#1baf7a',
  net: '#6250d6',
  ink: '#000',
  muted: '#555',
  grid: '#e1e0d9',
  axis: '#999',
  meter: '#52677b',
  track: '#e6edf3',
  over: '#d03b3b',
  surface: '#fff',
  hover: 'transparent',
};

/** The paper's width of a chart (A4 upright, inside the margins). */
const PAPER_WIDTH = 680;

/** A column with a 4px rounded end at its value and a square end at the baseline. */
function barPath(x: number, w: number, base: number, end: number): string {
  const h = Math.abs(base - end);
  if (h < 0.5) return '';
  const r = Math.min(4, w / 2, h);
  if (end < base) return `M${x},${base}V${end + r}Q${x},${end} ${x + r},${end}H${x + w - r}Q${x + w},${end} ${x + w},${end + r}V${base}Z`;
  return `M${x},${base}V${end - r}Q${x},${end} ${x + r},${end}H${x + w - r}Q${x + w},${end} ${x + w},${end - r}V${base}Z`;
}

/**
 * The width of the chart's figure (at least 280px), followed as the pane changes; a fixed one on paper. The figure is
 * always there (also while the chart says there is nothing to draw), so the width is right when the figures come.
 */
function useWidth(fixed: number | null) {
  const ref = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(fixed ?? 640);
  useEffect(() => {
    if (fixed !== null) return;
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(Math.max(280, Math.floor(el.clientWidth)));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fixed]);
  return [ref, fixed ?? width] as const;
}

interface Tip {
  /** The month or the day the tooltip is of (the mark shown as hovered). */
  key: string;
  x: number;
  title: string;
  rows: { color: string; label: string; value: string }[];
}

/** The tooltip: values first, each row keyed by a short stroke of its series' colour. */
function TipBox({ tip, width }: { tip: Tip; width: number }) {
  const left = Math.max(0, Math.min(width - 200, tip.x - 100));
  return (
    <div className="fin-tip" style={{ left }} role="status" data-testid="ledger-rep-fin-tip">
      <div className="fin-tip-title">{tip.title}</div>
      {tip.rows.map((r) => (
        <div key={r.label} className="fin-tip-row">
          <span className="fin-key-line" style={{ background: r.color }} aria-hidden="true" />
          <strong>{r.value}</strong>
          <span className="fin-tip-label">{r.label}</span>
        </div>
      ))}
    </div>
  );
}

function Legend({ items }: { items: { color: string; label: string; shape: 'rect' | 'line' }[] }) {
  return (
    <ul className="fin-legend">
      {items.map((i) => (
        <li key={i.label}>
          <span className={i.shape === 'rect' ? 'fin-key-rect' : 'fin-key-line'} style={{ background: i.color }} aria-hidden="true" />
          {i.label}
        </li>
      ))}
    </ul>
  );
}

const svgId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, '');

/** Whether a month of the report is a whole month (the last one ends on the report's day). */
const wholeMonth = (mo: { month: string; from: string; through: string }) => {
  const y = Number(mo.month.slice(0, 4));
  const m = Number(mo.month.slice(5, 7));
  return mo.from.endsWith('-01') && Number(mo.through.slice(8, 10)) === new Date(Date.UTC(y, m, 0)).getUTCDate();
};

/** The months' income and spending side by side (one axis, 円). */
function MonthlyChart({ r, pal, print }: { r: LedgerFinancialReport; pal: Palette; print: boolean }) {
  const [ref, width] = useWidth(print ? PAPER_WIDTH : null);
  const [tip, setTip] = useState<Tip | null>(null);
  const hatch = `fin-hatch-${svgId(useId())}`;
  const n = r.months.length;
  const values = [...r.income.byMonth, ...r.expense.byMonth];
  const empty = values.every((v) => v === 0);
  const ticks = niceTicks(Math.min(...values), Math.max(...values));
  const lo = ticks[0]!;
  const hi = ticks[ticks.length - 1]!;
  const m = { left: 48, right: 8, top: 10, bottom: 26 };
  const height = 200;
  const plotW = width - m.left - m.right;
  const plotH = height - m.top - m.bottom;
  const y = (v: number) => m.top + ((hi - v) / (hi - lo)) * plotH;
  const band = plotW / Math.max(1, n);
  const bar = Math.max(3, Math.min(24, Math.floor((band * 0.72 - 2) / 2)));
  const everyOther = band < 26;
  const base = y(0);
  return (
    <figure ref={ref} className="fin-chart" data-testid={print ? undefined : 'ledger-rep-fin-chart-months'}>
      <figcaption>月別の収入と支出（発生日で数えたもの）</figcaption>
      <Legend
        items={[
          { color: pal.income, label: '収入', shape: 'rect' },
          { color: pal.expense, label: '支出', shape: 'rect' },
        ]}
      />
      {empty ? (
        <p className="fin-chart-empty">この期間の収入・支出はまだありません。</p>
      ) : (
        <div className="fin-chart-plot" onPointerLeave={() => setTip(null)}>
          <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`月別の収入と支出の棒グラフ（${r.months[0]!.label}〜${r.months[n - 1]!.label}）。数字は「月別の収支」の表にあります。`}>
            {print && (
              <defs>
                <pattern id={hatch} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                  <rect width="6" height="6" fill={pal.expense} />
                  <line x1="0" y1="0" x2="0" y2="6" stroke={pal.expenseInk} strokeWidth="2" />
                </pattern>
              </defs>
            )}
            {ticks.map((t) => (
              <g key={t}>
                <line x1={m.left} x2={width - m.right} y1={y(t)} y2={y(t)} style={{ stroke: t === 0 ? pal.axis : pal.grid }} strokeWidth={1} shapeRendering="crispEdges" />
                <text x={m.left - 6} y={y(t)} dy="0.32em" textAnchor="end" className="fin-axis" style={{ fill: pal.muted }}>
                  {axisYen(t)}
                </text>
              </g>
            ))}
            {r.months.map((mo, i) => {
              const gx = m.left + i * band;
              const x0 = gx + (band - (2 * bar + 2)) / 2;
              const inc = r.income.byMonth[i] ?? 0;
              const exp = r.expense.byMonth[i] ?? 0;
              const show = () =>
                setTip({
                  key: mo.month,
                  x: gx + band / 2,
                  title: wholeMonth(mo) ? mo.label : `${mo.label}（${mo.from}〜${mo.through}）`,
                  rows: [
                    { color: pal.income, label: '収入', value: money(inc) },
                    { color: pal.expense, label: '支出', value: money(exp) },
                    { color: 'transparent', label: '収支差額', value: money(r.surplus.byMonth[i] ?? 0) },
                  ],
                });
              return (
                <g key={mo.month}>
                  {!print && tip?.key === mo.month && <rect x={gx} y={m.top} width={band} height={plotH} style={{ fill: pal.hover }} />}
                  <path d={barPath(x0, bar, base, y(inc))} style={{ fill: pal.income }} />
                  <path d={barPath(x0 + bar + 2, bar, base, y(exp))} style={{ fill: print ? `url(#${hatch})` : pal.expense }} />
                  {(!everyOther || i % 2 === 0 || i === n - 1) && (
                    <text x={gx + band / 2} y={height - 8} textAnchor="middle" className="fin-axis" style={{ fill: pal.muted }}>
                      {mo.label}
                    </text>
                  )}
                  {!print && (
                    <rect
                      x={gx}
                      y={m.top}
                      width={band}
                      height={plotH}
                      fill="transparent"
                      tabIndex={0}
                      aria-label={`${mo.label}：収入 ${money(inc)}、支出 ${money(exp)}`}
                      onPointerEnter={show}
                      onFocus={show}
                      onBlur={() => setTip(null)}
                      className="fin-hit"
                      data-testid="ledger-rep-fin-chart-month"
                    />
                  )}
                </g>
              );
            })}
          </svg>
          {!print && tip && <TipBox tip={tip} width={width} />}
        </div>
      )}
    </figure>
  );
}

/** The money in the accounts and 正味財産 at the year's start and at each month's end (one axis, 円). */
function BalanceChart({ r, pal, print }: { r: LedgerFinancialReport; pal: Palette; print: boolean }) {
  const [ref, width] = useWidth(print ? PAPER_WIDTH : null);
  const [tip, setTip] = useState<Tip | null>(null);
  const start = { money: r.sheet.find((l) => l.key === 'money')?.startYen ?? 0, net: r.sheet.find((l) => l.key === 'net')?.startYen ?? 0 };
  const points = [{ label: '年度の初め', date: r.startDate, moneyYen: start.money, netYen: start.net }, ...r.monthEnds.map((e, i) => ({ label: `${r.months[i]?.label ?? e.month}末`, date: e.date, moneyYen: e.moneyYen, netYen: e.netYen }))];
  const last = points[points.length - 1]!;
  const values = points.flatMap((p) => [p.moneyYen, p.netYen]);
  const ticks = niceTicks(Math.min(...values), Math.max(...values));
  const lo = ticks[0]!;
  const hi = ticks[ticks.length - 1]!;
  const m = { left: 48, right: 14, top: 12, bottom: 26 };
  const height = 200;
  const plotW = width - m.left - m.right;
  const plotH = height - m.top - m.bottom;
  const step = plotW / Math.max(1, points.length - 1);
  const x = (i: number) => m.left + (points.length === 1 ? plotW / 2 : i * step);
  const y = (v: number) => m.top + ((hi - v) / (hi - lo)) * plotH;
  const line = (k: 'moneyYen' | 'netYen') => points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i)},${y(p[k])}`).join('');
  const everyOther = step < 30;
  const hovered = tip ? points.findIndex((p) => p.date === tip.key) : -1;
  return (
    <figure ref={ref} className="fin-chart" data-testid={print ? undefined : 'ledger-rep-fin-chart-balance'}>
      <figcaption>口座の残高と正味財産の推移（各月の終わり）</figcaption>
      <Legend
        items={[
          { color: pal.money, label: `口座の残高（${last.date} の終わり ${money(last.moneyYen)}）`, shape: 'line' },
          { color: pal.net, label: `正味財産（同 ${money(last.netYen)}）`, shape: 'line' },
        ]}
      />
      <div className="fin-chart-plot" onPointerLeave={() => setTip(null)}>
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`口座の残高と正味財産の折れ線グラフ（年度の初めから ${last.date} まで）。数字は「口座の残高と正味財産（各月の終わり）」の表にあります。`}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={m.left} x2={width - m.right} y1={y(t)} y2={y(t)} style={{ stroke: t === 0 ? pal.axis : pal.grid }} strokeWidth={1} shapeRendering="crispEdges" />
              <text x={m.left - 6} y={y(t)} dy="0.32em" textAnchor="end" className="fin-axis" style={{ fill: pal.muted }}>
                {axisYen(t)}
              </text>
            </g>
          ))}
          {hovered >= 0 && <line x1={x(hovered)} x2={x(hovered)} y1={m.top} y2={m.top + plotH} style={{ stroke: pal.axis }} strokeWidth={1} />}
          <path d={line('netYen')} fill="none" style={{ stroke: pal.net }} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          <path d={line('moneyYen')} fill="none" style={{ stroke: pal.money }} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {(['netYen', 'moneyYen'] as const).map((k) => (
            <circle key={k} cx={x(points.length - 1)} cy={y(last[k])} r={4} style={{ fill: k === 'moneyYen' ? pal.money : pal.net, stroke: pal.surface }} strokeWidth={2} />
          ))}
          {points.map((p, i) => (
            <g key={p.date}>
              {(!everyOther || i % 2 === 0 || i === points.length - 1) && (
                <text x={x(i)} y={height - 8} textAnchor={i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle'} className="fin-axis" style={{ fill: pal.muted }}>
                  {i === 0 ? '期首' : (r.months[i - 1]?.label ?? '')}
                </text>
              )}
              {!print && (
                <rect
                  x={x(i) - step / 2}
                  y={m.top}
                  width={Math.max(24, step)}
                  height={plotH}
                  fill="transparent"
                  tabIndex={0}
                  aria-label={`${p.label}（${p.date} の終わり）：口座の残高 ${money(p.moneyYen)}、正味財産 ${money(p.netYen)}`}
                  onPointerEnter={() => showPoint(i)}
                  onFocus={() => showPoint(i)}
                  onBlur={() => setTip(null)}
                  className="fin-hit"
                  data-testid="ledger-rep-fin-chart-point"
                />
              )}
            </g>
          ))}
        </svg>
        {!print && tip && <TipBox tip={tip} width={width} />}
      </div>
    </figure>
  );

  function showPoint(i: number) {
    const p = points[i]!;
    setTip({
      key: p.date,
      x: x(i),
      title: `${p.label}（${p.date} の終わり）`,
      rows: [
        { color: pal.money, label: '口座の残高', value: money(p.moneyYen) },
        { color: pal.net, label: '正味財産', value: money(p.netYen) },
      ],
    });
  }
}

/** Each 科目 with a budget: what arose against it (100% = the budget). Spending over its budget says so in words. */
function BudgetMeters({ r, pal, print }: { r: LedgerFinancialReport; pal: Palette; print: boolean }) {
  const rows = r.statement.filter((s) => s.budgetYen !== null && s.budgetYen > 0);
  const part = (kind: 'income' | 'expense') => rows.filter((s) => s.kind === kind);
  return (
    <figure className="fin-chart" data-testid={print ? undefined : 'ledger-rep-fin-chart-budget'}>
      <figcaption>予算に対する実績（予算を 100% として）</figcaption>
      {rows.length === 0 ? (
        <p className="fin-chart-empty">予算が入力された科目がないため、出せません（予算は「残高と予算」で入力します）。</p>
      ) : (
        (['expense', 'income'] as const).map((kind) =>
          part(kind).length === 0 ? null : (
            <div key={kind} className="fin-meter-part">
              <div className="fin-meter-head">{kind === 'expense' ? '支出（予算の消化）' : '収入（予算に対する入金）'}</div>
              <ul className="fin-meters">
                {part(kind).map((s) => (
                  <Meter key={s.name} s={s} pal={pal} print={print} />
                ))}
              </ul>
            </div>
          ),
        )
      )}
    </figure>
  );
}

function Meter({ s, pal, print }: { s: FinancialStatementRow; pal: Palette; print: boolean }) {
  const budget = s.budgetYen!;
  const share = s.actualYen / budget;
  const over = s.kind === 'expense' && s.actualYen > budget;
  const pct = Math.round(share * 100);
  return (
    <li className="fin-meter" data-testid={print ? undefined : 'ledger-rep-fin-meter'}>
      <span className="fin-meter-name">{s.name}</span>
      <span className="fin-meter-bar" style={{ background: pal.track }} role="img" aria-label={`${s.name}：予算 ${yen(budget)} に対して ${money(s.actualYen)}（${pct}%）`}>
        <span className="fin-meter-fill" style={{ width: `${Math.max(0, Math.min(1, share)) * 100}%`, background: over ? pal.over : pal.meter }} />
      </span>
      <span className="fin-meter-figure">
        {`${money(s.actualYen)} / ${yen(budget)}（${pct}%）`}
        {over && <span className="fin-meter-over">{`⚠ 予算超過 ＋${yen(s.actualYen - budget)}`}</span>}
        {!over && s.kind === 'income' && s.actualYen > budget && <span className="fin-meter-note">予算を上回った</span>}
      </span>
    </li>
  );
}

/** Where the spending went: the 科目 by amount, the largest first (seven, then the rest as その他), one colour. */
function ExpenseRanking({ r, pal, print }: { r: LedgerFinancialReport; pal: Palette; print: boolean }) {
  const spent = r.statement.filter((s) => s.kind === 'expense' && s.actualYen > 0).sort((a, b) => b.actualYen - a.actualYen);
  const shown = spent.slice(0, 7).map((s) => ({ name: s.name, yen: s.actualYen }));
  const rest = spent.slice(7);
  if (rest.length > 0) shown.push({ name: `その他（${rest.length} 科目）`, yen: rest.reduce((n, s) => n + s.actualYen, 0) });
  const total = spent.reduce((n, s) => n + s.actualYen, 0);
  const top = shown[0]?.yen ?? 0;
  return (
    <figure className="fin-chart" data-testid={print ? undefined : 'ledger-rep-fin-chart-expense'}>
      <figcaption>支出の内訳（科目ごと・多い順）</figcaption>
      {shown.length === 0 ? (
        <p className="fin-chart-empty">この期間の支出はまだありません。</p>
      ) : (
        <ul className="fin-ranks">
          {shown.map((s) => (
            <li key={s.name} className="fin-rank" data-testid={print ? undefined : 'ledger-rep-fin-rank'}>
              <span className="fin-rank-name">{s.name}</span>
              <span className="fin-rank-bar">
                <span className="fin-rank-fill" style={{ width: `${(s.yen / top) * 100}%`, background: pal.expense }} />
              </span>
              <span className="fin-rank-figure">{`${money(s.yen)}（${Math.round((s.yen / total) * 1000) / 10}%）`}</span>
            </li>
          ))}
        </ul>
      )}
      {shown.length > 0 && total !== r.expense.actualYen && (
        <p className="fin-chart-empty">{`割合は、支出のある科目の合計 ${money(total)} に対するものです（支出の合計 ${money(r.expense.actualYen)} とは、マイナスの科目の分だけ違います）。`}</p>
      )}
    </figure>
  );
}

/** The money and 正味財産 at each month's end, as a table: the line chart's table view. */
function MonthEndTable({ r, print }: { r: LedgerFinancialReport; print: boolean }) {
  const table = (
    <table className={print ? 'fin-print-small' : 'books-table ledger-rep-stack ledger-rep-cols'} data-testid={print ? undefined : 'ledger-rep-fin-month-ends'}>
      <caption className={print ? undefined : 'sr-only'}>口座の残高と正味財産（各月の終わり）</caption>
      <thead>
        <tr>
          <th scope="col">日</th>
          <th scope="col" className="num">
            口座の残高
          </th>
          <th scope="col" className="num">
            正味財産
          </th>
        </tr>
      </thead>
      <tbody>
        {r.monthEnds.map((e, i) => (
          <tr key={e.month}>
            <th scope="row">{`${r.months[i]?.label ?? e.month}（${e.date} の終わり）`}</th>
            <td className="num" data-label="口座の残高">
              {money(e.moneyYen)}
            </td>
            <td className="num" data-label="正味財産">
              {money(e.netYen)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
  if (print) return table;
  return (
    <details className="fin-chart-table">
      <summary>口座の残高と正味財産を表で見る</summary>
      {table}
    </details>
  );
}

/** The four charts of the report: on screen with the theme's colours, on paper at a fixed width in the light ones. */
export function FinancialCharts({ r, print }: { r: LedgerFinancialReport; print: boolean }) {
  const pal = print ? PAPER : SCREEN;
  return (
    <div className={print ? 'fin-charts fin-charts-paper' : 'fin-charts'}>
      <MonthlyChart r={r} pal={pal} print={print} />
      <div className="fin-chart-cell">
        <BalanceChart r={r} pal={pal} print={print} />
        <MonthEndTable r={r} print={print} />
      </div>
      <BudgetMeters r={r} pal={pal} print={print} />
      <ExpenseRanking r={r} pal={pal} print={print} />
    </div>
  );
}
