/** Shared types for the simulation engine. The engine is UI-agnostic: no DOM, no React. */

export type ServiceId = 'gateway' | 'catalog' | 'orders' | 'payments' | 'inventory' | 'notifier';
export type DbId = 'pgPrimary' | 'pgReplica';
export type InfraId = DbId | 'redis' | 'kafka' | 'psp';
export type NodeId = ServiceId | InfraId;
export type SyncServiceId = Exclude<ServiceId, 'notifier'>;

export type NodeKind = 'gateway' | 'service' | 'worker' | 'cache' | 'database' | 'queue' | 'external';

export type RetryPolicy = 'off' | 'naive' | 'smart';

/** Resilience patterns the responder can toggle at runtime (think: dynamic config / feature flags). */
export interface Patterns {
  timeouts: boolean;
  retries: RetryPolicy;
  circuitBreakers: boolean;
  bulkheads: boolean;
  loadShedding: boolean;
  autoscaling: boolean;
  canary: boolean;
  coalescing: boolean;
  outbox: boolean;
  dlq: boolean;
}

export type PatternKey = keyof Patterns;

export interface VersionSpec {
  name: string;
  /** Probability a request fails inside this version's own code. */
  errorRate: number;
  /** Extra processing latency in ms. */
  latencyMs: number;
  /** Memory leak in MB per second per pod. */
  leakMbPerS: number;
  /** What this build logs when it fails. */
  errorLog?: string;
}

export type PodStatus = 'starting' | 'ready' | 'crashed' | 'terminating';

export interface Pod {
  name: string;
  status: PodStatus;
  version: string;
  createdAt: number;
  readyAt: number;
  restartAt: number;
  terminateAt: number;
  memMb: number;
  restarts: number;
  lastReason?: 'OOMKilled' | 'Error' | 'Killed';
}

export type CircuitState = 'closed' | 'open' | 'halfOpen';

export type JourneyId = 'browse' | 'checkout';

/* ------------------------------------------------------------------ */
/* Faults & commands                                                   */
/* ------------------------------------------------------------------ */

export type Fault =
  | { kind: 'latency'; target: NodeId; ms: number; durationS?: number }
  | { kind: 'errors'; target: NodeId; rate: number; durationS?: number }
  | { kind: 'outage'; target: NodeId; durationS?: number }
  | { kind: 'slowQueries'; factor: number; durationS?: number }
  | { kind: 'trafficSpike'; factor: number; rampS: number; durationS?: number }
  | { kind: 'killPods'; target: ServiceId; fraction: number }
  | { kind: 'deploy'; target: SyncServiceId; version: VersionSpec }
  | { kind: 'poison'; partition: number }
  | { kind: 'redisCrash'; downS: number }
  | { kind: 'dbFailover'; downS: number };

export type Command =
  | { type: 'setPattern'; key: PatternKey; value: boolean | RetryPolicy }
  | { type: 'scale'; target: ServiceId; delta: number }
  | { type: 'restart'; target: ServiceId }
  | { type: 'rollback'; target: SyncServiceId }
  | { type: 'failoverDb' }
  | { type: 'failoverRedis' }
  | { type: 'addReadReplica' }
  | { type: 'deployPgBouncer' }
  | { type: 'failoverPsp' }
  | { type: 'skipPoison' }
  | { type: 'inject'; fault: Fault }
  | { type: 'clearFaults' }
  | { type: 'ack' }
  | { type: 'hint' };

export interface LoggedCommand {
  t: number;
  cmd: Command;
}

/* ------------------------------------------------------------------ */
/* Observability outputs                                               */
/* ------------------------------------------------------------------ */

export interface NodeSample {
  rps: number;
  ok: number;
  failed: number;
  shed: number;
  errRate: number;
  p50: number;
  p99: number;
  latency: number;
  /** In-flight / concurrency limit (0..1). */
  saturation: number;
  cpu: number;
  queue: number;
  ready: number;
  total: number;
  health: Health;
}

export interface EdgeSample {
  rps: number;
  errRate: number;
  latency: number;
  timeoutRate: number;
  cb: CircuitState;
}

export interface JourneySample {
  offered: number;
  ok: number;
  failed: number;
  shed: number;
  /** failed / (offered - shed); 429s are tracked separately from 5xx. */
  errRate: number;
  p50: number;
  p99: number;
  sloOk: boolean;
}

export interface FreshnessSample {
  produced: number;
  consumed: number;
  lag: number;
  maxAgeS: number;
  partitionLag: number[];
  outboxBacklog: number;
  sloOk: boolean;
}

export interface TickSample {
  t: number;
  traffic: number;
  journeys: Record<JourneyId, JourneySample>;
  freshness: FreshnessSample;
  nodes: Record<NodeId, NodeSample>;
  edges: Record<string, EdgeSample>;
  budgetPct: number;
  revenueLost: number;
  cacheHit: number;
}

export type Health = 'ok' | 'warn' | 'critical' | 'down';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL';

export interface LogLine {
  id: number;
  t: number;
  level: LogLevel;
  node: NodeId | 'k8s' | 'deploy' | 'alertmanager';
  source: string;
  message: string;
  traceId?: string;
}

export type EventKind = 'fault' | 'action' | 'alert' | 'resolve' | 'k8s' | 'deploy' | 'circuit' | 'system';

export interface SimEvent {
  id: number;
  t: number;
  kind: EventKind;
  title: string;
  detail?: string;
  severity: 'info' | 'warn' | 'critical' | 'good';
  node?: NodeId;
}

export interface ScenarioStep {
  /** Seconds after the scenario starts. */
  at: number;
  fault: Fault;
  note: string;
}

export interface Scenario {
  id: string;
  title: string;
  difficulty: 'Easy' | 'Medium' | 'Hard';
  teaser: string;
  /** What actually happened, revealed in the postmortem. */
  rootCause: string;
  trigger: string;
  patterns?: Partial<Patterns>;
  timeline: ScenarioStep[];
  hints: string[];
  /** Returns a reason when a command makes this incident worse (scored + called out in the postmortem). */
  harmful?: (cmd: Command) => string | null;
  /** Commands that genuinely address the root cause or contain the blast radius. */
  helpful?: (cmd: Command) => string | null;
  lessons: string[];
  maxDurationS: number;
  seed: number;
}

export interface AlertState {
  id: string;
  name: string;
  severity: 'page' | 'ticket';
  summary: string;
  state: 'inactive' | 'pending' | 'firing';
  since: number;
  value: string;
  firedCount: number;
}
