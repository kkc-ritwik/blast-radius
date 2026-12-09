import { describe, expect, it } from 'vitest';
import { Simulation } from '../engine';
import { createReplay, decodeReplay, encodeReplay, runReplay, type Replay } from '../replay';
import { scenarioById } from '../scenarios';
import { scoreIncident } from '../scoring';

describe('replay', () => {
  it('round-trips through a URL-safe encoding', () => {
    const sim = new Simulation({ scenario: scenarioById('retry-storm')! });
    sim.dispatch({ type: 'setPattern', key: 'retries', value: 'smart' });
    for (let i = 0; i < 5; i++) sim.tick();
    const r = createReplay(sim, 'retry-storm');
    const encoded = encodeReplay(r);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeReplay(encoded)).toEqual(r);
  });

  it('rejects garbage', () => {
    expect(decodeReplay('not-a-replay')).toBeNull();
    expect(decodeReplay(encodeReplay({ v: 1, s: 'nope', seed: 1, c: [], e: 0 }))).toBeNull();
  });

  it('re-executes a run to an identical final state', () => {
    const sc = scenarioById('psp-brownout')!;
    const live = new Simulation({ scenario: sc });
    const plan: Record<number, () => void> = {
      [live.t + 50]: () => live.dispatch({ type: 'ack' }),
      [live.t + 60]: () => live.dispatch({ type: 'setPattern', key: 'timeouts', value: true }),
      [live.t + 75]: () => live.dispatch({ type: 'failoverPsp' }),
    };
    for (let i = 0; i < 180; i++) {
      plan[live.t]?.();
      live.tick();
    }
    // The full, untrimmed log: re-execution must land on exactly the same state.
    const full: Replay = { v: 1, s: sc.id, seed: live.seed, c: live.commandLog.map((l) => [l.t, l.cmd]), e: live.t };
    const replayed = runReplay(decodeReplay(encodeReplay(full))!);
    expect(replayed.t).toBe(live.t);
    expect(JSON.stringify(replayed.latest)).toBe(JSON.stringify(live.latest));
    expect(replayed.incident!.phase).toBe(live.incident!.phase);
  });

  it('a link shared after the incident ends reproduces the outcome and the score', () => {
    const sc = scenarioById('friday-deploy')!;
    const live = new Simulation({ seed: sc.seed, scenario: sc });
    let guard = 0;
    while (live.incident!.pagedAt === null && guard++ < 1000) live.tick();
    live.dispatch({ type: 'ack' });
    for (let i = 0; i < 3; i++) live.tick();
    live.dispatch({ type: 'rollback', target: 'orders' });
    while (live.incident!.phase !== 'mitigated' && guard++ < 2000) live.tick();
    // The UI keeps running after the incident ends; the link must not depend on when it is copied.
    for (let i = 0; i < 25; i++) live.tick();

    const replay = createReplay(live, sc.id);
    expect(replay.e).toBe(live.incident!.endedAt! + 4);
    const replayed = runReplay(decodeReplay(encodeReplay(replay))!);
    expect(replayed.incident!.phase).toBe('mitigated');
    expect(scoreIncident(replayed)).toEqual(scoreIncident(live));
  });
});
