import type { Simulation } from '../../sim/engine';
import { NODE_META, SLO } from '../../sim/topology';
import type { NodeId } from '../../sim/types';
import { fmtAvail, fmtMoney, fmtMs, fmtPct, fmtRps } from '../format';
import { LineChart, type Marker } from './LineChart';

const C = {
  s1: '#338ced',
  s2: '#e76624',
  s3: '#00a888',
  good: '#0aac23',
  warn: '#fbb315',
  crit: '#dc3c3d',
};

const WINDOW = 180;

function markersFrom(sim: Simulation, node: NodeId | null): Marker[] {
  return sim.events
    .filter((e) => ['fault', 'action', 'deploy', 'alert', 'resolve'].includes(e.kind) && (!node || !e.node || e.node === node))
    .map((e) => ({ t: e.t, label: e.title, kind: e.kind as Marker['kind'] }));
}

export function SloStrip({ sim }: { sim: Simulation }) {
  const h = sim.history.slice(-30);
  const s = sim.latest;
  if (!s) return null;
  const agg = (j: 'browse' | 'checkout') => {
    const ok = h.reduce((a, x) => a + x.journeys[j].ok, 0);
    const failed = h.reduce((a, x) => a + x.journeys[j].failed, 0);
    return failed / Math.max(1, ok + failed);
  };
  const b = agg('browse');
  const c = agg('checkout');
  const items = [
    { label: 'Browse', ok: s.journeys.browse.sloOk, value: fmtAvail(b), sub: `p99 ${fmtMs(s.journeys.browse.p99)}` },
    { label: 'Checkout', ok: s.journeys.checkout.sloOk, value: fmtAvail(c), sub: `p99 ${fmtMs(s.journeys.checkout.p99)}` },
    { label: 'Confirmations', ok: s.freshness.sloOk, value: `${s.freshness.maxAgeS}s`, sub: 'oldest event' },
  ];
  return (
    <div className="slo-strip" role="list" aria-label="Service level objectives">
      {items.map((it) => (
        <div key={it.label} role="listitem" className={`slo ${it.ok ? 'slo--ok' : 'slo--bad'}`}>
          <span className="slo__icon" aria-hidden="true">
            {it.ok ? '●' : '▲'}
          </span>
          <span className="slo__label">{it.label}</span>
          <strong className="slo__value">{it.value}</strong>
          <span className="slo__sub">{it.sub}</span>
          <span className="sr-only">{it.ok ? 'within SLO' : 'violating SLO'}</span>
        </div>
      ))}
      <div className="slo slo--meta">
        <span className="slo__label">Error budget used</span>
        <strong className="slo__value">{s.budgetPct.toFixed(2)}%</strong>
        <span className="slo__meter" aria-hidden="true">
          <i style={{ width: `${Math.min(100, s.budgetPct * 5)}%` }} className={s.budgetPct > 10 ? 'crit' : s.budgetPct > 2 ? 'warn' : ''} />
        </span>
      </div>
      <div className="slo slo--meta">
        <span className="slo__label">Revenue lost</span>
        <strong className="slo__value">{fmtMoney(sim.incident?.impact.revenueLost ?? sim.totals.revenueLost)}</strong>
        <span className="slo__sub">est.</span>
      </div>
      <div className="slo slo--meta">
        <span className="slo__label">Traffic</span>
        <strong className="slo__value">{fmtRps(s.traffic)}</strong>
      </div>
    </div>
  );
}

