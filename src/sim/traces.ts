/**
 * Distributed traces, sampled from the simulation state at a given tick.
 * The waterfall shows what one request experienced: retries, timeouts,
 * open circuits and cache misses, consistent with the metrics at that moment.
 */
import { hashSeed, Rng } from './rng';
import { DEPS, edgeKey, NODE_META } from './topology';
import { RETRY, type Simulation } from './engine';
import type { JourneyId, NodeId, SyncServiceId, TickSample } from './types';

export interface Span {
  id: number;
  parent: number | null;
  depth: number;
  node: NodeId;
  name: string;
  start: number;
  duration: number;
  status: 'ok' | 'error' | 'timeout' | 'circuit-open';
  note?: string;
}

export interface Trace {
  id: string;
  journey: JourneyId;
  t: number;
  duration: number;
  status: 'ok' | 'error';
  spans: Span[];
}

const OP: Partial<Record<NodeId, string>> = {
  catalog: 'GET /api/products/{id}',
  orders: 'POST /api/orders',
  payments: 'POST /api/charges',
  inventory: 'POST /api/reservations',
  redis: 'GET product:{id}',
  pgReplica: 'SELECT products/prices/reviews',
  pgPrimary: 'UPDATE stock / INSERT orders',
  psp: 'POST /v1/payment_intents',
  kafka: 'produce order-events',
};

const SYNC = new Set<NodeId>(['gateway', 'catalog', 'orders', 'payments', 'inventory']);

