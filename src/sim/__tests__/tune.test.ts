import { describe, it } from 'vitest';
import { Simulation } from '../engine';
import { SCENARIOS } from '../scenarios';
import type { Command } from '../types';

const fmt = (n: number, d = 0) => n.toFixed(d).padStart(6);

function run(id: string, actions: Record<number, Command[]> = {}, ticks = 300, every = 10) {
  const sc = SCENARIOS.find((s) => s.id === id)!;
  const sim = new Simulation({ scenario: sc });
  const lines: string[] = [];
  lines.push(`=== ${id} ${Object.keys(actions).length ? 'WITH FIX' : 'NO ACTION'}`);
  lines.push('   t | b.err%  b.p99 | c.err%  c.p99 | age | gw.sat ord.sat ord.q  ord.rdy cat.sat rep.sat pgconn hit | phase');
  for (let i = 0; i < ticks; i++) {
    const rel = sim.t - sim.incident!.startTick;
    for (const c of actions[rel] ?? []) sim.dispatch(c);
    sim.tick();
    const s = sim.latest!;
    if (rel % every === 0) {
      lines.push(
        `${fmt(rel)} |${fmt(s.journeys.browse.errRate * 100, 1)} ${fmt(s.journeys.browse.p99)} |${fmt(s.journeys.checkout.errRate * 100, 1)} ${fmt(s.journeys.checkout.p99)} |${fmt(s.freshness.maxAgeS)} |${fmt(s.nodes.gateway.saturation, 2)} ${fmt(s.nodes.orders.saturation, 2)} ${fmt(s.nodes.orders.queue)} ${fmt(s.nodes.orders.ready)} ${fmt(s.nodes.catalog.saturation, 2)} ${fmt(s.nodes.pgReplica.saturation, 2)} ${fmt(sim.dbs.pgPrimary.serverConns)} ${fmt(s.cacheHit, 2)} | ${sim.incident!.phase}` +
          (process.env.EDGES
            ? '  ' +
              Object.values(sim.edges)
                .filter((e) => e.cb !== 'closed' || e.obsErr > 0.05)
                .map((e) => `${e.key}[${e.cb[0]} err=${e.obsErr.toFixed(2)} lat=${(e.obsLat * 1000).toFixed(0)} to=${e.timeoutRate.toFixed(2)}]`)
                .join(' ')
            : ''),
      );
    }
  }
  console.log(lines.join('\n'));
  return sim;
}

describe.skipIf(!process.env.TUNE)('tuning', () => {
  it('baseline', () => {
    const sim = new Simulation({});
    for (let i = 0; i < 120; i++) sim.tick();
    const s = sim.latest!;
    console.log(JSON.stringify({ j: s.journeys, nodes: Object.fromEntries(Object.entries(s.nodes).map(([k, v]) => [k, { rps: v.rps.toFixed(0), p99: v.p99.toFixed(0), sat: v.saturation.toFixed(2), cpu: v.cpu.toFixed(2), err: v.errRate.toFixed(4) }])) }, null, 1));
  });
  for (const sc of SCENARIOS) {
    if (process.env.ONLY && process.env.ONLY !== sc.id) continue;
    it(sc.id, () => {
      run(sc.id);
    });
  }
  it('fixes', () => {
    const only = process.env.ONLY;
    if (!only || only === 'psp-brownout') run('psp-brownout', { 60: [{ type: 'ack' }, { type: 'setPattern', key: 'timeouts', value: true }, { type: 'setPattern', key: 'circuitBreakers', value: true }], 90: [{ type: 'failoverPsp' }] });
    if (!only || only === 'friday-deploy') run('friday-deploy', { 70: [{ type: 'ack' }, { type: 'rollback', target: 'orders' }] });
    if (!only || only === 'cache-avalanche') run('cache-avalanche', { 60: [{ type: 'ack' }, { type: 'setPattern', key: 'coalescing', value: true }] });
    if (!only || only === 'poison-pill') run('poison-pill', { 110: [{ type: 'ack' }, { type: 'skipPoison' }] });
    if (!only || only === 'flash-sale') run('flash-sale', { 80: [{ type: 'ack' }, { type: 'deployPgBouncer' }] });
    if (!only || only === 'retry-storm') run('retry-storm', { 70: [{ type: 'ack' }, { type: 'setPattern', key: 'retries', value: 'smart' }] });
    if (only === 'alt') { run('flash-sale', { 80: [{ type: 'ack' }, { type: 'setPattern', key: 'loadShedding', value: true }] }, 400); run('retry-storm', { 70: [{ type: 'ack' }, { type: 'scale', target: 'orders', delta: 4 }] }, 300); }
  });
});
