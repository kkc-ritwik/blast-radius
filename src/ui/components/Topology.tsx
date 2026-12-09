import { useEffect, useRef } from 'react';
import type { Simulation } from '../../sim/engine';
import { DB_SPECS, EDGES, NODE_META, SERVICES } from '../../sim/topology';
import type { Health, NodeId, ServiceId, TickSample } from '../../sim/types';
import { fmtMs, fmtPct, fmtRps } from '../format';

export const VIEW_W = 1000;
export const VIEW_H = 540;
const W = 156;
const H = 74;

type Pos = { x: number; y: number };
const POS: Record<NodeId | 'users', Pos> = {
  users: { x: 52, y: 262 },
  gateway: { x: 200, y: 262 },
  catalog: { x: 415, y: 118 },
  orders: { x: 415, y: 400 },
  redis: { x: 630, y: 58 },
  pgReplica: { x: 630, y: 172 },
  inventory: { x: 630, y: 290 },
  payments: { x: 630, y: 400 },
  kafka: { x: 630, y: 494 },
  pgPrimary: { x: 855, y: 290 },
  psp: { x: 855, y: 400 },
  notifier: { x: 855, y: 494 },
};

const half = (id: NodeId | 'users') => (id === 'users' ? 34 : W / 2);

/** Hand-routed control points for edges that would otherwise cross another card. */
const ROUTES: Partial<Record<string, [Pos, Pos]>> = {
  // Between inventory-api and payments-api, then up into pg-primary.
  'orders>pgPrimary': [
    { x: 530, y: 340 },
    { x: 740, y: 345 },
  ],
};

function edgeCurve(from: NodeId | 'users', to: NodeId): [Pos, Pos, Pos, Pos] {
  const a = POS[from];
  const b = POS[to];
  const p0 = { x: a.x + half(from), y: a.y };
  const p3 = { x: b.x - half(to), y: b.y };
  const route = ROUTES[`${from}>${to}`];
  if (route) return [p0, route[0], route[1], p3];
  const dx = Math.max(30, (p3.x - p0.x) * 0.5);
  return [p0, { x: p0.x + dx, y: p0.y }, { x: p3.x - dx, y: p3.y }, p3];
}

function bezier(c: [Pos, Pos, Pos, Pos], t: number): Pos {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const d = 3 * u * t * t;
  const e = t * t * t;
  return { x: a * c[0].x + b * c[1].x + d * c[2].x + e * c[3].x, y: a * c[0].y + b * c[1].y + d * c[2].y + e * c[3].y };
}

const pathD = (c: [Pos, Pos, Pos, Pos]) => `M${c[0].x},${c[0].y} C${c[1].x},${c[1].y} ${c[2].x},${c[2].y} ${c[3].x},${c[3].y}`;

const HEALTH_LABEL: Record<Health, string> = { ok: '', warn: 'DEGRADED', critical: 'CRITICAL', down: 'DOWN' };

interface Props {
  sim: Simulation;
  version: number;
  selected: NodeId | null;
  onSelect: (id: NodeId | null) => void;
  reducedMotion: boolean;
  speed: number;
  paused: boolean;
}