export function generateTrace(sim: Simulation, journey: JourneyId, t: number, salt = 0): Trace | null {
  const sample: TickSample | undefined = sim.history.find((h) => h.t === t) ?? sim.latest;
  if (!sample) return null;
  const rng = new Rng(hashSeed(sim.seed, t, journey === 'browse' ? 11 : 13, salt));
  const spans: Span[] = [];
  let nextId = 1;
  const retries = sim.patterns.retries;
  const maxAttempts = retries === 'naive' ? 1 + RETRY.naiveRetries : retries === 'smart' ? 1 + RETRY.smartMaxRetries : 1;

  /** Simulate the work inside `node` starting at `start`; returns its duration and success. */
  const work = (node: NodeId, start: number, parent: number, depth: number, budget: number): { dur: number; ok: boolean } => {
    if (!SYNC.has(node) || depth > 4) {
      const n = sample.nodes[node];
      return { dur: Math.max(0.2, rng.lognormal(Math.max(n.latency, 0.3), 0.35)), ok: !rng.chance(n.errRate) };
    }
    const own = node === 'gateway' ? 2 : 4 + rng.range(0, 6);
    let cursor = start + own * 0.5;
    let ok = !rng.chance(sample.nodes[node].errRate * 0.15);
    for (const dep of DEPS[node as SyncServiceId]) {
      if (node === 'gateway' && dep.to !== (journey === 'browse' ? 'catalog' : 'orders')) continue;
      if (dep.to === 'kafka' && sim.patterns.outbox) continue;
      const e = sample.edges[edgeKey(node, dep.to)];
      if (!e) continue;
      if (dep.to === 'pgReplica' && rng.float() < sample.cacheHit) continue;
      const calls = dep.to === 'pgReplica' ? 3 : dep.calls;
      for (let c = 0; c < calls; c++) {
        const res = call(node, dep.to, cursor, parent, depth + 1, sim.timeoutS(dep) * 1000, e.cb, e.errRate, e.timeoutRate, Math.max(e.latency, 0.3), budget);
        cursor = res.end;
        if (!res.ok && dep.critical) {
          ok = false;
          break;
        }
      }
      if (!ok) break;
    }
    return { dur: cursor - start + own * 0.5, ok };
  };

  const call = (
    from: NodeId,
    to: NodeId,
    start: number,
    parent: number,
    depth: number,
    timeoutMs: number,
    cb: string,
    errRate: number,
    timeoutRate: number,
    latency: number,
    budget: number,
  ): { end: number; ok: boolean } => {
    if (cb === 'open' && from !== 'gateway') {
      spans.push({ id: nextId++, parent, depth, node: to, name: `${OP[to] ?? to}`, start, duration: 0.3, status: 'circuit-open', note: 'BrokenCircuitException: circuit is open' });
      return { end: start + 0.3, ok: false };
    }
    let cursor = start;
    const callee = sample.nodes[to];
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const id = nextId++;
      const willTimeout = rng.chance(Math.min(1, timeoutRate));
      const willFail = willTimeout || rng.chance(Math.max(0, errRate - timeoutRate));
      const span: Span = { id, parent, depth, node: to, name: OP[to] ?? NODE_META[to].label, start: cursor, duration: 0, status: 'ok' };
      spans.push(span);
      if (willTimeout) {
        // The callee keeps working after the caller gives up: show its (dead) work under the span.
        if (SYNC.has(to) && budget > 0) work(to, cursor, id, depth, budget - 1);
        span.duration = timeoutMs;
        span.status = 'timeout';
        span.note = `timed out after ${timeoutMs.toLocaleString()}ms`;
      } else if (SYNC.has(to) && willFail && callee.saturation > 0.95 && rng.chance(0.5)) {
        span.duration = 0.6;
        span.status = 'error';
        span.note = sim.patterns.loadShedding ? '503: shed (queue over its time budget)' : '503: queue full';
      } else if (SYNC.has(to)) {
        // For services, the downstream work decides the outcome: the waterfall shows why it failed.
        const r = work(to, cursor, id, depth, budget);
        span.duration = Math.min(r.dur, timeoutMs);
        if (!r.ok || willFail) {
          span.status = 'error';
          span.note = r.ok ? '500: unhandled exception' : 'downstream failure';
        }
      } else if (willFail) {
        span.duration = Math.max(0.5, rng.lognormal(Math.min(latency, 30), 0.4));
        span.status = 'error';
        span.note = to === 'pgPrimary' && sim.dbs.pgPrimary.refusedFrac > 0.01 ? '53300: too many clients already' : 'error response';
      } else {
        span.duration = Math.min(rng.lognormal(latency, 0.35), timeoutMs);
      }
      if (attempt > 1) span.note = `retry ${attempt - 1}${span.note ? ' · ' + span.note : ''}`;
      cursor += span.duration;
      if (span.status === 'ok') return { end: cursor, ok: true };
      const retryAllowed = retries === 'naive' || (retries === 'smart' && rng.chance(0.35));
      if (!retryAllowed || attempt === maxAttempts) break;
      cursor += retries === 'smart' ? rng.range(50, 350) : 0;
    }
    return { end: cursor, ok: false };
  };

  const rootId = nextId++;
  const root: Span = {
    id: rootId,
    parent: null,
    depth: 0,
    node: 'gateway',
    name: journey === 'browse' ? 'GET /products/{id}' : 'POST /checkout',
    start: 0,
    duration: 0,
    status: 'ok',
  };
  spans.push(root);
  const gwShed = journey === 'browse' ? sample.journeys.browse : sample.journeys.checkout;
  if (gwShed.shed > 0 && rng.chance(gwShed.shed / Math.max(gwShed.offered, 1))) {
    root.duration = 0.4;
    root.status = 'error';
    root.note = '429 Too Many Requests (rate limited at the edge)';
  } else {
    const queueWait = sample.nodes.gateway.queue > 1 ? Math.min(5000, (sample.nodes.gateway.queue / Math.max(sample.nodes.gateway.rps, 1)) * 1000) : 0;
    const r = work('gateway', queueWait, rootId, 0, 2);
    root.duration = queueWait + r.dur;
    if (queueWait > 50) root.note = `waited ${Math.round(queueWait)}ms in the gateway queue`;
    if (!r.ok) root.status = 'error';
  }
  const status = root.status === 'ok' ? 'ok' : 'error';
  return { id: rng.hex(16), journey, t, duration: root.duration, status, spans };
}
