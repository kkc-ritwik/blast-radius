import { useCallback, useEffect, useRef, useState } from 'react';
import { Simulation } from '../../sim/engine';
import { commandsAt, type Replay } from '../../sim/replay';
import { scenarioById } from '../../sim/scenarios';
import { generateTrace, type Trace } from '../../sim/traces';
import type { Command, Scenario } from '../../sim/types';

export type Mode = 'incident' | 'sandbox' | 'replay';

export interface RunConfig {
  mode: Mode;
  scenario: Scenario | null;
  replay: Replay | null;
}

export interface Controller {
  sim: Simulation;
  version: number;
  config: RunConfig;
  speed: number;
  paused: boolean;
  /** Speed actually applied this frame (fast-forward while nothing has happened yet). */
  effectiveSpeed: number;
  fastForwarding: boolean;
  traces: Trace[];
  replayDone: boolean;
  start: (mode: Mode, scenarioId?: string, replay?: Replay) => void;
  dispatch: (cmd: Command) => { ok: boolean; reason?: string };
  setSpeed: (s: number) => void;
  setPaused: (p: boolean | ((p: boolean) => boolean)) => void;
  traceAt: (journey: 'browse' | 'checkout', t: number, salt: number) => Trace | null;
}

/** Speed presets, bound to keys 1-4. */
export const SPEEDS = [1, 2, 4, 8] as const;

const MAX_TICKS_PER_FRAME = 24;
const FAST_FORWARD = 8;

export function useSimulation(): Controller {
  const simRef = useRef<Simulation>(null as unknown as Simulation);
  if (simRef.current === null) simRef.current = new Simulation({ seed: 7 });
  const [config, setConfig] = useState<RunConfig>({ mode: 'sandbox', scenario: null, replay: null });
  const [version, setVersion] = useState(0);
  const [speed, setSpeed] = useState(2);
  const [paused, setPaused] = useState(false);
  const [replayDone, setReplayDone] = useState(false);
  const traces = useRef<Trace[]>([]);

  const live = useRef({ speed, paused, config });
  live.current = { speed, paused, config };

  /** Before the page there is nothing to do, so time runs fast until the alerts fire. */
  const waitingForPage = useCallback((): boolean => {
    const inc = simRef.current.incident;
    return live.current.config.mode === 'incident' && !!inc && inc.pagedAt === null && inc.phase === 'calm';
  }, []);
  const effective = useCallback((): number => (waitingForPage() ? FAST_FORWARD : live.current.speed), [waitingForPage]);

  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let acc = 0;
    const loop = (now: number) => {
      const dt = Math.min(0.25, (now - last) / 1000);
      last = now;
      const { paused: p, config: c } = live.current;
      if (!p) {
        acc += dt * effective();
        let n = 0;
        while (acc >= 1 && n < MAX_TICKS_PER_FRAME) {
          const sim = simRef.current;
          if (c.mode === 'replay' && c.replay) {
            if (sim.t >= c.replay.e) {
              acc = 0;
              setPaused(true);
              setReplayDone(true);
              break;
            }
            for (const cmd of commandsAt(c.replay, sim.t)) sim.dispatch(cmd);
          }
          sim.tick();
          if (sim.t % 3 === 0) {
            const j = sim.t % 6 === 0 ? 'checkout' : 'browse';
            const tr = generateTrace(sim, j, sim.t - 1, 0);
            if (tr) traces.current = [tr, ...traces.current].slice(0, 30);
          }
          acc -= 1;
          n++;
        }
        if (acc > MAX_TICKS_PER_FRAME) acc = 0;
        if (n > 0) setVersion((v) => v + 1);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [effective]);

  const start = useCallback((mode: Mode, scenarioId?: string, replay?: Replay) => {
    const scenario = mode === 'sandbox' ? null : (scenarioById(scenarioId ?? replay?.s ?? '') ?? null);
    const seed = replay?.seed ?? scenario?.seed ?? Math.floor(Math.random() * 1e9);
    simRef.current = new Simulation({ seed, scenario });
    traces.current = [];
    setReplayDone(false);
    setConfig({ mode, scenario, replay: replay ?? null });
    setPaused(false);
    setSpeed(mode === 'replay' ? 4 : 2);
    setVersion((v) => v + 1);
  }, []);

  const dispatch = useCallback((cmd: Command): { ok: boolean; reason?: string } => {
    const { config: c } = live.current;
    const sim = simRef.current;
    if (c.mode === 'replay') return { ok: false, reason: 'This is a replay. Start your own run to respond.' };
    if (c.mode === 'incident' && sim.incident) {
      const inc = sim.incident;
      if (cmd.type !== 'ack' && cmd.type !== 'hint') {
        if (inc.pagedAt === null && inc.phase === 'calm') return { ok: false, reason: "You're not on an incident yet. Wait for the page." };
        if (inc.ackAt === null && inc.phase !== 'mitigated' && inc.phase !== 'failed') return { ok: false, reason: 'Acknowledge the page first (press A).' };
      }
      if (cmd.type === 'inject' || cmd.type === 'clearFaults') return { ok: false, reason: 'Chaos tools are only available in the sandbox.' };
    }
    sim.dispatch(cmd);
    if (live.current.paused && cmd.type !== 'hint') {
      // Apply immediately so the UI reflects it even while paused.
      sim.tick();
      setVersion((v) => v + 1);
    }
    return { ok: true };
  }, []);

  const traceAt = useCallback((journey: 'browse' | 'checkout', t: number, salt: number) => generateTrace(simRef.current, journey, t, salt), []);

  return {
    sim: simRef.current,
    version,
    config,
    speed,
    paused,
    effectiveSpeed: effective(),
    fastForwarding: waitingForPage(),
    traces: traces.current,
    replayDone,
    start,
    dispatch,
    setSpeed,
    setPaused,
    traceAt,
  };
}
