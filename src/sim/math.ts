/** Small numeric helpers for the fluid queueing model. */

export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
export const clamp01 = (v: number): number => clamp(v, 0, 1);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const ema = (prev: number, next: number, alpha: number): number => prev + alpha * (next - prev);

/** Standard normal CDF (Abramowitz-Stegun 7.1.26, max error ~1.5e-7). */
export function normCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-z * z);
  return 0.5 * (1 + sign * y);
}

/**
 * Latency is modelled as lognormal with arithmetic mean `mean` and log-space sigma.
 * These helpers answer the questions a caller with a timeout cares about.
 */
export function lognormalMu(mean: number, sigma: number): number {
  return Math.log(Math.max(mean, 1e-9)) - (sigma * sigma) / 2;
}

/** P(X > t) */
export function lognormalTail(mean: number, sigma: number, t: number): number {
  if (t <= 0) return 1;
  if (mean <= 0) return 0;
  const mu = lognormalMu(mean, sigma);
  return 1 - normCdf((Math.log(t) - mu) / sigma);
}

/** E[min(X, t)]: the time a caller with timeout t actually spends waiting. */
export function lognormalCappedMean(mean: number, sigma: number, t: number): number {
  if (mean <= 0) return 0;
  if (!Number.isFinite(t)) return mean;
  const mu = lognormalMu(mean, sigma);
  const lt = Math.log(t);
  const below = mean * normCdf((lt - mu - sigma * sigma) / sigma);
  const tail = 1 - normCdf((lt - mu) / sigma);
  return below + t * tail;
}

/** Quantile q of the lognormal with arithmetic mean `mean`. */
export function lognormalQuantile(mean: number, sigma: number, z: number): number {
  if (mean <= 0) return 0;
  return Math.exp(lognormalMu(mean, sigma) + z * sigma);
}

export const Z_P50 = 0;
export const Z_P99 = 2.326;

export function sum(values: readonly number[]): number {
  let s = 0;
  for (const v of values) s += v;
  return s;
}

export function mean(values: readonly number[]): number {
  return values.length ? sum(values) / values.length : 0;
}

/** Guard against NaN / Infinity leaking into the UI. */
export function finite(v: number, fallback = 0): number {
  return Number.isFinite(v) ? v : fallback;
}
