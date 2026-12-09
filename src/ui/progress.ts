import type { Grade, Outcome, ScoreCard } from '../sim/scoring';

export interface Result {
  grade: Grade;
  score: number;
  outcome: Outcome;
  at: number;
}

export type Progress = Record<string, Result>;

const KEY = 'br:progress';

export function loadProgress(): Progress {
  try {
    const raw = localStorage.getItem(KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? (parsed as Progress) : {};
  } catch {
    return {};
  }
}

/** Stores the run if it beats the previous best for that incident. Returns the updated progress. */
export function saveResult(scenarioId: string, card: ScoreCard): Progress {
  const progress = loadProgress();
  const prev = progress[scenarioId];
  if (!prev || card.score > prev.score) {
    progress[scenarioId] = { grade: card.grade, score: card.score, outcome: card.outcome, at: Date.now() };
    try {
      localStorage.setItem(KEY, JSON.stringify(progress));
    } catch {
      // Private mode or storage full: progress just isn't remembered.
    }
  }
  return progress;
}
