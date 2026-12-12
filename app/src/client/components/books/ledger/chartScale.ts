// The scale of the charts of 財務レポート (2026-12-12): round ticks and their figures. No import here, so that the
// tests read it without the screens.

/** An axis figure: 円 in full under 10,000, else in 万 (12万・2.5万); below zero with the minus sign. */
export function axisYen(n: number): string {
  if (n < 0) return `−${axisYen(-n)}`;
  if (n === 0) return '0';
  if (n < 10_000) return n.toLocaleString('ja-JP');
  return `${(n / 10_000).toLocaleString('ja-JP', { maximumFractionDigits: 1 })}万`;
}

/** Round ticks from 0 (or below it) to above the largest value: about `count` steps of 1・2・2.5・5 × 10^k. */
export function niceTicks(min: number, max: number, count = 4): number[] {
  const lo0 = Math.min(0, min);
  const hi0 = Math.max(0, max);
  if (hi0 === lo0) return [0, 1];
  const raw = (hi0 - lo0) / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? 10 * pow;
  const lo = Math.floor(lo0 / step) * step;
  const hi = Math.ceil(hi0 / step) * step;
  const out: number[] = [];
  for (let v = lo; v <= hi + step / 2; v += step) out.push(Math.round(v));
  return out;
}
