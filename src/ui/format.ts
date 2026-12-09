export const fmtMs = (ms: number): string => {
  if (!Number.isFinite(ms)) return '—';
  if (ms >= 10_000) return `${(ms / 1000).toFixed(0)}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms >= 10) return `${Math.round(ms)}ms`;
  return `${ms.toFixed(1)}ms`;
};

export const fmtRps = (r: number): string => (r >= 1000 ? `${(r / 1000).toFixed(1)}k/s` : `${Math.round(r)}/s`);

export const fmtPct = (p: number, digits = 1): string => {
  if (!Number.isFinite(p)) return '—';
  const v = p * 100;
  if (v > 0 && v < 0.1) return `${v.toFixed(2)}%`;
  return `${v.toFixed(digits)}%`;
};

export const fmtAvail = (errRate: number): string => {
  const a = (1 - errRate) * 100;
  if (a >= 99.995) return '100%';
  if (a >= 99) return `${a.toFixed(2)}%`;
  return `${a.toFixed(1)}%`;
};

export const fmtCount = (n: number): string => {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e4) return `${(n / 1e3).toFixed(1)}K`;
  return Math.round(n).toLocaleString('en-US');
};

export const fmtMoney = (n: number): string =>
  n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${Math.round(n)}`;

export const fmtSeconds = (s: number | null): string => {
  if (s === null) return '—';
  const m = Math.floor(s / 60);
  const r = Math.round(s % 60);
  return m ? `${m}m ${String(r).padStart(2, '0')}s` : `${r}s`;
};
