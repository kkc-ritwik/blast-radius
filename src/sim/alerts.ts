/**
 * Alerting rules, Prometheus/Alertmanager style.
 *
 * Availability pages use multi-window burn rates (Google SRE workbook): a page fires only
 * when both a short and a long window burn the error budget faster than 14.4x, which is
 * fast enough to catch real incidents and slow enough to ignore blips.
 */
import { DB_SPECS, NODE_META, SERVICES, SLO } from './topology';
import type { AlertState, JourneyId, TickSample } from './types';
import type { Simulation } from './engine';

const SHORT_WINDOW = 30;
const LONG_WINDOW = 120;

interface Rule {
  id: string;
  name: string;
  severity: 'page' | 'ticket';
  forS: number;
  summary: string;
  check: (sim: Simulation, s: TickSample) => { firing: boolean; value: string };
}

function burn(sim: Simulation, j: JourneyId, window: number): number {
  const h = sim.history.slice(-window);
  let failed = 0;
  let done = 0;
  for (const s of h) {
    failed += s.journeys[j].failed;
    done += s.journeys[j].ok + s.journeys[j].failed;
  }
  const errRate = done > 0 ? failed / done : 0;
  return errRate / (1 - SLO[j].availability);
}

function avgP99(sim: Simulation, j: JourneyId, window: number): number {
  const h = sim.history.slice(-window);
  return h.reduce((a, s) => a + s.journeys[j].p99, 0) / Math.max(1, h.length);
}

const availabilityRule = (j: JourneyId, name: string, svc: string): Rule => ({
  id: `${j}-burn`,
  name,
  severity: 'page',
  forS: 5,
  summary: `${svc} availability SLO (99.9%) is burning error budget too fast`,
  check: (sim) => {
    const short = burn(sim, j, SHORT_WINDOW);
    const long = burn(sim, j, LONG_WINDOW);
    return { firing: short > SLO.burnRatePage && long > SLO.burnRatePage, value: `burn rate ${short.toFixed(1)}x over 30s, ${long.toFixed(1)}x over 120s` };
  },
});

const latencyRule = (j: JourneyId, name: string, svc: string): Rule => ({
  id: `${j}-latency`,
  name,
  severity: 'page',
  forS: 20,
  summary: `${svc} p99 latency above the ${SLO[j].p99Ms}ms SLO`,
  check: (sim) => {
    const p99 = avgP99(sim, j, SHORT_WINDOW);
    return { firing: p99 > SLO[j].p99Ms, value: `p99 ${Math.round(p99).toLocaleString()}ms` };
  },
});

const RULES: Rule[] = [
  availabilityRule('checkout', 'CheckoutAvailabilityBurnRate', 'Checkout'),
  availabilityRule('browse', 'BrowseAvailabilityBurnRate', 'Browse'),
  latencyRule('checkout', 'CheckoutLatencySLO', 'Checkout'),
  latencyRule('browse', 'BrowseLatencySLO', 'Browse'),
  {
    id: 'freshness',
    name: 'OrderConfirmationsDelayed',
    severity: 'page',
    forS: 10,
    summary: 'Order confirmation events are older than the 60s freshness SLO',
    check: (_sim, s) => ({ firing: s.freshness.maxAgeS > SLO.freshness.maxAgeS, value: `oldest unprocessed event ${s.freshness.maxAgeS}s` }),
  },
  {
    id: 'crashloop',
    name: 'KubePodCrashLooping',
    severity: 'ticket',
    forS: 0,
    summary: 'A pod is restarting repeatedly',
    check: (sim) => {
      for (const id of SERVICES) {
        const pod = sim.services[id].pods.find((p) => p.restarts >= 3);
        if (pod) return { firing: true, value: `${pod.name}: ${pod.restarts} restarts` };
      }
      return { firing: false, value: '' };
    },
  },
  {
    id: 'hpa-maxed',
    name: 'KubeHpaMaxedOut',
    severity: 'ticket',
    forS: 15,
    summary: 'An HPA is running at maxReplicas',
    check: (sim, s) => {
      if (!sim.patterns.autoscaling) return { firing: false, value: '' };
      for (const id of SERVICES) {
        const rt = sim.services[id];
        if (id !== 'notifier' && rt.desired >= rt.hpaMax && s.nodes[id].cpu > 0.75) return { firing: true, value: `${NODE_META[id].label} at ${rt.hpaMax}/${rt.hpaMax}` };
      }
      return { firing: false, value: '' };
    },
  },
  {
    id: 'pg-connections',
    name: 'PostgresTooManyConnections',
    severity: 'ticket',
    forS: 5,
    summary: 'pg-primary is near or over max_connections',
    check: (sim) => {
      const db = sim.dbs.pgPrimary;
      const max = DB_SPECS.pgPrimary.maxConnections;
      return { firing: db.serverConns > 0.9 * max, value: `${db.serverConns}/${max} connections requested` };
    },
  },
  {
    id: 'consumer-lag',
    name: 'KafkaConsumerLagHigh',
    severity: 'ticket',
    forS: 10,
    summary: 'notifier is falling behind order-events',
    check: (_sim, s) => ({ firing: s.freshness.lag > 1500, value: `lag ${Math.round(s.freshness.lag).toLocaleString()} messages` }),
  },
  {
    id: 'cache-hit',
    name: 'RedisHitRatioLow',
    severity: 'ticket',
    forS: 10,
    summary: 'Catalog cache hit ratio is far below normal',
    check: (_sim, s) => ({ firing: s.cacheHit < 0.6, value: `hit ratio ${(s.cacheHit * 100).toFixed(0)}%` }),
  },
];

export function initialAlerts(): Record<string, AlertState> {
  return Object.fromEntries(
    RULES.map((r) => [r.id, { id: r.id, name: r.name, severity: r.severity, summary: r.summary, state: 'inactive', since: 0, value: '', firedCount: 0 } satisfies AlertState]),
  );
}

export function evaluateAlerts(sim: Simulation, sample: TickSample): void {
  for (const rule of RULES) {
    const a = sim.alerts[rule.id];
    const { firing, value } = rule.check(sim, sample);
    a.value = value || a.value;
    if (firing) {
      if (a.state === 'inactive') {
        a.state = 'pending';
        a.since = sim.t;
      }
      if (a.state === 'pending' && sim.t - a.since >= rule.forS) {
        a.state = 'firing';
        a.since = sim.t;
        a.firedCount++;
        sim.log(rule.severity === 'page' ? 'ERROR' : 'WARN', 'alertmanager', 'alertmanager', `[FIRING:1] ${rule.name} severity=${rule.severity} ${value}`);
        if (!sim.incident) sim.event('alert', `${rule.severity === 'page' ? 'PAGE' : 'Ticket'}: ${rule.name}`, rule.severity === 'page' ? 'critical' : 'warn', value);
      }
    } else if (a.state !== 'inactive') {
      if (a.state === 'firing') {
        sim.log('INFO', 'alertmanager', 'alertmanager', `[RESOLVED] ${rule.name}`);
        sim.event('resolve', `Resolved: ${rule.name}`, 'good');
      }
      a.state = 'inactive';
      a.since = sim.t;
    }
  }
}
