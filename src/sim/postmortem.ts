/**
 * Generates a blameless postmortem from the event log, the scorecard and the
 * configuration that was in effect when the incident started.
 */
import type { Simulation } from './engine';
import { scoreIncident, type ScoreCard } from './scoring';
import type { Patterns, SimEvent } from './types';

export interface Postmortem {
  title: string;
  status: string;
  severity: string;
  date: string;
  summary: string;
  impact: string[];
  timeline: { time: string; text: string; kind: SimEvent['kind']; severity: SimEvent['severity'] }[];
  trigger: string;
  rootCause: string;
  contributing: string[];
  wentWell: string[];
  wentPoorly: string[];
  actionItems: string[];
  lessons: string[];
  card: ScoreCard;
}

export const fmtDuration = (s: number): string => {
  const m = Math.floor(s / 60);
  const r = Math.round(s % 60);
  return m ? `${m}m ${String(r).padStart(2, '0')}s` : `${r}s`;
};

export const fmtCount = (n: number): string => Math.round(n).toLocaleString('en-US');
export const fmtMoney = (n: number): string =>
  n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${Math.round(n)}`;

function factors(sim: Simulation, p: Patterns): { contributing: string[]; actions: string[] } {
  const id = sim.incident!.scenario.id;
  const c: string[] = [];
  const a: string[] = [];
  const add = (factor: string, action: string) => {
    c.push(factor);
    a.push(action);
  };
  if (!p.timeouts)
    add(
      'No explicit timeouts: calls fell back to library defaults (HttpClient 100 s, Npgsql 30 s), so slow calls held capacity for minutes.',
      "Set an explicit timeout on every outbound call, shorter than the caller's own deadline.",
    );
  if (p.retries === 'naive')
    add(
      'Immediate retries at every hop (3 per call) could amplify load up to 64x across three hops.',
      'Replace immediate retries with exponential backoff + jitter and a 10% retry budget; retry at one layer only.',
    );
  if (!p.circuitBreakers && id === 'psp-brownout')
    add('No circuit breakers: failing dependencies kept receiving full traffic.', 'Wrap service-to-service calls in circuit breakers (Polly) with alerting on state changes.');
  if (!p.bulkheads && id === 'psp-brownout')
    add('Shared gateway concurrency: checkout requests could starve browse requests.', 'Partition gateway concurrency per route (bulkheads) so one journey cannot exhaust another.');
  if (!p.loadShedding && (id === 'retry-storm' || id === 'flash-sale' || id === 'cache-avalanche'))
    add(
      'No admission control: queues grew without bound and filled with requests whose callers had already given up.',
      'Bound queues by time (CoDel / adaptive LIFO) and enforce rate limits at the edge.',
    );
  if (!p.canary && id === 'friday-deploy')
    add('Rolling update without canary analysis exposed every pod to the faulty build.', 'Ship through canary analysis with automatic rollback (Argo Rollouts / Flagger).');
  if (!p.coalescing && id === 'cache-avalanche')
    add('No request coalescing: N concurrent misses for one key became N database queries.', 'Coalesce concurrent cache misses (singleflight) and warm caches before taking traffic.');
  if (!p.dlq && id === 'poison-pill')
    add('The consumer had no dead-letter path, so one unprocessable message stopped a partition.', 'Add bounded retries and a dead-letter topic to every consumer; alert on DLQ depth.');
  if (id === 'flash-sale')
    add(
      'Every pod connected straight to Postgres, and HPA maxReplicas was never checked against max_connections.',
      'Deploy PgBouncer and derive HPA maxReplicas from the database connection budget.',
    );
  if (id === 'cache-avalanche')
    add('Redis ran with maxmemory-policy noeviction and persistence disabled.', 'Use allkeys-lru for the cache and enable Sentinel auto-failover to a warm replica.');
  if (id === 'psp-brownout')
    add('Failing over to the backup payment provider was a manual decision.', 'Automate payment-provider failover on provider latency / error SLOs.');
  if (id === 'friday-deploy')
    add('The release shipped without a test for coupons on carts with no eligible items.', 'Add a regression test for CouponEngine.Apply on empty or ineligible carts.');
  if (id === 'poison-pill')
    add('The partner integration was not validated against the OrderPlaced schema.', 'Enforce the OrderPlaced schema at the producer (schema registry, compatibility checks).');
  if (id === 'retry-storm')
    add('Autovacuum and checkpoints were not tuned for the stock table write rate.', 'Tune autovacuum cost limits and checkpoint spreading on pg-primary.');
  a.push('Add this incident to the game-day rotation.');
  return { contributing: c, actions: a };
}

function buildTimeline(sim: Simulation): Postmortem['timeline'] {
  const inc = sim.incident!;
  const from = inc.triggerAt - 1;
  const to = (inc.mitigatedAt ?? inc.failedAt ?? sim.t) + 30;
  const seen = new Map<string, number>();
  const out: Postmortem['timeline'] = [];
  for (const e of sim.events) {
    if (e.t < from || e.t > to) continue;
    if (e.kind === 'k8s' || e.kind === 'circuit') {
      const key = `${e.kind}:${e.title.split(' ').slice(0, 2).join(' ')}`;
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      if (n > 2) continue;
    }
    out.push({ time: sim.clock(e.t), text: e.detail ? `${e.title} (${e.detail})` : e.title, kind: e.kind, severity: e.severity });
  }
  return out.slice(0, 40);
}

export function buildPostmortem(sim: Simulation): Postmortem | null {
  const inc = sim.incident;
  const card = scoreIncident(sim);
  if (!inc || !card) return null;
  const sc = inc.scenario;
  const p = inc.patternsAtTrigger ?? sim.patterns;
  const { contributing, actions } = factors(sim, p);

  const outcomeLine: Record<string, string> = {
    mitigated: `On-call mitigated customer impact after ${fmtDuration(card.durationS)}.`,
    averted: 'The responder contained the failure before any SLO page fired.',
    'self-healed': `Impact ended after ${fmtDuration(card.durationS)} when the trigger subsided; no response action addressed it.`,
    escalated: `The incident was still unresolved after ${fmtDuration(card.durationS)} and was escalated to the incident commander.`,
    'in-progress': `The incident is still in progress (${fmtDuration(card.durationS)} so far).`,
  };

  const impact = [
    `Duration: ${fmtDuration(card.durationS)} (from ${sim.clock(inc.triggerAt)} to ${sim.clock(inc.mitigatedAt ?? inc.failedAt ?? sim.t)})`,
    `Failed requests: ${fmtCount(card.failedRequests)}${card.shedRequests > 1 ? `, plus ${fmtCount(card.shedRequests)} shed with 429` : ''}`,
    `Lowest availability: browse ${(inc.impact.worstBrowseAvail * 100).toFixed(1)}%, checkout ${(inc.impact.worstCheckoutAvail * 100).toFixed(1)}% (SLO 99.9%)`,
    `Estimated revenue lost: ${fmtMoney(card.revenueLost)} (failed + shed checkouts x $48 average order)`,
    `Error budget consumed: ${card.budgetPct.toFixed(2)}% of the 30-day budget`,
  ];
  if (sc.id === 'poison-pill') impact.push(`Order confirmations delayed: up to ${Math.max(...sim.history.slice(-600).map((h) => h.freshness.maxAgeS))}s`);
  if (sim.kafka.lostEvents > 1) impact.push(`Events lost to dual writes (no outbox): ${fmtCount(sim.kafka.lostEvents)}`);

  const wentWell: string[] = [];
  const wentPoorly: string[] = [];
  if (card.ttdS !== null) (card.ttdS <= 60 ? wentWell : wentPoorly).push(`Burn-rate alerting paged ${card.ttdS}s after the trigger.`);
  if (card.mttaS !== null) (card.mttaS <= 30 ? wentWell : wentPoorly).push(`Page acknowledged in ${card.mttaS}s.`);
  const dedupe = new Set<string>();
  for (const h of inc.helpful) {
    const line = `${h.label} at ${sim.clock(h.t)}: ${h.reason.toLowerCase()}.`;
    if (!dedupe.has(h.label)) wentWell.push(line);
    dedupe.add(h.label);
  }
  if (card.outcome === 'averted') wentWell.push('No SLO breached long enough to page anyone.');
  for (const h of inc.harmful) wentPoorly.push(`${h.label} at ${sim.clock(h.t)}: ${h.reason.toLowerCase()}.`);
  if (card.hints) wentPoorly.push(`Needed ${card.hints} hint${card.hints > 1 ? 's' : ''} from the runbook.`);
  if (card.outcome === 'self-healed') wentPoorly.push('Recovery came from the trigger ending, not from a response action.');
  if (card.outcome === 'escalated') wentPoorly.push('The response window expired before customer impact ended.');
  if (!wentWell.length) wentWell.push('The system was observable enough to diagnose: logs, traces and golden signals were all available.');

  return {
    title: sc.title,
    status: card.outcome === 'in-progress' ? 'Ongoing' : card.outcome === 'escalated' ? 'Escalated' : 'Resolved',
    severity: inc.impact.worstCheckoutAvail < 0.5 || inc.impact.worstBrowseAvail < 0.5 ? 'SEV-1' : 'SEV-2',
    date: sim.clock(inc.triggerAt),
    summary: `At ${sim.clock(inc.triggerAt)}, ${sc.trigger}. ${outcomeLine[card.outcome]}`,
    impact,
    timeline: buildTimeline(sim),
    trigger: sc.trigger,
    rootCause: sc.rootCause,
    contributing,
    wentWell,
    wentPoorly,
    actionItems: actions,
    lessons: sc.lessons,
    card,
  };
}

export function postmortemToMarkdown(pm: Postmortem): string {
  const c = pm.card;
  const lines = [
    `# Postmortem: ${pm.title}`,
    '',
    `**Status:** ${pm.status} · **Severity:** ${pm.severity} · **Grade:** ${c.grade} (${c.score}/1000)`,
    `**Detection:** ${c.ttdS ?? 'n/a'}s · **Acknowledge:** ${c.mttaS ?? 'n/a'}s · **Mitigate:** ${c.mttmS ?? 'n/a'}s after page`,
    '',
    '> Blameless postmortem generated by Blast Radius. Times are simulation clock.',
    '',
    '## Summary',
    pm.summary,
    '',
    '## Impact',
    ...pm.impact.map((i) => `- ${i}`),
    '',
    '## Timeline',
    ...pm.timeline.map((t) => `- \`${t.time}\` ${t.text}`),
    '',
    '## Root cause',
    pm.rootCause,
    '',
    '## Contributing factors',
    ...pm.contributing.map((f) => `- ${f}`),
    '',
    '## What went well',
    ...pm.wentWell.map((f) => `- ${f}`),
    '',
    '## What went poorly',
    ...(pm.wentPoorly.length ? pm.wentPoorly.map((f) => `- ${f}`) : ['- Nothing notable.']),
    '',
    '## Action items',
    ...pm.actionItems.map((a) => `- [ ] ${a}`),
    '',
    '## Lessons',
    ...pm.lessons.map((l) => `- ${l}`),
    '',
  ];
  return lines.join('\n');
}