export function Signals({ sim, node, onClear }: { sim: Simulation; node: NodeId | null; onClear: () => void }) {
  const h = sim.history.slice(-WINDOW);
  const times = h.map((x) => x.t);
  const clock = (t: number) => sim.clock(t);
  const markers = markersFrom(sim, node);
  const s = sim.latest;
  if (!s) return null;

  if (!node) {
    return (
      <section className="signals" aria-label="Golden signals">
        <div className="signals__head">
          <h2>Golden signals · system</h2>
          <span className="signals__hint">Select a component to scope these charts. Diamonds mark faults, deploys and your actions.</span>
        </div>
        <div className="signals__grid">
          <LineChart
            title="Requests"
            subtitle="succeeded vs failed, req/s"
            times={times}
            clock={clock}
            format={(v) => fmtRps(v).replace('/s', '')}
            series={[
              { key: 'ok', label: 'Succeeded', color: C.s1, data: h.map((x) => x.journeys.browse.ok + x.journeys.checkout.ok) },
              { key: 'fail', label: 'Failed', color: C.crit, data: h.map((x) => x.journeys.browse.failed + x.journeys.checkout.failed) },
              { key: 'shed', label: 'Shed (429)', color: C.warn, data: h.map((x) => x.journeys.browse.shed + x.journeys.checkout.shed) },
            ]}
            markers={markers}
          />
          <LineChart
            title="Error rate"
            subtitle="per user journey"
            times={times}
            clock={clock}
            format={(v) => fmtPct(v, 0)}
            yMin={0}
            yMax={Math.max(0.05, ...h.map((x) => Math.max(x.journeys.browse.errRate, x.journeys.checkout.errRate)))}
            series={[
              { key: 'b', label: 'Browse', color: C.s1, data: h.map((x) => x.journeys.browse.errRate) },
              { key: 'c', label: 'Checkout', color: C.s2, data: h.map((x) => x.journeys.checkout.errRate) },
            ]}
            thresholds={[{ value: 0.01, label: '1% page line' }]}
            markers={markers}
            headline={<span className="headline">{fmtPct(s.journeys.checkout.errRate)} checkout</span>}
          />
          <LineChart
            title="p99 latency"
            subtitle="log scale"
            times={times}
            clock={clock}
            log
            yMin={5}
            format={(v) => fmtMs(v)}
            series={[
              { key: 'b', label: 'Browse', color: C.s1, data: h.map((x) => x.journeys.browse.p99) },
              { key: 'c', label: 'Checkout', color: C.s2, data: h.map((x) => x.journeys.checkout.p99) },
            ]}
            thresholds={[
              { value: SLO.browse.p99Ms, label: 'browse SLO 500ms' },
              { value: SLO.checkout.p99Ms, label: 'checkout SLO 1.5s' },
            ]}
            markers={markers}
          />
          <LineChart
            title="Order confirmations"
            subtitle="age of oldest unprocessed event (s)"
            times={times}
            clock={clock}
            yMin={0}
            yMax={Math.max(90, ...h.map((x) => x.freshness.maxAgeS))}
            format={(v) => `${Math.round(v)}s`}
            series={[{ key: 'age', label: 'Oldest event', color: C.s3, data: h.map((x) => x.freshness.maxAgeS) }]}
            thresholds={[{ value: SLO.freshness.maxAgeS, label: 'freshness SLO 60s' }]}
            markers={markers}
          />
        </div>
      </section>
    );
  }

  const n = s.nodes[node];
  const label = NODE_META[node].label;
  return (
    <section className="signals" aria-label={`Golden signals for ${label}`}>
      <div className="signals__head">
        <h2>
          Golden signals · <span className="mono">{label}</span>
        </h2>
        <button className="btn btn--ghost btn--xs" onClick={onClear}>
          Back to system view
        </button>
      </div>
      <div className="signals__grid">
        <LineChart
          title="Traffic"
          subtitle="req/s handled vs failed"
          times={times}
          clock={clock}
          format={(v) => fmtRps(v).replace('/s', '')}
          series={[
            { key: 'ok', label: 'Succeeded', color: C.s1, data: h.map((x) => x.nodes[node].ok) },
            { key: 'f', label: 'Failed', color: C.crit, data: h.map((x) => x.nodes[node].failed) },
          ]}
          markers={markers}
          headline={<span className="headline">{fmtRps(n.rps)}</span>}
        />
        <LineChart
          title="Errors"
          subtitle="share of completed requests"
          times={times}
          clock={clock}
          yMin={0}
          yMax={Math.max(0.05, ...h.map((x) => x.nodes[node].errRate))}
          format={(v) => fmtPct(v, 0)}
          series={[{ key: 'e', label: 'Error rate', color: C.s2, data: h.map((x) => x.nodes[node].errRate) }]}
          markers={markers}
          headline={<span className="headline">{fmtPct(n.errRate)}</span>}
        />
        <LineChart
          title="Latency"
          subtitle="server-side, log scale"
          times={times}
          clock={clock}
          log
          yMin={0.5}
          format={(v) => fmtMs(v)}
          series={[
            { key: 'p50', label: 'p50', color: C.s1, data: h.map((x) => x.nodes[node].p50) },
            { key: 'p99', label: 'p99', color: C.s2, data: h.map((x) => x.nodes[node].p99) },
          ]}
          markers={markers}
          headline={<span className="headline">p99 {fmtMs(n.p99)}</span>}
        />
        <LineChart
          title="Saturation"
          subtitle="in-flight or connections vs limit, and CPU"
          times={times}
          clock={clock}
          yMin={0}
          yMax={1}
          format={(v) => fmtPct(v, 0)}
          series={[
            { key: 'sat', label: 'Saturation', color: C.s1, data: h.map((x) => x.nodes[node].saturation) },
            { key: 'cpu', label: 'CPU', color: C.s3, data: h.map((x) => x.nodes[node].cpu) },
          ]}
          thresholds={[{ value: 0.6, label: 'HPA target 60%' }]}
          markers={markers}
          headline={<span className="headline">{fmtPct(n.saturation, 0)}</span>}
        />
      </div>
    </section>
  );
}
