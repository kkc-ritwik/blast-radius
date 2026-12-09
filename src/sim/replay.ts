/**
 * Event-sourced replays. A run is fully described by (scenario, seed, command log),
 * so a shareable link only needs to carry those, and the viewer re-executes them.
 */
import { Simulation } from './engine';
import { scenarioById } from './scenarios';
import type { Command, LoggedCommand } from './types';

export interface Replay {
  v: 1;
  /** Scenario id, or 'sandbox'. */
  s: string;
  seed: number;
  /** [tick, command] pairs. */
  c: [number, Command][];
  /** Tick the run ended at. */
  e: number;
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(data: string): string {
  const b64 = data.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((data.length + 3) % 4);
  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/**
 * Captures a run. If the incident is over, the replay stops a few ticks after it was
 * declared over, so the viewer sees the same outcome and score without the idle tail.
 */
export function createReplay(sim: Simulation, scenarioId: string): Replay {
  const ended = sim.incident?.endedAt ?? null;
  const e = ended !== null ? Math.min(sim.t, ended + 4) : sim.t;
  return {
    v: 1,
    s: scenarioId,
    seed: sim.seed,
    c: sim.commandLog.filter((l: LoggedCommand) => l.t < e).map((l: LoggedCommand) => [l.t, l.cmd]),
    e,
  };
}

export function encodeReplay(r: Replay): string {
  return toBase64Url(JSON.stringify(r));
}

export function decodeReplay(data: string): Replay | null {
  try {
    const r = JSON.parse(fromBase64Url(data)) as Replay;
    if (r.v !== 1 || typeof r.seed !== 'number' || !Array.isArray(r.c) || typeof r.s !== 'string') return null;
    if (r.s !== 'sandbox' && !scenarioById(r.s)) return null;
    return r;
  } catch {
    return null;
  }
}

/** Re-execute a replay headlessly up to tick `until` (defaults to where the run ended). */
export function runReplay(r: Replay, until = r.e): Simulation {
  const scenario = r.s === 'sandbox' ? null : (scenarioById(r.s) ?? null);
  const sim = new Simulation({ seed: r.seed, scenario });
  const byTick = new Map<number, Command[]>();
  for (const [t, cmd] of r.c) byTick.set(t, [...(byTick.get(t) ?? []), cmd]);
  while (sim.t < until) {
    for (const cmd of byTick.get(sim.t) ?? []) sim.dispatch(cmd);
    sim.tick();
  }
  return sim;
}

/** Commands scheduled for a given tick, for driving a live replay in the UI. */
export function commandsAt(r: Replay, t: number): Command[] {
  return r.c.filter(([ct]) => ct === t).map(([, cmd]) => cmd);
}
