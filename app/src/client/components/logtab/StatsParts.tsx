import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { dateLabel } from '../../../shared/calendar';
import { niceTicks } from '../books/ledger/chartScale';

// The parts of the figures under 事務 (Webサイトの閲覧数, 2026-12-25, and AI の使用量, 2027-01-01): a chart of one measure by day,
// and rows by size. Their colour and sizes are `.site-stats` in logs.css.

export const n = (value: number) => value.toLocaleString('ja-JP');

/** 12/25 14:05, in Japan. */
export function readAt(iso: string): string {
  const jst = new Date(Date.parse(iso) + 9 * 3_600_000);
  return `${jst.getUTCMonth() + 1}/${jst.getUTCDate()} ${String(jst.getUTCHours()).padStart(2, '0')}:${String(jst.getUTCMinutes()).padStart(2, '0')}`;
}

const shortDate = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

interface DayChartProps {
  days: { date: string; value: number }[];
  /** A line for a measure that flows from day to day, bars for what each day added up to. */
  form: 'line' | 'bars';
  label: string;
  tick?: (value: number) => string;
  /** What is told of a day, under its date. */
  tip: (index: number) => ReactNode;
  tipWidth: number;
  testId: string;
}

/** One measure by day: the day's figures stand beside it, under the pointer or by the arrow keys. */
export function DayChart({ days, form, label, tick = n, tip, tipWidth, testId }: DayChartProps) {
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

  const last = days.length - 1;
  const ticks = niceTicks(0, Math.max(4, ...days.map((d) => d.value)));
  const top = ticks[ticks.length - 1]!;
  const m = { left: 48, right: 14, top: 12, bottom: 26 };
  const height = 220;
  const plotW = width - m.left - m.right;
  const plotH = height - m.top - m.bottom;
  // A line runs from edge to edge; a bar stands in the middle of its day's share of the width.
  const step = form === 'bars' ? plotW / days.length : plotW / Math.max(1, last);
  const x = (i: number) => m.left + (form === 'bars' ? (i + 0.5) * step : last === 0 ? plotW / 2 : i * step);
  const y = (v: number) => m.top + (1 - v / top) * plotH;
  const line = days.map((d, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(d.value).toFixed(1)}`).join('');
  const barW = Math.min(28, Math.max(1, step - (step > 5 ? 2 : 1)));
  const bar = (i: number, v: number) => {
    const r = Math.min(4, barW / 2, y(0) - y(v));
    return `M${x(i) - barW / 2},${y(0)}V${y(v) + r}q0,${-r} ${r},${-r}h${barW - 2 * r}q${r},0 ${r},${r}V${y(0)}Z`;
  };
  // Dates under the axis, at least 56px apart, counted back from the last day so that it always has its date.
  const every = Math.max(1, Math.ceil(56 / step));
  const shown = at === null ? null : days[at];
  // The figures stand beside the day, on the side with room, so that they do not cover it.
  const beside = at === null ? 0 : x(at) + 12 + tipWidth <= width ? x(at) + 12 : Math.max(0, x(at) - 12 - tipWidth);

  const point = (event: PointerEvent<HTMLDivElement>) => {
    const across = (event.clientX - event.currentTarget.getBoundingClientRect().left - m.left) / step;
    setAt(Math.max(0, Math.min(last, form === 'bars' ? Math.floor(across) : Math.round(across))));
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
      aria-label={label}
      onPointerMove={point}
      onPointerDown={point}
      onPointerLeave={() => setAt(null)}
      onFocus={() => setAt((i) => i ?? last)}
      onBlur={() => setAt(null)}
      onKeyDown={key}
      data-testid={`${testId}-chart`}
    >
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={m.left} x2={width - m.right} y1={y(t)} y2={y(t)} className={t === 0 ? 'site-stats-axis' : 'site-stats-grid'} />
            <text x={m.left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="site-stats-tick">
              {tick(t)}
            </text>
          </g>
        ))}
        {days.map((d, i) =>
          (last - i) % every === 0 ? (
            <text key={d.date} x={x(i)} y={height - 8} textAnchor={form === 'bars' || last === 0 ? 'middle' : i === last ? 'end' : i === 0 ? 'start' : 'middle'} className="site-stats-tick">
              {shortDate(d.date)}
            </text>
          ) : null,
        )}
        {at !== null && <line x1={x(at)} x2={x(at)} y1={m.top} y2={m.top + plotH} className="site-stats-axis" />}
        {form === 'bars' ? (
          days.map((d, i) => (d.value > 0 ? <path key={d.date} d={bar(i, d.value)} className={at === null || at === i ? 'site-stats-column' : 'site-stats-column is-aside'} /> : null))
        ) : (
          <path d={line} className="site-stats-line" />
        )}
        {shown && form === 'line' && <circle cx={x(at!)} cy={y(shown.value)} r={5} className="site-stats-dot" />}
      </svg>
      {shown && (
        <div className="site-stats-tip" role="status" style={{ left: beside, width: tipWidth }} data-testid={`${testId}-tip`}>
          <span className="site-stats-tip-day">{dateLabel(shown.date)}</span>
          {tip(at!)}
        </div>
      )}
    </div>
  );
}

export interface RankingRow {
  key: string;
  name: string;
  sub?: string | null;
  href?: string | null;
  value: number;
  figure: string;
}

/** Rows by size: a name, a bar and a figure. The bars start from 0 and share one scale in a list. */
export function Ranking({ rows, testId }: { rows: RankingRow[]; testId: string }) {
  const top = Math.max(...rows.map((r) => r.value)) || 1;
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
          </span>
          <span className="site-stats-figure">{r.figure}</span>
          {r.sub && <span className="site-stats-path">{r.sub}</span>}
          <span className="site-stats-bar" aria-hidden="true">
            <span style={{ width: `${(r.value / top) * 100}%` }} />
          </span>
        </li>
      ))}
    </ol>
  );
}
