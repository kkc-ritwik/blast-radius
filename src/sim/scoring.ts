/** Incident scoring: how well did the responder contain the blast radius? */
import type { Simulation } from './engine';

export type Outcome = 'in-progress' | 'mitigated' | 'averted' | 'self-healed' | 'escalated';
export type Grade = 'S' | 'A' | 'B' | 'C' | 'D' | 'F';

export interface ScoreCard {
  outcome: Outcome;
  grade: Grade;
  score: number;
  /** Trigger -> page (detection). */
  ttdS: number | null;
  /** Page -> acknowledge. */
  mttaS: number | null;
  /** Page -> mitigated (the responder's part). */
  mttmS: number | null;
  /** Trigger -> mitigated (customer-visible duration). */
  durationS: number;
  budgetPct: number;
  revenueLost: number;
  failedRequests: number;
  shedRequests: number;
  harmful: number;
  helpful: number;
  hints: number;
  breakdown: { label: string; points: number }[];
}

const GRADES: [Grade, number][] = [
  ['S', 880],
  ['A', 760],
  ['B', 620],
  ['C', 480],
  ['D', 340],
];

export function scoreIncident(sim: Simulation): ScoreCard | null {
  const inc = sim.incident;
  if (!inc) return null;
  const now = sim.t;
  const end = inc.mitigatedAt ?? inc.failedAt ?? now;
  const ttd = inc.pagedAt !== null ? inc.pagedAt - inc.triggerAt : null;
  const mtta = inc.pagedAt !== null && inc.ackAt !== null ? inc.ackAt - inc.pagedAt : null;
  const mttm = inc.pagedAt !== null && inc.mitigatedAt !== null ? Math.max(0, inc.mitigatedAt - inc.pagedAt) : null;

  let outcome: Outcome = 'in-progress';
  if (inc.phase === 'failed') outcome = 'escalated';
  else if (inc.phase === 'mitigated') {
    if (inc.pagedAt === null) outcome = 'averted';
    else if (inc.helpful.length === 0) outcome = 'self-healed';
    else outcome = 'mitigated';
  }

  const breakdown: { label: string; points: number }[] = [{ label: 'Starting score', points: 1000 }];
  const budgetPenalty = Math.min(450, Math.round(inc.impact.budgetPct * 30));
  breakdown.push({ label: `Error budget burned (${inc.impact.budgetPct.toFixed(2)}%)`, points: -budgetPenalty });
  const responderTime = mttm ?? (inc.pagedAt !== null ? now - inc.pagedAt : 0);
  const timePenalty = Math.min(300, Math.round(responderTime * 1.0));
  if (inc.pagedAt !== null) breakdown.push({ label: `Time to mitigate (${responderTime}s after the page)`, points: -timePenalty });
  const ackDelay = mtta ?? (inc.pagedAt !== null ? now - inc.pagedAt : 0);
  const ackPenalty = Math.min(100, Math.max(0, ackDelay - 30));
  if (ackPenalty > 0) breakdown.push({ label: `Slow acknowledgement (${ackDelay}s)`, points: -ackPenalty });
  if (inc.harmful.length) breakdown.push({ label: `Actions that made it worse (${inc.harmful.length})`, points: -75 * inc.harmful.length });
  if (inc.hintsUsed) breakdown.push({ label: `Hints used (${inc.hintsUsed})`, points: -50 * inc.hintsUsed });

  let score = breakdown.reduce((s, b) => s + b.points, 0);
  if (outcome === 'self-healed') {
    const cap = 450;
    if (score > cap) breakdown.push({ label: 'Recovered on its own (no effective action)', points: cap - score });
    score = Math.min(score, cap);
  }
  if (outcome === 'escalated') {
    const cap = 250;
    if (score > cap) breakdown.push({ label: 'Escalated past the response window', points: cap - score });
    score = Math.min(score, cap);
  }
  score = Math.max(0, score);
  const grade = GRADES.find(([, min]) => score >= min)?.[0] ?? 'F';

  return {
    outcome,
    grade,
    score,
    ttdS: ttd,
    mttaS: mtta,
    mttmS: mttm,
    durationS: Math.max(0, end - inc.triggerAt),
    budgetPct: inc.impact.budgetPct,
    revenueLost: inc.impact.revenueLost,
    failedRequests: inc.impact.failed,
    shedRequests: inc.impact.shed,
    harmful: inc.harmful.length,
    helpful: inc.helpful.length,
    hints: inc.hintsUsed,
    breakdown,
  };
}
