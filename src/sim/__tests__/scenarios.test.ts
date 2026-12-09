/**
 * Scenario regression suite. The simulation is the spec: for every incident,
 *  1. doing nothing must page and keep customers hurting, and
 *  2. each documented remediation must restore every SLO.
 * If a model change breaks a lesson, these tests catch it.
 */
import { describe, expect, it } from 'vitest';
import { Simulation } from '../engine';
import { scenarioById, SCENARIOS } from '../scenarios';
import { scoreIncident } from '../scoring';
import { buildPostmortem, postmortemToMarkdown } from '../postmortem';
import type { Command } from '../types';

function play(id: string, fix: Command[], delayAfterPage = 10): Simulation {
  const sc = scenarioById(id)!;
  const sim = new Simulation({ scenario: sc });
  const limit = sim.incident!.triggerAt + sc.maxDurationS + 5;
  let applied = false;
  while (sim.t < limit) {
    const inc = sim.incident!;
    if (inc.phase === 'mitigated' || inc.phase === 'failed') break;
    if (!applied && inc.pagedAt !== null && sim.t >= inc.pagedAt + delayAfterPage) {
      sim.dispatch({ type: 'ack' });
      fix.forEach((c) => sim.dispatch(c));
      applied = true;
    }
    sim.tick();
  }
  return sim;
}

function idle(id: string, seconds: number): Simulation {
  const sim = new Simulation({ scenario: scenarioById(id)! });
  const until = sim.incident!.triggerAt + seconds;
  while (sim.t < until) sim.tick();
  return sim;
}

const FIXES: Record<string, { name: string; cmds: Command[] }[]> = {
  'psp-brownout': [
    { name: 'timeouts + circuit breakers + provider failover', cmds: [{ type: 'setPattern', key: 'timeouts', value: true }, { type: 'setPattern', key: 'circuitBreakers', value: true }, { type: 'failoverPsp' }] },
    { name: 'provider failover alone', cmds: [{ type: 'failoverPsp' }] },
  ],
  'friday-deploy': [{ name: 'rollback', cmds: [{ type: 'rollback', target: 'orders' }] }],
  'cache-avalanche': [
    { name: 'promote warm redis replica', cmds: [{ type: 'failoverRedis' }] },
    { name: 'request coalescing', cmds: [{ type: 'setPattern', key: 'coalescing', value: true }] },
    { name: 'extra read replica', cmds: [{ type: 'addReadReplica' }] },
  ],
  'poison-pill': [
    { name: 'skip poison message', cmds: [{ type: 'skipPoison' }] },
    { name: 'dead-letter queue', cmds: [{ type: 'setPattern', key: 'dlq', value: true }] },
  ],
  'flash-sale': [
    { name: 'pgbouncer', cmds: [{ type: 'deployPgBouncer' }] },
    { name: 'load shedding', cmds: [{ type: 'setPattern', key: 'loadShedding', value: true }] },
  ],
  'retry-storm': [
    { name: 'retry budget + backoff', cmds: [{ type: 'setPattern', key: 'retries', value: 'smart' }] },
    { name: 'load shedding', cmds: [{ type: 'setPattern', key: 'loadShedding', value: true }] },
    { name: 'turn autoscaling back on', cmds: [{ type: 'setPattern', key: 'autoscaling', value: true }] },
  ],
};

describe('scenarios', () => {
  it('every scenario has documented fixes', () => {
    for (const sc of SCENARIOS) expect(FIXES[sc.id]?.length, sc.id).toBeGreaterThan(0);
  });

  for (const sc of SCENARIOS) {
    describe(sc.title, () => {
      it('pages and stays broken without intervention', () => {
        const sim = idle(sc.id, 200);
        const inc = sim.incident!;
        expect(inc.pagedAt, 'expected a page').not.toBeNull();
        expect(inc.phase).not.toBe('mitigated');
        const s = sim.latest!;
        expect(s.journeys.browse.sloOk && s.journeys.checkout.sloOk && s.freshness.sloOk).toBe(false);
      });

      for (const fix of FIXES[sc.id] ?? []) {
        it(`is mitigated by: ${fix.name}`, () => {
          const sim = play(sc.id, fix.cmds);
          const inc = sim.incident!;
          expect(inc.phase, `phase at t=${sim.t}`).toBe('mitigated');
          const card = scoreIncident(sim)!;
          expect(card.outcome).toBe('mitigated');
          expect(card.mttmS).not.toBeNull();
        });
      }
    });
  }

  it('a harmful action does not fix the retry storm', () => {
    const sim = play('retry-storm', [{ type: 'restart', target: 'orders' }]);
    const inc = sim.incident!;
    expect(inc.harmful.length).toBe(1);
    expect(inc.phase).not.toBe('mitigated');
  });

  it('generates a complete postmortem', () => {
    const sim = play('psp-brownout', FIXES['psp-brownout'][0].cmds);
    const pm = buildPostmortem(sim)!;
    expect(pm.timeline.length).toBeGreaterThan(3);
    expect(pm.contributing.some((c) => c.includes('timeouts'))).toBe(true);
    const md = postmortemToMarkdown(pm);
    expect(md).toContain('# Postmortem: Payment Provider Brownout');
    expect(md).toContain('## Action items');
  });
});
