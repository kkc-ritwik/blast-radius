import { describe, expect, it } from 'vitest';
import { Simulation } from '../engine';
import { BAD_ORDERS_BUILD, CHAOS_PRESETS } from '../scenarios';
import { generateTrace } from '../traces';
import { ALL_NODES, DB_SPECS } from '../topology';
import type { Command, TickSample } from '../types';

const run = (sim: Simulation, ticks: number, at: Record<number, Command[]> = {}) => {
  for (let i = 0; i < ticks; i++) {
    for (const c of at[i] ?? []) sim.dispatch(c);
    sim.tick();
  }
  return sim;
};

function assertFinite(s: TickSample) {
  for (const id of ALL_NODES) {
    for (const [k, v] of Object.entries(s.nodes[id])) {
      if (typeof v === 'number') expect(Number.isFinite(v), `${id}.${k}=${v} at t=${s.t}`).toBe(true);
    }
  }
  for (const j of ['browse', 'checkout'] as const) {
    for (const [k, v] of Object.entries(s.journeys[j])) {
      if (typeof v === 'number') expect(Number.isFinite(v), `${j}.${k}=${v}`).toBe(true);
    }
  }
}

describe('engine', () => {
  it('is deterministic for a given seed and command log', () => {
    const cmds = { 30: [{ type: 'inject', fault: CHAOS_PRESETS[0].fault } as Command], 60: [{ type: 'setPattern', key: 'timeouts', value: false } as Command] };
    const a = run(new Simulation({ seed: 42 }), 150, cmds);
    const b = run(new Simulation({ seed: 42 }), 150, cmds);
    expect(JSON.stringify(a.latest)).toBe(JSON.stringify(b.latest));
    expect(a.logs.map((l) => l.message)).toEqual(b.logs.map((l) => l.message));
  });

  it('keeps every SLO green in steady state', () => {
    const sim = new Simulation({ seed: 3 });
    run(sim, 600);
    for (const s of sim.history.slice(-540)) {
      expect(s.journeys.browse.sloOk, `browse at t=${s.t}`).toBe(true);
      expect(s.journeys.checkout.sloOk, `checkout at t=${s.t}`).toBe(true);
      expect(s.freshness.sloOk).toBe(true);
    }
    expect(Object.values(sim.alerts).filter((a) => a.state === 'firing')).toEqual([]);
  });

  it.each(CHAOS_PRESETS.map((p) => [p.id, p] as const))('stays numerically sane under chaos: %s', (_id, preset) => {
    const sim = new Simulation({ seed: 9 });
    run(sim, 200, { 5: [{ type: 'inject', fault: preset.fault }] });
    for (const s of sim.history) assertFinite(s);
  });

  it('naive retries amplify load on a failing dependency', () => {
    const offered = (retries: 'off' | 'naive') => {
      const sim = new Simulation({ seed: 5, patterns: { retries, circuitBreakers: false } });
      run(sim, 40, { 2: [{ type: 'inject', fault: { kind: 'errors', target: 'inventory', rate: 0.6 } }] });
      return sim.latest!.nodes.inventory.rps;
    };
    expect(offered('naive')).toBeGreaterThan(offered('off') * 1.8);
  });

  it('opens a circuit breaker on a failing dependency', () => {
    const sim = new Simulation({ seed: 5 });
    run(sim, 30, { 2: [{ type: 'inject', fault: { kind: 'outage', target: 'psp' } }] });
    expect(sim.edges['payments>psp'].cb).not.toBe('closed');
    expect(sim.events.some((e) => e.kind === 'circuit' && e.title.includes('payment-provider'))).toBe(true);
  });

  it('autoscales on CPU under a traffic spike', () => {
    const sim = new Simulation({ seed: 5 });
    run(sim, 90, { 2: [{ type: 'inject', fault: { kind: 'trafficSpike', factor: 3, rampS: 5 } }] });
    expect(sim.services.catalog.desired).toBeGreaterThan(3);
  });

  it('canary analysis rolls back a bad build automatically', () => {
    const sim = new Simulation({ seed: 5, patterns: { canary: true } });
    run(sim, 150, { 2: [{ type: 'inject', fault: { kind: 'deploy', target: 'orders', version: BAD_ORDERS_BUILD } }] });
    expect(sim.events.some((e) => e.title.startsWith('Canary analysis failed'))).toBe(true);
    expect(sim.services.orders.pods.filter((p) => p.status !== 'terminating').every((p) => p.version === 'v2.13.2')).toBe(true);
  });

  it('the transactional outbox prevents lost events during a broker outage', () => {
    const outage: Record<number, Command[]> = { 2: [{ type: 'inject', fault: { kind: 'outage', target: 'kafka', durationS: 30 } }] };
    const withOutbox = run(new Simulation({ seed: 5, patterns: { outbox: true } }), 25, outage);
    expect(withOutbox.kafka.lostEvents).toBe(0);
    expect(withOutbox.kafka.outboxBacklog).toBeGreaterThan(100);
    const without = run(new Simulation({ seed: 5, patterns: { outbox: false, timeouts: true } }), 25, outage);
    expect(without.latest!.journeys.checkout.errRate).toBeGreaterThan(0.5);
  });

  it('PgBouncer caps server connections', () => {
    const sim = new Simulation({ seed: 5 });
    run(sim, 30, { 1: [{ type: 'deployPgBouncer' }, { type: 'scale', target: 'orders', delta: 10 }] });
    expect(sim.dbs.pgPrimary.clientConns).toBeGreaterThan(DB_SPECS.pgPrimary.maxConnections);
    expect(sim.dbs.pgPrimary.serverConns).toBeLessThanOrEqual(60);
    expect(sim.dbs.pgPrimary.refusedFrac).toBe(0);
  });

  it('produces traces consistent with an open circuit', () => {
    const sim = new Simulation({ seed: 5 });
    run(sim, 30, { 2: [{ type: 'inject', fault: { kind: 'outage', target: 'psp' } }] });
    const trace = generateTrace(sim, 'checkout', sim.latest!.t)!;
    expect(trace.spans[0].name).toBe('POST /checkout');
    expect(trace.status).toBe('error');
    expect(trace.spans.some((s) => s.node === 'payments' || s.node === 'psp')).toBe(true);
  });
});