export function Topology({ sim, selected, onSelect, reducedMotion, speed, paused }: Props) {
  const s = sim.latest;
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const simRef = useRef(sim);
  simRef.current = sim;
  const motion = useRef({ speed, paused });
  motion.current = { speed, paused };

  useParticles(wrapRef, canvasRef, simRef, motion, reducedMotion);

  if (!s) return null;
  const users = s.edges['users>gateway'];

  return (
    <div className="topology" ref={wrapRef}>
      <svg
        className="topology__svg"
        viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label="Service topology. Select a component to inspect it."
        onClick={() => onSelect(null)}
      >
        <defs>
          <filter id="glow" x="-30%" y="-30%" width="160%" height="160%">
            <feGaussianBlur stdDeviation="6" result="b" />
            <feMerge>
              <feMergeNode in="b" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {EDGES.map((e) => {
          const c = edgeCurve(e.from, e.to);
          const es = s.edges[e.key];
          const rps = es?.rps ?? 0;
          const err = es?.errRate ?? 0;
          const cb = es?.cb ?? 'closed';
          const width = rps > 0.3 ? Math.min(5, 1 + Math.log10(1 + rps) * 1.3) : 1;
          const cls = cb === 'open' ? 'edge--open' : err > 0.1 ? 'edge--crit' : err > 0.01 ? 'edge--warn' : rps > 0.3 ? 'edge--live' : 'edge--idle';
          return (
            <g key={e.key} className={`edge ${cls} ${e.async ? 'edge--async' : ''}`}>
              <path d={pathD(c)} strokeWidth={width} />
            </g>
          );
        })}

        <g className="node node--users" transform={`translate(${POS.users.x},${POS.users.y})`}>
          <rect x={-34} y={-30} width={68} height={60} rx={12} />
          <text className="node__title" textAnchor="middle" y={-6}>
            users
          </text>
          <text className="node__metric" textAnchor="middle" y={13}>
            {fmtRps(users?.rps ?? 0)}
          </text>
        </g>

        {(Object.keys(NODE_META) as NodeId[]).map((id) => (
          <NodeCard key={id} id={id} s={s} sim={sim} selected={selected === id} onSelect={onSelect} />
        ))}
      </svg>
      <canvas className="topology__particles" ref={canvasRef} aria-hidden="true" />
      {/* Breaker badges sit above the particle layer so traffic never covers them. */}
      <svg className="topology__overlay" viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
        {EDGES.map((e) => {
          const cb = s.edges[e.key]?.cb ?? 'closed';
          if (cb === 'closed') return null;
          const mid = bezier(edgeCurve(e.from, e.to), 0.5);
          const text = cb === 'open' ? 'CB open' : 'half-open';
          const w = text.length * 6 + 14;
          return (
            <g key={e.key} transform={`translate(${mid.x},${mid.y})`} className={`cb-badge cb-badge--${cb}`}>
              <rect x={-w / 2} y={-9} width={w} height={18} rx={9} />
              <text textAnchor="middle" y={3.5}>
                {text}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function NodeCard({ id, s, sim, selected, onSelect }: { id: NodeId; s: TickSample; sim: Simulation; selected: boolean; onSelect: (id: NodeId) => void }) {
  const meta = NODE_META[id];
  const n = s.nodes[id];
  const p = POS[id];
  const health = n.health;
  const label = HEALTH_LABEL[health];
  const metric =
    id === 'kafka'
      ? `${fmtRps(n.rps)} in · lag ${Math.round(s.freshness.lag).toLocaleString()}`
      : id === 'notifier'
        ? `${fmtRps(n.rps)} · oldest ${s.freshness.maxAgeS}s`
        : `${fmtRps(n.rps)} · p99 ${fmtMs(n.p99)} · ${fmtPct(n.errRate)}`;

  return (
    <g
      className={`node node--${health} ${selected ? 'node--selected' : ''}`}
      transform={`translate(${p.x - W / 2},${p.y - H / 2})`}
      onClick={(e) => {
        e.stopPropagation();
        onSelect(id);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(id);
        }
      }}
      tabIndex={0}
      role="button"
      aria-label={`${meta.label}: ${health}. ${metric}`}
    >
      {(health === 'critical' || health === 'down') && <rect className="node__pulse" width={W} height={H} rx={11} />}
      <rect className="node__box" width={W} height={H} rx={11} />
      <text className="node__title" x={12} y={20}>
        {meta.label}
      </text>
      {label ? (
        <g className={`node__badge node__badge--${health}`} transform={`translate(${W - 8 - (label.length * 6.2 + 14) / 2},0)`}>
          <rect x={-(label.length * 6.2 + 14) / 2} y={-8} width={label.length * 6.2 + 14} height={16} rx={8} />
          <text className="node__state" textAnchor="middle" y={3.2}>
            {label}
          </text>
        </g>
      ) : (
        <circle className="node__dot" cx={W - 14} cy={15} r={3.5} />
      )}
      <text className="node__tech" x={12} y={34}>
        {meta.tech.length > 26 ? meta.tech.slice(0, 25) + '…' : meta.tech}
      </text>
      <text className="node__metric" x={12} y={50}>
        {metric}
      </text>
      <NodeExtras id={id} s={s} sim={sim} />
    </g>
  );
}

function NodeExtras({ id, s, sim }: { id: NodeId; s: TickSample; sim: Simulation }) {
  if ((SERVICES as readonly string[]).includes(id)) {
    const rt = sim.services[id as ServiceId];
    const pods = rt.pods.slice(0, 16);
    return (
      <g transform="translate(12,59)">
        {pods.map((pod, i) => {
          const fresh = pod.version !== rt.stableVersion;
          return (
            <rect
              key={pod.name}
              className={`pod pod--${pod.status} ${fresh ? 'pod--new' : ''}`}
              x={i * 8.5}
              y={0}
              width={6.5}
              height={6.5}
              rx={1.5}
            >
              <title>{`${pod.name} · ${pod.status} · ${pod.version}${pod.restarts ? ` · ${pod.restarts} restarts` : ''}`}</title>
            </rect>
          );
        })}
        {rt.pods.length > 16 && (
          <text className="node__tiny" x={16 * 8.5 + 2} y={6}>
            +{rt.pods.length - 16}
          </text>
        )}
      </g>
    );
  }
  if (id === 'kafka') {
    const lags = s.freshness.partitionLag;
    return (
      <g transform="translate(12,55)">
        {lags.map((lag, i) => {
          const h = Math.min(12, lag <= 1 ? 1.5 : 2 + Math.log10(lag) * 3);
          return <rect key={i} className={lag > 300 ? 'lagbar lagbar--hot' : 'lagbar'} x={i * 7} y={12 - h} width={5} height={h} rx={1} />;
        })}
        <text className="node__tiny" x={lags.length * 7 + 4} y={11}>
          lag per partition
        </text>
      </g>
    );
  }
  if (id === 'pgPrimary' || id === 'pgReplica') {
    const db = sim.dbs[id];
    const max = DB_SPECS[id].maxConnections;
    const frac = Math.min(1, db.serverConns / max);
    return (
      <g transform="translate(12,56)">
        <rect className="meter__track" width={W - 24} height={4} rx={2} />
        <rect className={`meter__fill ${db.serverConns > max ? 'meter__fill--crit' : frac > 0.85 ? 'meter__fill--warn' : ''}`} width={(W - 24) * frac} height={4} rx={2} />
        <text className="node__tiny" x={0} y={13}>
          {id === 'pgPrimary' && sim.pgbouncer.state === 'on' ? `server conns ${db.serverConns}/${max}` : `conns ${db.clientConns}/${max}`}
        </text>
        <text className="node__tiny" x={W - 24} y={13} textAnchor="end">
          {id === 'pgPrimary' && sim.pgbouncer.state === 'on' ? 'pgbouncer' : db.replicas > 1 ? `${db.replicas} nodes` : ''}
        </text>
      </g>
    );
  }
  if (id === 'redis') {
    return (
      <text className="node__tiny" x={12} y={66}>
        hit ratio {(s.cacheHit * 100).toFixed(0)}% · {sim.redis.up ? 'primary up' : 'primary down'}
      </text>
    );
  }
  if (id === 'psp') {
    return (
      <text className="node__tiny" x={12} y={66}>
        provider: {sim.pspProvider}
      </text>
    );
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Particles: request flow on canvas. Speed follows latency, red = errors. */
/* ------------------------------------------------------------------ */

interface Particle {
  edge: number;
  t: number;
  speed: number;
  err: boolean;
}

function useParticles(
  wrapRef: React.RefObject<HTMLDivElement | null>,
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
  simRef: React.RefObject<Simulation>,
  motion: React.RefObject<{ speed: number; paused: boolean }>,
  reducedMotion: boolean,
) {
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap || reducedMotion) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const curves = EDGES.map((e) => edgeCurve(e.from, e.to));
    const spawnAcc = EDGES.map(() => 0);
    let particles: Particle[] = [];
    let raf = 0;
    let last = performance.now();
    let seed = 1;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };

    const resize = () => {
      const r = wrap.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(r.width * dpr);
      canvas.height = Math.round(r.height * dpr);
      canvas.style.width = `${r.width}px`;
      canvas.style.height = `${r.height}px`;
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);

    const frame = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const sim = simRef.current;
      const s = sim?.latest;
      const { paused, speed } = motion.current ?? { paused: false, speed: 1 };
      const flow = paused ? 0 : Math.min(2, 0.6 + speed * 0.2);
      if (s) {
        EDGES.forEach((e, i) => {
          const es = s.edges[e.key];
          if (!es || es.cb === 'open' || es.rps < 0.3) return;
          spawnAcc[i] += dt * flow * Math.min(16, 1.5 + Math.log2(1 + es.rps) * 1.6);
          const lat = e.async ? 40 : Math.max(es.latency, 1);
          const travel = Math.min(5, 0.55 + Math.log10(1 + lat) * 0.55 + (lat > 1000 ? lat / 4000 : 0));
          while (spawnAcc[i] >= 1) {
            spawnAcc[i] -= 1;
            particles.push({ edge: i, t: 0, speed: 1 / travel, err: rand() < Math.min(1, es.errRate) });
          }
        });
      }
      particles = particles.filter((p) => {
        p.t += dt * p.speed * (paused ? 0 : 1);
        return p.t < 1;
      });
      if (particles.length > 1500) particles = particles.slice(-1500);

      const dpr = canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
      const cw = canvas.width / dpr;
      const ch = canvas.height / dpr;
      const scale = Math.min(cw / VIEW_W, ch / VIEW_H);
      const ox = (cw - VIEW_W * scale) / 2;
      const oy = (ch - VIEW_H * scale) / 2;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * ox, dpr * oy);
      for (const p of particles) {
        const pos = bezier(curves[p.edge], p.t);
        const async = EDGES[p.edge].async;
        ctx.fillStyle = p.err ? 'rgba(244, 92, 92, 0.95)' : async ? 'rgba(64, 214, 180, 0.9)' : 'rgba(150, 196, 255, 0.85)';
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, p.err ? 2.6 : 2.1, 0, Math.PI * 2);
        ctx.fill();
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [wrapRef, canvasRef, simRef, motion, reducedMotion]);
}

