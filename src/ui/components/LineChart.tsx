import { useLayoutEffect, useMemo, useRef, useState } from 'react';

export interface Series {
  key: string;
  label: string;
  color: string;
  data: number[];
}

export interface Marker {
  t: number;
  label: string;
  kind: 'fault' | 'action' | 'deploy' | 'alert' | 'resolve' | 'k8s' | 'circuit' | 'system';
}

interface Props {
  title: string;
  subtitle?: string;
  times: number[];
  series: Series[];
  format: (v: number) => string;
  clock: (t: number) => string;
  log?: boolean;
  yMin?: number;
  yMax?: number;
  thresholds?: { value: number; label: string }[];
  markers?: Marker[];
  headline?: React.ReactNode;
  height?: number;
}

const PAD = { l: 44, r: 10, t: 8, b: 20 };

export function LineChart({ title, subtitle, times, series, format, clock, log, yMin, yMax, thresholds = [], markers = [], headline, height = 118 }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(320);
  const [hover, setHover] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.max(160, entry.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const n = times.length;
  const plotW = width - PAD.l - PAD.r;
  const plotH = height - PAD.t - PAD.b;

  const scale = useMemo(() => {
    const all = series.flatMap((s) => s.data).filter((v) => Number.isFinite(v));
    for (const t of thresholds) all.push(t.value);
    let lo = yMin ?? Math.min(0, ...all);
    let hi = yMax ?? Math.max(...all, 1e-9);
    if (log) {
      lo = Math.max(yMin ?? 1, 0.5);
      hi = Math.max(hi * 1.3, lo * 10);
      const llo = Math.log10(lo);
      const lhi = Math.log10(hi);
      const ticks: number[] = [];
      for (let e = Math.ceil(llo); e <= Math.floor(lhi); e++) ticks.push(10 ** e);
      return { y: (v: number) => plotH - ((Math.log10(Math.max(v, lo)) - llo) / (lhi - llo)) * plotH, ticks };
    }
    hi = hi <= lo ? lo + 1 : hi * 1.12;
    const step = niceStep((hi - lo) / 3);
    const ticks: number[] = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) ticks.push(v);
    return { y: (v: number) => plotH - ((v - lo) / (hi - lo)) * plotH, ticks };
  }, [series, thresholds, yMin, yMax, log, plotH]);

  const x = (i: number) => (n <= 1 ? plotW : (i / (n - 1)) * plotW);
  const tFirst = times[0] ?? 0;
  const tLast = times[n - 1] ?? 0;
  const xOfT = (t: number) => (tLast === tFirst ? plotW : ((t - tFirst) / (tLast - tFirst)) * plotW);

  const xTicks: number[] = [];
  for (const t of times) if ((t + 6 * 60) % 60 === 0) xTicks.push(t);

  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const i = Math.round((px / rect.width) * (n - 1));
    setHover(Math.max(0, Math.min(n - 1, i)));
  };

  const visibleMarkers = markers.filter((m) => m.t >= tFirst && m.t <= tLast);
  const hi = hover ?? null;

  return (
    <div className="chart" ref={ref}>
      <div className="chart__head">
        <div>
          <div className="chart__title">{title}</div>
          {subtitle && <div className="chart__sub">{subtitle}</div>}
        </div>
        {headline && <div className="chart__headline">{headline}</div>}
      </div>
      {/* A single series needs no legend; the empty row keeps plots aligned across the grid. */}
      <div className="chart__legend" aria-hidden="true">
        {series.length > 1 &&
          series.map((s) => (
            <span key={s.key}>
              <i style={{ background: s.color }} />
              {s.label}
            </span>
          ))}
      </div>
      <svg width={width} height={height} role="img" aria-label={`${title} chart`}>
        <g transform={`translate(${PAD.l},${PAD.t})`}>
          {scale.ticks.map((v) => (
            <g key={v}>
              <line className="chart__grid" x1={0} x2={plotW} y1={scale.y(v)} y2={scale.y(v)} />
              <text className="chart__tick" x={-6} y={scale.y(v) + 3} textAnchor="end">
                {format(v)}
              </text>
            </g>
          ))}
          {xTicks.map((t) => (
            <text key={t} className="chart__tick" x={xOfT(t)} y={plotH + 14} textAnchor="middle">
              {clock(t).slice(0, 5)}
            </text>
          ))}
          {thresholds.map((th) => (
            <g key={th.label}>
              <line className="chart__threshold" x1={0} x2={plotW} y1={scale.y(th.value)} y2={scale.y(th.value)} />
              <text className="chart__threshold-label" x={plotW - 2} y={scale.y(th.value) - 3} textAnchor="end">
                {th.label}
              </text>
            </g>
          ))}
          {visibleMarkers.map((m, i) => (
            <g key={`${m.t}-${i}`} className={`chart__marker chart__marker--${m.kind}`}>
              <line x1={xOfT(m.t)} x2={xOfT(m.t)} y1={0} y2={plotH} />
              <path d={`M${xOfT(m.t)},-1 l4,4 l-4,4 l-4,-4 z`} />
              <title>{`${clock(m.t)} · ${m.label}`}</title>
            </g>
          ))}
          {series.map((s) => (
            <path key={s.key} className="chart__line" d={linePath(s.data, x, scale.y)} stroke={s.color} />
          ))}
          {series.map((s) => {
            const v = s.data[n - 1];
            if (!Number.isFinite(v) || hi !== null) return null;
            return <circle key={s.key} className="chart__end" cx={x(n - 1)} cy={scale.y(v)} r={3.5} fill={s.color} />;
          })}
          {hi !== null && (
            <g pointerEvents="none">
              <line className="chart__crosshair" x1={x(hi)} x2={x(hi)} y1={0} y2={plotH} />
              {series.map((s) => (Number.isFinite(s.data[hi]) ? <circle key={s.key} className="chart__end" cx={x(hi)} cy={scale.y(s.data[hi])} r={4} fill={s.color} /> : null))}
            </g>
          )}
          <rect
            className="chart__hit"
            x={0}
            y={0}
            width={plotW}
            height={plotH}
            onPointerMove={onMove}
            onPointerLeave={() => setHover(null)}
          />
        </g>
      </svg>
      {hi !== null && (
        <div className="chart__tooltip" style={{ left: Math.min(width - 150, Math.max(0, PAD.l + x(hi) + 10)) }}>
          <div className="chart__tooltip-time">{clock(times[hi])}</div>
          {series.map((s) => (
            <div key={s.key} className="chart__tooltip-row">
              <i style={{ background: s.color }} />
              <strong>{format(s.data[hi])}</strong>
              <span>{s.label}</span>
            </div>
          ))}
          {visibleMarkers
            .filter((m) => Math.abs(m.t - times[hi]) <= 1)
            .map((m, i) => (
              <div key={i} className="chart__tooltip-marker">
                {m.label}
              </div>
            ))}
        </div>
      )}
    </div>
  );
}

function linePath(data: number[], x: (i: number) => number, y: (v: number) => number): string {
  let d = '';
  let pen = false;
  data.forEach((v, i) => {
    if (!Number.isFinite(v)) {
      pen = false;
      return;
    }
    d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    pen = true;
  });
  return d;
}

function niceStep(raw: number): number {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-9)));
  const m = raw / p;
  return (m >= 5 ? 5 : m >= 2 ? 2 : 1) * p;
}
