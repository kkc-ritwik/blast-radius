/**
 * Blast Radius simulation engine.
 *
 * A deterministic, tick-based *fluid* model of a microservices system. Requests are
 * modelled as rates (req/s), not individual objects, which keeps the engine fast and
 * stable while still producing the emergent behaviour that real incidents are made of:
 *
 *  - Callers hold a concurrency slot for the whole time they wait on downstream calls,
 *    so a slow dependency shrinks the caller's capacity (Little's law: L = lambda * W).
 *  - Timeouts turn slow calls into failures; queued requests whose caller already gave up
 *    are still processed ("dead work"), which is how FIFO queues collapse.
 *  - Retries multiply offered load at every layer; naive retries can keep a recovered
 *    system pinned in overload (a metastable failure).
 *  - Circuit breakers, bulkheads, retry budgets, load shedding, connection pools, HPA,
 *    rolling deploys, cache warm-up and Kafka consumer groups are all first-class.
 *
 * One tick = one simulated second, computed in SUBSTEPS sub-steps for numerical stability.
 * Same seed + same command log => identical run. That property powers replays and tests.
 */
import { clamp, clamp01, ema, finite, lognormalCappedMean, lognormalQuantile, lognormalTail, mean, Z_P50, Z_P99 } from './math';
import { hashSeed, Rng } from './rng';
import {
  ALL_NODES,
  DB_SPECS,
  DEFAULT_PATTERNS,
  DEPS,
  edgeKey,
  GATEWAY_RATE_LIMITS,
  KAFKA,
  NODE_META,
  PSP,
  REDIS,
  SERVICE_SPECS,
  SERVICES,
  SHED_MAX_WAIT_S,
  SLO,
  STABLE_VERSIONS,
  SYNC_SERVICES,
  TRAFFIC,
  type DepContext,
  type DepSpec,
} from './topology';
import type {
  AlertState,
  CircuitState,
  Command,
  DbId,
  EdgeSample,
  EventKind,
  Fault,
  FreshnessSample,
  Health,
  JourneyId,
  JourneySample,
  LoggedCommand,
  LogLevel,
  LogLine,
  NodeId,
  NodeSample,
  Patterns,
  Pod,
  Scenario,
  ServiceId,
  SimEvent,
  SyncServiceId,
  TickSample,
  VersionSpec,
} from './types';
import { evaluateAlerts, initialAlerts } from './alerts';
import { emitStateLogs } from './logs';

export const SUBSTEPS = 4;
const DT = 1 / SUBSTEPS;
/** The sim clock reads 03:06:00 at t=0. Incidents start around 03:07. */
export const CLOCK_BASE_S = 3 * 3600 + 6 * 60;
export const WARMUP_TICKS = 60;
const HISTORY_LIMIT = 1500;
const LOG_LIMIT = 600;
const EVENT_LIMIT = 400;

export const CB = { windowS: 10, failureRatio: 0.5, minCalls: 20, breakS: 10, probeRps: 2, halfOpenS: 3, closeBelow: 0.5 };
export const RETRY = { naiveRetries: 3, smartMaxRetries: 2, smartBudget: 0.1, smartBackoffS: 0.2 };
export const BULKHEAD_SHARE = 0.4;
export const HPA = { target: 0.6, intervalS: 15, tolerance: 0.1, downWindowS: 120 };
const POOL_TIMEOUT_S = { libraryDefault: 15, tuned: 1 };
const CRASH_BACKOFF_S = [10, 20, 40, 80, 160];
const CACHE_WARM_REF = 80000;
const PGBOUNCER_SERVER_CONNS = 60;
const PGBOUNCER_ROLLOUT_S = 20;
const READ_REPLICA_PROVISION_S = 60;
const DB_FAILOVER_S = 12;
const CANARY_ANALYSIS_S = 40;

/* ------------------------------------------------------------------ */
/* Runtime state                                                       */
/* ------------------------------------------------------------------ */

interface Rollout {
  to: string;
  from: string;
  reason: 'deploy' | 'rollback' | 'restart';
  startedAt: number;
  nextAt: number;
  intervalS: number;
  canary: 'none' | 'analysing' | 'passed';
  canaryStart: number;
}

export interface ServiceRuntime {
  id: ServiceId;
  pods: Pod[];
  desired: number;
  hpaMin: number;
  hpaMax: number;
  queue: number;
  versions: Record<string, VersionSpec>;
  stableVersion: string;
  targetVersion: string;
  rollout: Rollout | null;
  lastServed: number;
  rsHash: Record<string, string>;
  hpaDownWindow: { t: number; desired: number }[];
  lastHpaEval: number;
  cpuHistory: number[];
  /** Per-substep view handed to callers. */
  view: CalleeView;
  /** Survival probability per dependency for the latest substep (orders uses it for the outbox). */
  depSurvive: Partial<Record<NodeId, number>>;
  ownSurvive: number;
  /** Share of DB calls that could not get a pooled connection (latest substep). */
  poolFail: number;
}

interface CalleeView {
  /** Mean latency of served requests (s). */
  latency: number;
  /** Failure probability of a served request. */
  pFail: number;
  /** Share of completions that were fast rejections (queue overflow, refused, down). */
  fastFrac: number;
  sigma: number;
  /** Latency of fast rejections (s). Normally ~1ms; a hung dependency can make it long. */
  fastLatency: number;
}

export interface EdgeRuntime {
  key: string;
  from: SyncServiceId;
  to: NodeId;
  dep: DepSpec;
  obsErr: number;
  obsLat: number;
  timeoutRate: number;
  cb: CircuitState;
  cbSince: number;
  cbWindow: { calls: number; fails: number }[];
  tickCalls: number;
  tickFails: number;
  sample: EdgeSample;
}

export interface DbRuntime {
  id: DbId;
  downUntil: number;
  replicas: number;
  replicaReadyAt: number;
  serverConns: number;
  clientConns: number;
  refusedFrac: number;
  queue: number;
  view: CalleeView;
}

export interface RedisRuntime {
  up: boolean;
  downUntil: number;
  warm: number;
  replicaWarm: number;
  failoverAvailable: boolean;
}

interface Chunk {
  t: number;
  n: number;
  poison?: boolean;
}

export interface KafkaRuntime {
  partitions: Chunk[][];
  assignment: Record<string, number[]>;
  members: string[];
  rebalanceUntil: number;
  poisonAttempts: number[];
  dlqCount: number;
  lostEvents: number;
  outboxBacklog: number;
  produced: number;
  consumed: number;
  committedThisTick: number;
  publishFailFrac: number;
}

interface ActiveFault {
  id: number;
  fault: Fault;
  start: number;
  until: number;
}

interface NodeAcc {
  offered: number;
  served: number;
  ok: number;
  failed: number;
  shed: number;
  latW: number;
  latN: number;
  sigmaW: number;
  sat: number;
  cpu: number;
}

interface JourneyAcc {
  offered: number;
  ok: number;
  failed: number;
  shed: number;
  latW: number;
  latN: number;
  sigmaW: number;
}

export type IncidentPhase = 'calm' | 'paged' | 'acked' | 'mitigated' | 'failed';

export interface IncidentState {
  scenario: Scenario;
  startTick: number;
  triggerAt: number;
  phase: IncidentPhase;
  pagedAt: number | null;
  pageAlert: string | null;
  ackAt: number | null;
  mitigatedAt: number | null;
  failedAt: number | null;
  /** Tick at which the incident was declared over (mitigation is declared after 30 green seconds). */
  endedAt: number | null;
  greenStreak: number;
  hintsUsed: number;
  harmful: { t: number; reason: string; label: string }[];
  helpful: { t: number; reason: string; label: string }[];
  /** Patterns in effect when the trigger fired (drives "contributing factors"). */
  patternsAtTrigger: Patterns | null;
  impact: { failed: number; shed: number; revenueLost: number; budgetPct: number; worstCheckoutAvail: number; worstBrowseAvail: number };
}

export interface SimOptions {
  seed?: number;
  scenario?: Scenario | null;
  patterns?: Partial<Patterns>;
  warmup?: number;
}

/* ------------------------------------------------------------------ */
/* Simulation                                                          */
/* ------------------------------------------------------------------ */

export class Simulation {
  readonly seed: number;
  t = 0;
  patterns: Patterns;
  readonly services: Record<ServiceId, ServiceRuntime>;
  readonly edges: Record<string, EdgeRuntime>;
  readonly dbs: Record<DbId, DbRuntime>;
  readonly redis: RedisRuntime;
  readonly kafka: KafkaRuntime;
  pspProvider: 'primary' | 'backup' = 'primary';
  pgbouncer: { state: 'off' | 'rolling' | 'on'; readyAt: number } = { state: 'off', readyAt: 0 };
  faults: ActiveFault[] = [];
  readonly history: TickSample[] = [];
  readonly logs: LogLine[] = [];
  readonly events: SimEvent[] = [];
  alerts: Record<string, AlertState>;
  readonly commandLog: LoggedCommand[] = [];
  incident: IncidentState | null = null;
  totals = { failed: 0, shed: 0, ok: 0, budgetPct: 0, revenueLost: 0 };
  routeShare = { browse: 1 - TRAFFIC.checkoutShare, checkout: TRAFFIC.checkoutShare };
  cacheHit: number = REDIS.maxHitRatio;

  private pending: Command[] = [];
  private rng: Rng;
  private logRng: Rng;
  private nextId = 1;
  private trafficNoise = 0;
  private offered: Record<NodeId, number>;
  private nodeAcc!: Record<NodeId, NodeAcc>;
  private journeyAcc!: Record<JourneyId, JourneyAcc>;
  private pspView: CalleeView;
  private redisView: CalleeView;
  private kafkaView: CalleeView;
  /** Throttle map for log categories (key -> last tick emitted). */
  readonly logThrottle = new Map<string, number>();

  constructor(opts: SimOptions = {}) {
    const scenario = opts.scenario ?? null;
    this.seed = opts.seed ?? scenario?.seed ?? 7;
    this.rng = new Rng(hashSeed(this.seed, 1));
    this.logRng = new Rng(hashSeed(this.seed, 2));
    this.patterns = { ...DEFAULT_PATTERNS, ...(scenario?.patterns ?? {}), ...(opts.patterns ?? {}) };
    this.alerts = initialAlerts();

    const services = {} as Record<ServiceId, ServiceRuntime>;
    for (const id of SERVICES) services[id] = this.createService(id);
    this.services = services;

    const edges: Record<string, EdgeRuntime> = {};
    for (const from of SYNC_SERVICES) {
      for (const dep of DEPS[from]) {
        const key = edgeKey(from, dep.to);
        edges[key] = {
          key,
          from,
          to: dep.to,
          dep,
          obsErr: 0,
          obsLat: 0.005,
          timeoutRate: 0,
          cb: 'closed',
          cbSince: 0,
          cbWindow: [],
          tickCalls: 0,
          tickFails: 0,
          sample: { rps: 0, errRate: 0, latency: 0, timeoutRate: 0, cb: 'closed' },
        };
      }
    }
    this.edges = edges;

    const view = (latency: number, sigma = 0.35): CalleeView => ({ latency, pFail: 0, fastFrac: 0, sigma, fastLatency: 0.001 });
    this.dbs = {
      pgPrimary: { id: 'pgPrimary', downUntil: -1, replicas: 1, replicaReadyAt: -1, serverConns: 0, clientConns: 0, refusedFrac: 0, queue: 0, view: view(0.004) },
      pgReplica: { id: 'pgReplica', downUntil: -1, replicas: 1, replicaReadyAt: -1, serverConns: 0, clientConns: 0, refusedFrac: 0, queue: 0, view: view(0.003) },
    };
    this.redis = { up: true, downUntil: -1, warm: 1, replicaWarm: 1, failoverAvailable: true };
    this.kafka = {
      partitions: Array.from({ length: KAFKA.partitions }, () => []),
      assignment: {},
      members: [],
      rebalanceUntil: 0,
      poisonAttempts: Array.from({ length: KAFKA.partitions }, () => 0),
      dlqCount: 0,
      lostEvents: 0,
      outboxBacklog: 0,
      produced: 0,
      consumed: 0,
      committedThisTick: 0,
      publishFailFrac: 0,
    };
    this.pspView = view(PSP.latencyMs / 1000, 0.4);
    this.redisView = view(REDIS.opMs / 1000, 0.3);
    this.kafkaView = view(KAFKA.produceMs / 1000, 0.3);
    this.offered = Object.fromEntries(ALL_NODES.map((n) => [n, 0])) as Record<NodeId, number>;

    const warmup = opts.warmup ?? WARMUP_TICKS;
    for (let i = 0; i < warmup; i++) this.tick();

    if (scenario) {
      this.incident = {
        scenario,
        startTick: this.t,
        triggerAt: this.t + Math.min(...scenario.timeline.map((s) => s.at)),
        phase: 'calm',
        pagedAt: null,
        pageAlert: null,
        ackAt: null,
        mitigatedAt: null,
        failedAt: null,
        endedAt: null,
        greenStreak: 0,
        hintsUsed: 0,
        harmful: [],
        helpful: [],
        patternsAtTrigger: null,
        impact: { failed: 0, shed: 0, revenueLost: 0, budgetPct: 0, worstCheckoutAvail: 1, worstBrowseAvail: 1 },
      };
    }
  }

  /* ---------------------------------------------------------------- */
  /* Public API                                                        */
  /* ---------------------------------------------------------------- */

  /** Queue a command; it is applied at the start of the next tick and recorded for replay. */
  dispatch(cmd: Command): void {
    this.pending.push(cmd);
  }

  get latest(): TickSample | undefined {
    return this.history[this.history.length - 1];
  }

  clock(t = this.t): string {
    const s = CLOCK_BASE_S + t;
    const hh = Math.floor(s / 3600) % 24;
    const mm = Math.floor(s / 60) % 60;
    const ss = s % 60;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  }

  tick(): void {
    this.applyCommands();
    this.applyScenario();
    this.expireFaults();
    this.updateInfra();
    this.updatePods();
    this.resetAcc();
    for (let s = 0; s < SUBSTEPS; s++) this.substep();
    const sample = this.finalize();
    this.updateCircuitBreakers();
    this.updateCache();
    this.kafkaStep(sample);
    this.history.push(sample);
    if (this.history.length > HISTORY_LIMIT) this.history.shift();
    evaluateAlerts(this, sample);
    emitStateLogs(this, sample, this.logRng);
    this.updateIncident(sample);
    this.t++;
  }

  /* ---------------------------------------------------------------- */
  /* Logging & events                                                  */
  /* ---------------------------------------------------------------- */

  log(level: LogLevel, node: LogLine['node'], source: string, message: string, traceId?: string): void {
    this.logs.push({ id: this.nextId++, t: this.t, level, node, source, message, traceId });
    if (this.logs.length > LOG_LIMIT) this.logs.splice(0, this.logs.length - LOG_LIMIT);
  }

  event(kind: EventKind, title: string, severity: SimEvent['severity'], detail?: string, node?: NodeId): void {
    this.events.push({ id: this.nextId++, t: this.t, kind, title, severity, detail, node });
    if (this.events.length > EVENT_LIMIT) this.events.shift();
  }

  /** Returns true at most once per `everyS` seconds for a key (used by log generators). */
  throttle(key: string, everyS: number): boolean {
    const last = this.logThrottle.get(key);
    if (last !== undefined && this.t - last < everyS) return false;
    this.logThrottle.set(key, this.t);
    return true;
  }

  podName(id: ServiceId): string {
    const rt = this.services[id];
    const ready = rt.pods.filter((p) => p.status === 'ready');
    const pool = ready.length ? ready : rt.pods;
    return pool.length ? this.logRng.pick(pool).name : `${NODE_META[id].label}`;
  }

  traceId(): string {
    return this.logRng.hex(16);
  }

  /* ---------------------------------------------------------------- */
  /* Setup helpers                                                     */
  /* ---------------------------------------------------------------- */

  private createService(id: ServiceId): ServiceRuntime {
    const spec = SERVICE_SPECS[id];
    const stable: VersionSpec =
      id === 'notifier' ? { name: 'v1.4.2', errorRate: 0, latencyMs: 0, leakMbPerS: 0 } : STABLE_VERSIONS[id as SyncServiceId];
    const rt: ServiceRuntime = {
      id,
      pods: [],
      desired: spec.initialReplicas,
      hpaMin: spec.minReplicas,
      hpaMax: spec.maxReplicas,
      queue: 0,
      versions: { [stable.name]: stable },
      stableVersion: stable.name,
      targetVersion: stable.name,
      rollout: null,
      lastServed: 0,
      rsHash: { [stable.name]: this.rng.hex(4) + this.rng.k8sSuffix(2) },
      hpaDownWindow: [],
      lastHpaEval: 0,
      cpuHistory: [],
      view: { latency: 0.02, pFail: 0, fastFrac: 0, sigma: 0.35, fastLatency: 0.001 },
      depSurvive: {},
      ownSurvive: 1,
      poolFail: 0,
    };
    for (let i = 0; i < spec.initialReplicas; i++) rt.pods.push(this.newPod(rt, stable.name, true));
    return rt;
  }

  private newPod(rt: ServiceRuntime, version: string, ready = false): Pod {
    const spec = SERVICE_SPECS[rt.id];
    if (!rt.rsHash[version]) rt.rsHash[version] = this.rng.hex(4) + this.rng.k8sSuffix(2);
    return {
      name: `${NODE_META[rt.id].label.replace(/-api|-worker/, '')}-${rt.rsHash[version]}-${this.rng.k8sSuffix(5)}`,
      status: ready ? 'ready' : 'starting',
      version,
      createdAt: this.t,
      readyAt: ready ? this.t : this.t + spec.startupS,
      restartAt: 0,
      terminateAt: 0,
      memMb: spec.baseMemMb + this.rng.range(0, 30),
      restarts: 0,
    };
  }

  readyPods(id: ServiceId): Pod[] {
    return this.services[id].pods.filter((p) => p.status === 'ready');
  }

  /* ---------------------------------------------------------------- */
  /* Commands                                                          */
  /* ---------------------------------------------------------------- */

  private applyCommands(): void {
    const cmds = this.pending;
    this.pending = [];
    for (const cmd of cmds) {
      this.commandLog.push({ t: this.t, cmd });
      this.scoreCommand(cmd);
      this.applyCommand(cmd);
    }
  }

  private scoreCommand(cmd: Command): void {
    const inc = this.incident;
    if (!inc || inc.phase === 'mitigated' || inc.phase === 'failed') return;
    if (cmd.type === 'ack' || cmd.type === 'hint') return;
    const label = describeCommand(cmd);
    const harm = inc.scenario.harmful?.(cmd);
    if (harm) inc.harmful.push({ t: this.t, reason: harm, label });
    const help = inc.scenario.helpful?.(cmd);
    if (help) inc.helpful.push({ t: this.t, reason: help, label });
  }

  private applyCommand(cmd: Command): void {
    const label = describeCommand(cmd);
    switch (cmd.type) {
      case 'setPattern': {
        (this.patterns as unknown as Record<string, unknown>)[cmd.key] = cmd.value;
        this.event('action', label, 'info');
        this.log('INFO', 'deploy', 'flagd', `config push: resilience.${cmd.key}=${String(cmd.value)} (propagated to all pods)`);
        if (cmd.key === 'canary' && cmd.value && Object.values(this.services).some((s) => s.rollout?.reason === 'deploy')) {
          this.log('WARN', 'deploy', 'argo-rollouts', 'canary strategy applies to the next rollout; the in-flight rollout keeps its strategy');
        }
        break;
      }
      case 'scale': {
        const rt = this.services[cmd.target];
        const spec = SERVICE_SPECS[cmd.target];
        const next = clamp(rt.desired + cmd.delta, 1, 24);
        if (this.patterns.autoscaling && cmd.target !== 'notifier') {
          if (cmd.delta > 0) rt.hpaMin = Math.max(rt.hpaMin, next);
          else rt.hpaMax = Math.max(1, Math.min(rt.hpaMax, next));
          rt.hpaMin = Math.min(rt.hpaMin, rt.hpaMax);
          this.log('INFO', 'k8s', 'kubectl', `patched hpa/${NODE_META[cmd.target].label}: minReplicas=${rt.hpaMin} maxReplicas=${rt.hpaMax}`);
        }
        rt.desired = next;
        this.event('action', label, 'info', `${spec.id} desired replicas -> ${next}`, cmd.target);
        this.log('INFO', 'k8s', 'kubectl', `deployment.apps/${NODE_META[cmd.target].label} scaled to ${next}`);
        if (cmd.target === 'notifier' && next > KAFKA.partitions) {
          this.log('WARN', 'notifier', 'kafka-consumer', `consumer group has ${next} members but topic has ${KAFKA.partitions} partitions: ${next - KAFKA.partitions} consumers will sit idle`);
        }
        break;
      }
      case 'restart': {
        const rt = this.services[cmd.target];
        rt.rollout = {
          to: rt.targetVersion,
          from: rt.targetVersion,
          reason: 'restart',
          startedAt: this.t,
          nextAt: this.t,
          intervalS: 4,
          canary: 'none',
          canaryStart: 0,
        };
        this.event('action', label, 'info', undefined, cmd.target);
        this.log('INFO', 'k8s', 'kubectl', `deployment.apps/${NODE_META[cmd.target].label} restarted (rolling)`);
        break;
      }
      case 'rollback': {
        const rt = this.services[cmd.target];
        const current = rt.targetVersion;
        if (current === rt.stableVersion && !rt.rollout) {
          this.event('action', label, 'info', 'Nothing to roll back: already on the last known-good version', cmd.target);
          this.log('INFO', 'deploy', 'argocd', `${NODE_META[cmd.target].label}: no previous revision to roll back to`);
          break;
        }
        rt.targetVersion = rt.stableVersion;
        rt.rollout = {
          to: rt.stableVersion,
          from: current,
          reason: 'rollback',
          startedAt: this.t,
          nextAt: this.t,
          intervalS: 4,
          canary: 'none',
          canaryStart: 0,
        };
        this.event('deploy', `Rollback ${NODE_META[cmd.target].label} ${current} -> ${rt.stableVersion}`, 'info', undefined, cmd.target);
        this.log('INFO', 'deploy', 'argocd', `rollback started: ${NODE_META[cmd.target].label} ${current} -> ${rt.stableVersion}`);
        break;
      }
      case 'failoverDb': {
        const db = this.dbs.pgPrimary;
        db.downUntil = this.t + DB_FAILOVER_S;
        this.faults = this.faults.filter((f) => !(f.fault.kind === 'slowQueries' || ('target' in f.fault && f.fault.target === 'pgPrimary')));
        this.event('action', label, 'warn', `Primary unavailable for ~${DB_FAILOVER_S}s while the standby is promoted`, 'pgPrimary');
        this.log('WARN', 'pgPrimary', 'patroni', 'manual failover requested: demoting pg-primary-0, promoting pg-standby-1');
        break;
      }
      case 'failoverRedis': {
        if (!this.redis.failoverAvailable) {
          this.event('action', label, 'info', 'No warm replica available', 'redis');
          this.log('WARN', 'redis', 'redis-sentinel', 'failover refused: no replica in sync');
          break;
        }
        this.redis.up = true;
        this.redis.downUntil = -1;
        this.redis.warm = Math.max(this.redis.warm, this.redis.replicaWarm);
        this.redis.failoverAvailable = false;
        this.faults = this.faults.filter((f) => !('target' in f.fault && f.fault.target === 'redis'));
        this.event('action', label, 'info', `Promoted redis-1 (warm, ${(this.redis.warm * 100).toFixed(0)}% of keys)`, 'redis');
        this.log('INFO', 'redis', 'redis-sentinel', '+switch-master mymaster redis-0 -> redis-1 (replica promoted, dataset intact)');
        break;
      }
      case 'addReadReplica': {
        const db = this.dbs.pgReplica;
        if (db.replicaReadyAt > this.t) break;
        db.replicaReadyAt = this.t + READ_REPLICA_PROVISION_S;
        this.event('action', label, 'info', `Provisioning; ready in ~${READ_REPLICA_PROVISION_S}s`, 'pgReplica');
        this.log('INFO', 'pgReplica', 'terraform', `creating pg-replica-${db.replicas} (pg_basebackup from primary, ETA ${READ_REPLICA_PROVISION_S}s)`);
        break;
      }
      case 'deployPgBouncer': {
        if (this.pgbouncer.state !== 'off') break;
        this.pgbouncer = { state: 'rolling', readyAt: this.t + PGBOUNCER_ROLLOUT_S };
        this.event('action', label, 'info', `Rolling out; ready in ~${PGBOUNCER_ROLLOUT_S}s`, 'pgPrimary');
        this.log('INFO', 'k8s', 'helm', `helm upgrade pgbouncer --set pool_mode=transaction,default_pool_size=${PGBOUNCER_SERVER_CONNS}`);
        break;
      }
      case 'failoverPsp': {
        this.pspProvider = this.pspProvider === 'primary' ? 'backup' : 'primary';
        this.event('action', label, 'info', `Payments now routed to the ${this.pspProvider} provider`, 'psp');
        this.log('INFO', 'payments', 'flagd', `payments.provider=${this.pspProvider} (routing switched)`);
        break;
      }
      case 'skipPoison': {
        let skipped = 0;
        for (const part of this.kafka.partitions) {
          for (let i = part.length - 1; i >= 0; i--) {
            if (part[i].poison) {
              part.splice(i, 1);
              skipped++;
            }
          }
        }
        this.kafka.poisonAttempts.fill(0);
        this.event('action', label, 'info', skipped ? `Skipped ${skipped} poison message(s)` : 'No poison message found', 'kafka');
        this.log('INFO', 'kafka', 'kafka-consumer-groups', `--reset-offsets --shift-by 1 --group notifier --topic order-events (${skipped} message(s) skipped)`);
        break;
      }
      case 'inject': {
        this.injectFault(cmd.fault, true);
        break;
      }
      case 'clearFaults': {
        this.faults = [];
        this.redis.downUntil = Math.min(this.redis.downUntil, this.t);
        this.dbs.pgPrimary.downUntil = Math.min(this.dbs.pgPrimary.downUntil, this.t);
        this.event('action', label, 'good');
        break;
      }
      case 'ack': {
        if (this.incident && this.incident.ackAt === null && this.incident.pagedAt !== null) {
          this.incident.ackAt = this.t;
          if (this.incident.phase === 'paged') this.incident.phase = 'acked';
          this.event('action', 'Page acknowledged', 'info');
          this.log('INFO', 'alertmanager', 'oncall-pager', `incident acknowledged by on-call (${this.incident.scenario.id})`);
        }
        break;
      }
      case 'hint': {
        if (this.incident) this.incident.hintsUsed++;
        break;
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Faults & scenario timeline                                        */
  /* ---------------------------------------------------------------- */

  private applyScenario(): void {
    const inc = this.incident;
    if (!inc) return;
    for (const step of inc.scenario.timeline) {
      if (inc.startTick + step.at === this.t) {
        if (inc.patternsAtTrigger === null) inc.patternsAtTrigger = { ...this.patterns };
        this.injectFault(step.fault, false, step.note);
      }
    }
  }

  injectFault(fault: Fault, manual: boolean, note?: string): void {
    const until = 'durationS' in fault && fault.durationS ? this.t + fault.durationS : Number.POSITIVE_INFINITY;
    const title = note ?? describeFault(fault);
    switch (fault.kind) {
      case 'killPods': {
        const rt = this.services[fault.target];
        const victims = rt.pods.filter((p) => p.status === 'ready');
        const n = Math.max(1, Math.round(victims.length * fault.fraction));
        for (let i = 0; i < n && victims.length; i++) {
          const idx = this.rng.int(0, victims.length - 1);
          const [v] = victims.splice(idx, 1);
          rt.pods = rt.pods.filter((p) => p !== v);
          this.log('WARN', 'k8s', 'kubelet', `pod ${v.name} terminated (chaos: SIGKILL)`);
        }
        break;
      }
      case 'deploy': {
        const rt = this.services[fault.target];
        rt.versions[fault.version.name] = fault.version;
        const from = rt.targetVersion;
        rt.targetVersion = fault.version.name;
        rt.rollout = {
          to: fault.version.name,
          from,
          reason: 'deploy',
          startedAt: this.t,
          nextAt: this.t,
          intervalS: 8,
          canary: this.patterns.canary ? 'analysing' : 'none',
          canaryStart: -1,
        };
        this.event('deploy', `Deploy ${NODE_META[fault.target].label} ${from} -> ${fault.version.name}`, 'info', this.patterns.canary ? 'Canary strategy: 1 pod, 40s analysis' : 'Strategy: rolling update, maxUnavailable=1', fault.target);
        this.log('INFO', 'deploy', 'argocd', `sync started: ${NODE_META[fault.target].label} ${from} -> ${fault.version.name} (${this.patterns.canary ? 'canary' : 'rolling'})`);
        return;
      }
      case 'poison': {
        const part = this.kafka.partitions[fault.partition];
        part.push({ t: this.t, n: 0, poison: true });
        break;
      }
      case 'redisCrash': {
        this.redis.up = false;
        this.redis.downUntil = this.t + fault.downS;
        this.redis.replicaWarm = this.redis.warm;
        this.log('FATAL', 'redis', 'redis-0', 'Out Of Memory allocating 16384 bytes! (maxmemory-policy noeviction)');
        this.log('WARN', 'k8s', 'kubelet', `pod redis-0 OOMKilled (limit 4Gi), restarting`);
        break;
      }
      case 'dbFailover': {
        this.dbs.pgPrimary.downUntil = this.t + fault.downS;
        this.log('ERROR', 'pgPrimary', 'patroni', 'leader lock lost: pg-primary-0 demoted, election in progress');
        break;
      }
      case 'trafficSpike':
      case 'latency':
      case 'errors':
      case 'outage':
      case 'slowQueries':
        this.faults.push({ id: this.nextId++, fault, start: this.t, until });
        if (fault.kind === 'outage' && fault.target === 'kafka') {
          this.log('ERROR', 'kafka', 'kafka-1', 'broker shut down: controller unreachable, ISR shrinking for order-events');
        }
        break;
    }
    this.event('fault', manual ? `Chaos: ${title}` : title, 'critical', undefined, 'target' in fault ? (fault.target as NodeId) : undefined);
  }

  private expireFaults(): void {
    const expired = this.faults.filter((f) => f.until <= this.t);
    if (!expired.length) return;
    this.faults = this.faults.filter((f) => f.until > this.t);
    for (const f of expired) this.event('resolve', `${describeFault(f.fault)} ended`, 'good');
  }

  nodeFault(id: NodeId): { latencyMs: number; errorRate: number; down: boolean } {
    let latencyMs = 0;
    let ok = 1;
    let down = false;
    for (const f of this.faults) {
      const fault = f.fault;
      if (!('target' in fault) || fault.target !== id) continue;
      if (fault.kind === 'latency') latencyMs += fault.ms;
      else if (fault.kind === 'errors') ok *= 1 - fault.rate;
      else if (fault.kind === 'outage') down = true;
    }
    return { latencyMs, errorRate: 1 - ok, down };
  }

  slowQueryFactor(): number {
    let f = 1;
    for (const a of this.faults) if (a.fault.kind === 'slowQueries') f *= a.fault.factor;
    return f;
  }

  trafficMultiplier(): number {
    let m = 1;
    for (const a of this.faults) {
      if (a.fault.kind !== 'trafficSpike') continue;
      const ramp = a.fault.rampS > 0 ? clamp01((this.t - a.start) / a.fault.rampS) : 1;
      m *= 1 + (a.fault.factor - 1) * ramp;
    }
    return m;
  }

  /* ---------------------------------------------------------------- */
  /* Infra + pods (once per tick)                                      */
  /* ---------------------------------------------------------------- */

  private updateInfra(): void {
    // Redis restart after a crash comes back cold (persistence disabled).
    if (!this.redis.up && this.redis.downUntil >= 0 && this.t >= this.redis.downUntil) {
      this.redis.up = true;
      this.redis.warm = 0;
      this.redis.downUntil = -1;
      this.event('k8s', 'redis-0 restarted with an empty dataset', 'warn', 'Cache hit ratio drops to 0% until keys are repopulated', 'redis');
      this.log('WARN', 'redis', 'redis-0', 'Ready to accept connections tcp (0 keys loaded, persistence disabled)');
    }
    const primary = this.dbs.pgPrimary;
    if (primary.downUntil >= 0 && this.t === primary.downUntil) {
      this.event('k8s', 'pg-primary is accepting connections again', 'good', undefined, 'pgPrimary');
      this.log('INFO', 'pgPrimary', 'patroni', 'new leader pg-standby-1 is accepting read-write connections');
    }
    const replica = this.dbs.pgReplica;
    if (replica.replicaReadyAt >= 0 && this.t === replica.replicaReadyAt) {
      replica.replicas++;
      this.event('k8s', `Read replica pg-replica-${replica.replicas - 1} is serving traffic`, 'good', undefined, 'pgReplica');
      this.log('INFO', 'pgReplica', 'pgpool', `pg-replica-${replica.replicas - 1} added to the read pool (streaming, lag 0 bytes)`);
    }
    if (this.pgbouncer.state === 'rolling' && this.t >= this.pgbouncer.readyAt) {
      this.pgbouncer.state = 'on';
      this.event('k8s', 'PgBouncer is pooling connections to pg-primary', 'good', `Transaction pooling, ${PGBOUNCER_SERVER_CONNS} server connections`, 'pgPrimary');
      this.log('INFO', 'pgPrimary', 'pgbouncer', `listening on 6432, pool_mode=transaction, server connections capped at ${PGBOUNCER_SERVER_CONNS}`);
    }
    // A promoted Redis replica re-syncs a new replica in the background.
    if (!this.redis.failoverAvailable && this.redis.up) {
      this.redis.replicaWarm = Math.min(this.redis.warm, this.redis.replicaWarm + 0.02);
      if (this.redis.replicaWarm >= 0.9 && this.redis.warm >= 0.9) this.redis.failoverAvailable = true;
    }
  }

  private updatePods(): void {
    for (const id of SERVICES) {
      const rt = this.services[id];
      const spec = SERVICE_SPECS[id];

      for (const pod of rt.pods) {
        if (pod.status === 'starting' && this.t >= pod.readyAt) {
          pod.status = 'ready';
        } else if (pod.status === 'crashed' && this.t >= pod.restartAt) {
          pod.status = 'starting';
          pod.readyAt = this.t + spec.startupS;
          pod.memMb = spec.baseMemMb;
        } else if (pod.status === 'ready') {
          const v = rt.versions[pod.version];
          if (v.leakMbPerS > 0) {
            pod.memMb += v.leakMbPerS * this.rng.range(0.8, 1.2);
            if (pod.memMb > spec.memLimitMb) this.crashPod(rt, pod, 'OOMKilled');
          }
        }
      }
      rt.pods = rt.pods.filter((p) => !(p.status === 'terminating' && this.t >= p.terminateAt));

      this.stepRollout(rt);
      if (id !== 'notifier') this.stepHpa(rt);
      else this.stepKeda(rt);

      // ReplicaSet reconcile.
      const live = rt.pods.filter((p) => p.status !== 'terminating');
      if (live.length < rt.desired) {
        for (let i = live.length; i < rt.desired; i++) {
          const pod = this.newPod(rt, rt.targetVersion);
          rt.pods.push(pod);
          if (this.throttle(`create:${id}`, 5)) this.log('INFO', 'k8s', 'replicaset-controller', `created pod ${pod.name}`);
        }
      } else if (live.length > rt.desired) {
        const order = [...live].sort((a, b) => podDeletionCost(a) - podDeletionCost(b));
        for (let i = 0; i < live.length - rt.desired; i++) {
          order[i].status = 'terminating';
          order[i].terminateAt = this.t + 2;
        }
      }
    }
  }

  crashPod(rt: ServiceRuntime, pod: Pod, reason: 'OOMKilled' | 'Error'): void {
    pod.status = 'crashed';
    pod.restarts++;
    pod.lastReason = reason;
    const backoff = CRASH_BACKOFF_S[Math.min(pod.restarts - 1, CRASH_BACKOFF_S.length - 1)];
    pod.restartAt = this.t + backoff;
    const spec = SERVICE_SPECS[rt.id];
    if (reason === 'OOMKilled') {
      this.log('ERROR', 'k8s', 'kubelet', `pod ${pod.name} OOMKilled (memory ${Math.round(pod.memMb)}Mi > limit ${spec.memLimitMb}Mi), restart #${pod.restarts}`);
      this.event('k8s', `${pod.name} OOMKilled`, 'critical', `Restart #${pod.restarts}, back-off ${backoff}s`, rt.id);
    } else {
      this.event('k8s', `${pod.name} crashed`, 'critical', `Restart #${pod.restarts}, CrashLoopBackOff ${backoff}s`, rt.id);
    }
    if (pod.restarts >= 3 && this.throttle(`crashloop:${pod.name}`, 30)) {
      this.log('WARN', 'k8s', 'kubelet', `Back-off restarting failed container in pod ${pod.name} (CrashLoopBackOff, ${backoff}s)`);
    }
  }

  private stepRollout(rt: ServiceRuntime): void {
    const r = rt.rollout;
    if (!r || this.t < r.nextAt) return;
    const label = NODE_META[rt.id].label;
    const stale = (p: Pod) => p.status !== 'terminating' && (p.version !== r.to || (r.reason === 'restart' && p.createdAt < r.startedAt));

    if (r.canary === 'analysing') {
      const canaries = rt.pods.filter((p) => p.version === r.to && p.status !== 'terminating');
      if (canaries.length === 0) {
        this.replaceOne(rt, stale, r.to);
        r.nextAt = this.t + 1;
        return;
      }
      const canary = canaries[0];
      if (r.canaryStart < 0 && canary.status === 'ready') r.canaryStart = this.t;
      if (r.canaryStart >= 0 && (this.t - r.canaryStart >= CANARY_ANALYSIS_S || canary.status === 'crashed')) {
        const stableV = rt.versions[r.from];
        const canaryV = rt.versions[r.to];
        const failed = canary.status === 'crashed' || canary.restarts > 0 || canaryV.errorRate > stableV.errorRate + 0.02 || canaryV.latencyMs > 150;
        if (failed) {
          const observed = (canaryV.errorRate * 100).toFixed(1);
          this.event('deploy', `Canary analysis failed for ${label} ${r.to}`, 'good', `Error rate ${observed}% vs baseline ${(stableV.errorRate * 100).toFixed(2)}%: automatic rollback`, rt.id);
          this.log('WARN', 'deploy', 'argo-rollouts', `AnalysisRun failed: http_5xx_ratio=${observed}% > threshold; aborting rollout ${label} ${r.to}`);
          rt.targetVersion = r.from;
          rt.rollout = { to: r.from, from: r.to, reason: 'rollback', startedAt: this.t, nextAt: this.t, intervalS: 2, canary: 'none', canaryStart: 0 };
        } else {
          r.canary = 'passed';
          this.log('INFO', 'deploy', 'argo-rollouts', `AnalysisRun passed for ${label} ${r.to}: promoting`);
        }
      }
      r.nextAt = this.t + 1;
      return;
    }

    // maxUnavailable=1 / maxSurge=1: wait for the previous replacement to become ready.
    const surging = rt.pods.some((p) => p.status === 'starting' && p.version === r.to && p.createdAt >= r.startedAt);
    if (surging) {
      r.nextAt = this.t + 1;
      return;
    }
    const remaining = rt.pods.filter(stale);
    if (remaining.length === 0) {
      rt.rollout = null;
      if (r.reason === 'deploy') {
        this.event('deploy', `Rollout complete: ${label} ${r.to}`, 'info', undefined, rt.id);
        this.log('INFO', 'deploy', 'argocd', `${label} synced and healthy at ${r.to}`);
      } else if (r.reason === 'rollback') {
        this.event('deploy', `Rollback complete: ${label} on ${r.to}`, 'good', undefined, rt.id);
        this.log('INFO', 'deploy', 'argocd', `${label} rolled back to ${r.to}`);
      } else {
        this.log('INFO', 'k8s', 'kubectl', `deployment "${label}" successfully rolled out`);
      }
      return;
    }
    this.replaceOne(rt, stale, r.to);
    const total = rt.pods.filter((p) => p.status !== 'terminating').length;
    const done = total - rt.pods.filter(stale).length;
    if (r.reason === 'deploy' && this.throttle(`rollout:${rt.id}`, 6)) this.log('INFO', 'deploy', 'argocd', `${label} rollout ${r.to}: ${done}/${total} pods updated`);
    r.nextAt = this.t + r.intervalS;
  }

  private replaceOne(rt: ServiceRuntime, stale: (p: Pod) => boolean, version: string): void {
    const candidates = rt.pods.filter(stale).sort((a, b) => podDeletionCost(a) - podDeletionCost(b));
    const victim = candidates[0];
    if (victim) {
      victim.status = 'terminating';
      victim.terminateAt = this.t + 2;
      // Dropping a pod drops its share of the queue (requests are lost on restart).
      const live = rt.pods.filter((p) => p.status === 'ready').length;
      if (live > 0) rt.queue *= 1 - 1 / (live + 1);
    }
    rt.pods.push(this.newPod(rt, version));
  }

  private stepHpa(rt: ServiceRuntime): void {
    if (!this.patterns.autoscaling) return;
    if (this.t - rt.lastHpaEval < HPA.intervalS) return;
    rt.lastHpaEval = this.t;
    const cpu = mean(rt.cpuHistory.slice(-HPA.intervalS));
    const current = rt.desired;
    const ratio = cpu / HPA.target;
    let desired = current;
    if (Math.abs(ratio - 1) > HPA.tolerance) desired = Math.ceil(current * ratio);
    desired = Math.min(desired, Math.max(current * 2, current + 4));
    desired = clamp(desired, rt.hpaMin, rt.hpaMax);
    rt.hpaDownWindow.push({ t: this.t, desired });
    rt.hpaDownWindow = rt.hpaDownWindow.filter((w) => this.t - w.t <= HPA.downWindowS);
    if (desired < current) desired = Math.max(desired, ...rt.hpaDownWindow.map((w) => w.desired));
    desired = Math.min(desired, Math.max(current, rt.hpaMax));
    if (desired !== current) {
      const label = NODE_META[rt.id].label;
      rt.desired = desired;
      this.event('k8s', `HPA scaled ${label} ${current} -> ${desired}`, 'info', `CPU ${(cpu * 100).toFixed(0)}% vs target ${HPA.target * 100}%`, rt.id);
      this.log('INFO', 'k8s', 'horizontal-pod-autoscaler', `${label}: New size: ${desired}; reason: cpu resource utilization (percentage of request) ${desired > current ? 'above' : 'below'} target (${(cpu * 100).toFixed(0)}%/${HPA.target * 100}%)`);
      if (desired === rt.hpaMax && desired > current) this.log('WARN', 'k8s', 'horizontal-pod-autoscaler', `${label}: desired replica count capped at maxReplicas=${rt.hpaMax}`);
    }
  }

  /** KEDA-style scaling of the consumer group on throughput + lag, capped at the partition count. */
  private stepKeda(rt: ServiceRuntime): void {
    if (!this.patterns.autoscaling) return;
    if (this.t - rt.lastHpaEval < HPA.intervalS) return;
    rt.lastHpaEval = this.t;
    const fresh = this.latest?.freshness;
    if (!fresh) return;
    const needed = Math.ceil((fresh.produced + fresh.lag / 60) / (KAFKA.consumerRatePerPod * 0.7));
    let desired = clamp(needed, rt.hpaMin, Math.min(rt.hpaMax, KAFKA.partitions));
    rt.hpaDownWindow.push({ t: this.t, desired });
    rt.hpaDownWindow = rt.hpaDownWindow.filter((w) => this.t - w.t <= HPA.downWindowS);
    if (desired < rt.desired) desired = Math.max(desired, ...rt.hpaDownWindow.map((w) => w.desired));
    if (desired !== rt.desired) {
      this.event('k8s', `KEDA scaled notifier-worker ${rt.desired} -> ${desired}`, 'info', `lag ${Math.round(fresh.lag)} msgs, ${fresh.produced.toFixed(0)} events/s`, 'notifier');
      this.log('INFO', 'k8s', 'keda-operator', `scaledobject/notifier: scaling ${rt.desired} -> ${desired} (kafka lag ${Math.round(fresh.lag)}, partitions ${KAFKA.partitions})`);
      rt.desired = desired;
    }
  }

  /* ---------------------------------------------------------------- */
  /* The fluid model (SUBSTEPS per tick)                               */
  /* ---------------------------------------------------------------- */

  private resetAcc(): void {
    const node = (): NodeAcc => ({ offered: 0, served: 0, ok: 0, failed: 0, shed: 0, latW: 0, latN: 0, sigmaW: 0, sat: 0, cpu: 0 });
    this.nodeAcc = Object.fromEntries(ALL_NODES.map((n) => [n, node()])) as Record<NodeId, NodeAcc>;
    const journey = (): JourneyAcc => ({ offered: 0, ok: 0, failed: 0, shed: 0, latW: 0, latN: 0, sigmaW: 0 });
    this.journeyAcc = { browse: journey(), checkout: journey() };
    for (const e of Object.values(this.edges)) {
      e.tickCalls = 0;
      e.tickFails = 0;
    }
    this.kafka.committedThisTick = 0;
  }

  timeoutS(dep: DepSpec): number {
    return (this.patterns.timeouts ? dep.timeoutMs : dep.defaultTimeoutMs) / 1000;
  }

  private poolTimeoutS(): number {
    return this.patterns.timeouts ? POOL_TIMEOUT_S.tuned : POOL_TIMEOUT_S.libraryDefault;
  }

  private depContext(): DepContext {
    const redisEdge = this.edges[edgeKey('catalog', 'redis')];
    const hit = this.redis.up ? this.cacheHit : 0;
    return {
      patterns: this.patterns,
      routeShare: this.routeShare,
      missFraction: clamp01(1 - hit * (1 - redisEdge.obsErr)),
    };
  }

  currentTraffic(): { browse: number; checkout: number; total: number } {
    const diurnal = 1 + 0.04 * Math.sin((2 * Math.PI * this.t) / 600);
    const total = TRAFFIC.baseRps * diurnal * (1 + this.trafficNoise) * this.trafficMultiplier();
    return { browse: total * (1 - TRAFFIC.checkoutShare), checkout: total * TRAFFIC.checkoutShare, total };
  }

  private substep(): void {
    this.trafficNoise = ema(this.trafficNoise, this.rng.normal() * 0.03, 0.15);
    const traffic = this.currentTraffic();
    for (const n of ALL_NODES) this.offered[n] = 0;

    // Gateway admission control (rate limits) when load shedding is on.
    let browse = traffic.browse;
    let checkout = traffic.checkout;
    let shedB = 0;
    let shedC = 0;
    if (this.patterns.loadShedding) {
      shedB = Math.max(0, browse - GATEWAY_RATE_LIMITS.browse);
      shedC = Math.max(0, checkout - GATEWAY_RATE_LIMITS.checkout);
      browse -= shedB;
      checkout -= shedC;
    }
    const admitted = browse + checkout;
    this.routeShare = admitted > 0 ? { browse: browse / admitted, checkout: checkout / admitted } : this.routeShare;
    this.offered.gateway = admitted;
    const jb = this.journeyAcc.browse;
    const jc = this.journeyAcc.checkout;
    jb.offered += traffic.browse * DT;
    jc.offered += traffic.checkout * DT;
    jb.shed += shedB * DT;
    jc.shed += shedC * DT;
    this.nodeAcc.gateway.shed += (shedB + shedC) * DT;

    for (const id of SYNC_SERVICES) this.stepService(id);
    this.stepRedis();
    this.stepDb('pgReplica');
    this.stepDb('pgPrimary');
    this.stepPsp();
    this.stepKafkaProduce();
    this.observeEdges();
  }

  private calleeView(id: NodeId): CalleeView {
    if (id === 'redis') return this.redisView;
    if (id === 'psp') return this.pspView;
    if (id === 'kafka') return this.kafkaView;
    if (id === 'pgPrimary' || id === 'pgReplica') return this.dbs[id].view;
    return this.services[id as ServiceId].view;
  }

  /**
   * One synchronous service for one sub-step. The heart of the model.
   *
   *   hold     = own time + sum over deps of (time spent waiting on that dep, incl. retries)
   *   capacity = min(slots / hold, cores / cpuTime)      <- IO-bound vs CPU-bound
   *   queue   += (offered - served) * dt, bounded (by size, or by time when shedding)
   *   latency  = queue wait + hold
   */
  private stepService(id: SyncServiceId): void {
    const spec = SERVICE_SPECS[id];
    const rt = this.services[id];
    const acc = this.nodeAcc[id];
    const ready = rt.pods.filter((p) => p.status === 'ready');
    const nReady = ready.length;
    const offered = this.offered[id];
    const fault = this.nodeFault(id);
    const ctx = this.depContext();

    let verErr = 0;
    let verLat = 0;
    for (const p of ready) {
      const v = rt.versions[p.version];
      verErr += v.errorRate;
      verLat += v.latencyMs;
    }
    if (nReady) {
      verErr /= nReady;
      verLat /= nReady;
    }
    const ownS = (spec.ownMs + verLat + fault.latencyMs) / 1000;
    const cpuS = spec.cpuMs / 1000;
    const slots = nReady * spec.concurrency;
    const est = rt.lastServed;

    let hold = ownS;
    let survive = 1;
    const plans: { dep: DepSpec; e: EdgeRuntime; demandPerReq: number; perCallFail: number; perCallHold: number; failPerReq: number }[] = [];
    rt.depSurvive = {};
    rt.poolFail = 0;

    for (const dep of DEPS[id]) {
      const e = this.edges[edgeKey(id, dep.to)];
      const share = dep.share(ctx);
      if (share <= 0) {
        plans.push({ dep, e, demandPerReq: 0, perCallFail: 0, perCallHold: 0, failPerReq: 0 });
        rt.depSurvive[dep.to] = 1;
        continue;
      }
      const f = clamp01(e.obsErr);
      const L = Math.max(e.obsLat, 0.0002);
      const loadFactor = dep.loadFactor ? dep.loadFactor(ctx) : 1;

      // Retries (per call).
      let attempts = 1;
      let callFail = f;
      let backoff = 0;
      const policy = this.patterns.retries;
      if (policy === 'naive') {
        attempts = 1 + f + f * f + f * f * f;
        callFail = f ** (RETRY.naiveRetries + 1);
      } else if (policy === 'smart') {
        const wanted = f + f * f;
        const allowed = Math.min(wanted, RETRY.smartBudget);
        attempts = 1 + allowed;
        callFail = clamp(f - allowed * (1 - f), f ** (RETRY.smartMaxRetries + 1), f);
        backoff = allowed * RETRY.smartBackoffS;
      }

      // Circuit breaker: open = fail fast, half-open = a trickle of probes.
      // Breakers live in service-to-service clients (Polly), not on gateway routes.
      let pass = 1;
      if (this.patterns.circuitBreakers && id !== 'gateway') {
        if (e.cb === 'open') pass = 0;
        else if (e.cb === 'halfOpen') pass = Math.min(1, CB.probeRps / Math.max(est * share * dep.calls, 1e-6));
      }

      // Bulkhead: cap the share of this service's slots that may wait on one dependency.
      let admit = 1;
      if (this.patterns.bulkheads && slots > 0) {
        const inflight = est * share * dep.calls * pass * (attempts * L + backoff);
        const cap = BULKHEAD_SHARE * slots;
        if (inflight > cap) admit = cap / inflight;
      }

      // Client connection pool (Npgsql Max Pool Size): throughput <= pool / query latency.
      let poolFail = 0;
      if (dep.protocol === 'sql' && spec.pool) {
        const poolCap = (nReady * spec.pool.size) / L;
        const want = est * share * dep.calls * pass * admit * attempts * loadFactor;
        if (want > poolCap && want > 0) poolFail = 1 - poolCap / want;
        rt.poolFail = Math.max(rt.poolFail, poolFail);
      }

      const through = pass * admit;
      const perCallFail = 1 - through * (1 - poolFail) * (1 - callFail);
      const perCallHold = through * ((1 - poolFail) * (attempts * L + backoff) + poolFail * this.poolTimeoutS()) + (1 - through) * 0.0005;
      // Sequential critical calls stop at the first failure: expected calls = sum of (1-p)^i.
      const seqCalls = dep.critical && dep.calls > 1 && perCallFail > 1e-6 ? (1 - (1 - perCallFail) ** dep.calls) / perCallFail : dep.calls;
      hold += share * seqCalls * perCallHold;
      // Capacity-style failures (circuit open, bulkhead, pool overflow) hit whole requests;
      // callee errors are treated as partially correlated across a request's sequential calls.
      const capacityFail = 1 - through * (1 - poolFail);
      const calleeFail = 1 - (1 - callFail) ** Math.min(dep.calls, 3);
      const failPerReq = clamp01(share * (1 - (1 - capacityFail) * (1 - calleeFail)));
      if (dep.critical) survive *= 1 - failPerReq;
      rt.depSurvive[dep.to] = 1 - failPerReq;
      plans.push({ dep, e, demandPerReq: share * seqCalls * through * (1 - poolFail) * attempts * loadFactor, perCallFail, perCallHold, failPerReq });
    }

    const down = fault.down || nReady === 0;
    const slotCap = slots / Math.max(hold, 1e-4);
    const cpuCap = (nReady * spec.coresPerPod) / cpuS;
    const capacity = down ? 0 : Math.min(slotCap, cpuCap);

    // Queue dynamics (FIFO). With load shedding the queue is bounded by time, not size.
    const maxQueue = this.patterns.loadShedding ? capacity * SHED_MAX_WAIT_S : nReady * spec.maxQueuePerPod;
    const avail = rt.queue + offered * DT;
    let servedN = Math.min(avail, capacity * DT);
    let q = avail - servedN;
    let overflow = Math.max(0, q - maxQueue);
    q -= overflow;
    if (down) {
      servedN = 0;
      overflow = avail;
      q = 0;
    }
    rt.queue = q;
    const served = servedN / DT;
    rt.lastServed = served;
    const wait = capacity > 0 ? q / capacity : 0;

    const pOwn = 1 - (1 - verErr) * (1 - fault.errorRate);
    rt.ownSurvive = 1 - pOwn;
    const pFail = 1 - (1 - pOwn) * survive;
    const latency = wait + hold;
    const sigma = 0.32 + 0.6 * (wait / Math.max(wait + hold, 1e-6));

    // Emit demand downstream.
    for (const p of plans) {
      const calls = served * p.demandPerReq;
      this.offered[p.dep.to] += calls;
      p.e.tickCalls += calls * DT;
    }

    // Callers' view of this service.
    const completions = servedN + overflow;
    rt.view = {
      latency,
      pFail: down ? 1 : pFail,
      fastFrac: completions > 0 ? overflow / completions : 0,
      sigma,
      fastLatency: 0.001,
    };

    // Accumulate tick stats.
    const failedN = overflow + servedN * pFail;
    acc.offered += offered * DT;
    acc.served += servedN;
    acc.failed += failedN;
    acc.ok += servedN * (1 - pFail);
    acc.latW += latency * servedN;
    acc.latN += servedN;
    acc.sigmaW += sigma * servedN;
    const inflight = served * hold;
    const cpu = nReady > 0 ? (served * cpuS) / (nReady * spec.coresPerPod) : 0;
    acc.sat += (slots > 0 ? Math.max(clamp01(inflight / slots), clamp01(cpu)) : down ? 1 : 0) * DT;
    acc.cpu += clamp01(cpu) * DT;

    if (id === 'gateway') this.accumulateJourneys(servedN, overflow, pOwn, wait, ownS, plans);
    if (id === 'orders') {
      // Orders whose writes committed (everything but the publish succeeded).
      const committed = servedN * (1 - pOwn) * (rt.depSurvive.inventory ?? 1) * (rt.depSurvive.payments ?? 1) * (rt.depSurvive.pgPrimary ?? 1);
      this.kafka.committedThisTick += committed;
      this.kafka.publishFailFrac = 1 - (rt.depSurvive.kafka ?? 1);
    }
  }

  private accumulateJourneys(
    servedN: number,
    overflow: number,
    pOwn: number,
    wait: number,
    ownS: number,
    plans: { dep: DepSpec; perCallHold: number; failPerReq: number }[],
  ): void {
    const share = this.routeShare;
    for (const j of ['browse', 'checkout'] as const) {
      const plan = plans.find((p) => p.dep.to === (j === 'browse' ? 'catalog' : 'orders'));
      if (!plan) continue;
      const routeShare = share[j];
      const routeFail = routeShare > 0 ? clamp01(plan.failPerReq / routeShare) : 0;
      const pFail = 1 - (1 - pOwn) * (1 - routeFail);
      const served = servedN * routeShare;
      const acc = this.journeyAcc[j];
      acc.failed += overflow * routeShare + served * pFail;
      acc.ok += served * (1 - pFail);
      const lat = wait + ownS + plan.perCallHold;
      acc.latW += lat * served;
      acc.latN += served;
      acc.sigmaW += (0.35 + 0.5 * clamp01(wait / Math.max(lat, 1e-6))) * served;
    }
  }

  private stepRedis(): void {
    const acc = this.nodeAcc.redis;
    const offered = this.offered.redis;
    const fault = this.nodeFault('redis');
    const up = this.redis.up && !fault.down;
    acc.offered += offered * DT;
    if (!up) {
      this.redisView = { latency: 0.001, pFail: 1, fastFrac: 1, sigma: 0.3, fastLatency: 0.001 };
      acc.failed += offered * DT;
      acc.sat += 0;
      return;
    }
    const latency = (REDIS.opMs + fault.latencyMs) / 1000;
    this.redisView = { latency, pFail: fault.errorRate, fastFrac: 0, sigma: 0.3, fastLatency: 0.001 };
    acc.served += offered * DT;
    acc.ok += offered * DT * (1 - fault.errorRate);
    acc.failed += offered * DT * fault.errorRate;
    acc.latW += latency * offered * DT;
    acc.latN += offered * DT;
    acc.sigmaW += 0.3 * offered * DT;
    acc.sat += clamp01(offered / 40000) * DT;
    acc.cpu += clamp01(offered / 40000) * DT;
  }

  private stepDb(id: DbId): void {
    const db = this.dbs[id];
    const spec = DB_SPECS[id];
    const acc = this.nodeAcc[id];
    const offered = this.offered[id];
    const fault = this.nodeFault(id);
    acc.offered += offered * DT;

    // Connections: every ready client pod opens its full pool (Npgsql MinPoolSize warm-up omitted).
    let clientConns = 0;
    for (const s of SERVICES) {
      const pool = SERVICE_SPECS[s].pool;
      if (pool?.db === id) clientConns += this.readyPods(s).length * pool.size;
    }
    const pooled = id === 'pgPrimary' && this.pgbouncer.state === 'on';
    const serverConns = pooled ? Math.min(clientConns, PGBOUNCER_SERVER_CONNS) : clientConns;
    db.clientConns = clientConns;
    db.serverConns = serverConns;
    db.refusedFrac = serverConns > spec.maxConnections ? 1 - spec.maxConnections / serverConns : 0;

    const down = fault.down || (db.downUntil >= 0 && this.t < db.downUntil);
    if (down) {
      db.view = { latency: 0.001, pFail: 1, fastFrac: 1, sigma: 0.3, fastLatency: 0.002 };
      db.queue = 0;
      acc.failed += offered * DT;
      acc.sat += 0;
      return;
    }

    // Each backend process costs CPU: hundreds of connections on 8 cores means contention.
    const active = Math.min(serverConns, spec.maxConnections);
    const contention = 1 + Math.max(0, active - 100) / 250;
    const slow = id === 'pgPrimary' ? this.slowQueryFactor() : 1;
    const queryS = ((spec.queryMs * slow * contention) / 1000) + fault.latencyMs / 1000;
    const cores = spec.cores * db.replicas;
    const capacity = cores / queryS;

    const accepted = offered * (1 - db.refusedFrac);
    const refused = offered - accepted;
    const avail = db.queue + accepted * DT;
    const servedN = Math.min(avail, capacity * DT);
    let q = avail - servedN;
    const maxQueue = Math.max(50, active * 4);
    const overflow = Math.max(0, q - maxQueue);
    q -= overflow;
    db.queue = q;
    const wait = q / capacity;
    const latency = wait + queryS;
    const sigma = 0.35 + 0.5 * (wait / Math.max(latency, 1e-6));
    const fastN = refused * DT + overflow;
    const completions = servedN + fastN;
    db.view = {
      latency,
      pFail: fault.errorRate,
      fastFrac: completions > 0 ? fastN / completions : 0,
      sigma,
      fastLatency: 0.003,
    };
    acc.served += servedN;
    acc.ok += servedN * (1 - fault.errorRate);
    acc.failed += servedN * fault.errorRate + fastN;
    acc.latW += latency * servedN;
    acc.latN += servedN;
    acc.sigmaW += sigma * servedN;
    const util = clamp01(servedN / DT / capacity);
    acc.sat += Math.max(util, clamp01(serverConns / spec.maxConnections)) * DT;
    acc.cpu += util * DT;
  }

  private stepPsp(): void {
    const acc = this.nodeAcc.psp;
    const offered = this.offered.psp;
    acc.offered += offered * DT;
    const fault = this.pspProvider === 'primary' ? this.nodeFault('psp') : { latencyMs: 0, errorRate: 0, down: false };
    if (fault.down) {
      this.pspView = { latency: 0.05, pFail: 1, fastFrac: 1, sigma: 0.4, fastLatency: 0.05 };
      acc.failed += offered * DT;
      return;
    }
    const base = this.pspProvider === 'primary' ? PSP.latencyMs : PSP.backupLatencyMs;
    const latency = (base + fault.latencyMs) / 1000;
    const sigma = fault.latencyMs > 0 ? 0.55 : 0.4;
    this.pspView = { latency, pFail: Math.max(0.0005, fault.errorRate), fastFrac: 0, sigma, fastLatency: 0.05 };
    acc.served += offered * DT;
    acc.ok += offered * DT * (1 - this.pspView.pFail);
    acc.failed += offered * DT * this.pspView.pFail;
    acc.latW += latency * offered * DT;
    acc.latN += offered * DT;
    acc.sigmaW += sigma * offered * DT;
  }

  private stepKafkaProduce(): void {
    const acc = this.nodeAcc.kafka;
    const offered = this.offered.kafka;
    const fault = this.nodeFault('kafka');
    acc.offered += offered * DT;
    if (fault.down) {
      // A producer with no reachable broker blocks for max.block.ms (60s) before failing.
      this.kafkaView = { latency: 60, pFail: 1, fastFrac: 1, sigma: 0.1, fastLatency: 60 };
      acc.failed += offered * DT;
      return;
    }
    const latency = (KAFKA.produceMs + fault.latencyMs) / 1000;
    this.kafkaView = { latency, pFail: fault.errorRate, fastFrac: 0, sigma: 0.3, fastLatency: 0.001 };
    acc.served += offered * DT;
    acc.ok += offered * DT;
    acc.latW += latency * offered * DT;
    acc.latN += offered * DT;
    acc.sigmaW += 0.3 * offered * DT;
  }

  /**
   * Update every caller's view of its dependencies from the callee's latest state.
   * A caller with timeout T sees: fast rejections, plus slow calls cut off at T.
   */
  private observeEdges(): void {
    for (const e of Object.values(this.edges)) {
      const v = this.calleeView(e.to);
      const T = this.timeoutS(e.dep);
      const slow = 1 - v.fastFrac;
      const tFrac = lognormalTail(v.latency, v.sigma, T);
      const fastTimeout = v.fastLatency > T ? 1 : 0;
      const errNow = v.fastFrac + slow * (1 - (1 - tFrac) * (1 - v.pFail));
      const latNow = v.fastFrac * Math.min(v.fastLatency, T) + slow * lognormalCappedMean(v.latency, v.sigma, T);
      e.obsErr = ema(e.obsErr, clamp01(finite(errNow, 1)), 0.6);
      e.obsLat = ema(e.obsLat, Math.max(finite(latNow, T), 0.0001), 0.6);
      e.timeoutRate = ema(e.timeoutRate, slow * tFrac + v.fastFrac * fastTimeout, 0.6);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Per-tick bookkeeping                                              */
  /* ---------------------------------------------------------------- */

  private finalize(): TickSample {
    const nodes = {} as Record<NodeId, NodeSample>;
    for (const id of ALL_NODES) nodes[id] = this.nodeSample(id);

    const edges: Record<string, EdgeSample> = {};
    for (const e of Object.values(this.edges)) {
      const calls = e.tickCalls;
      e.tickFails = calls * e.obsErr;
      e.sample = { rps: calls, errRate: e.obsErr, latency: e.obsLat * 1000, timeoutRate: e.timeoutRate, cb: e.cb };
      edges[e.key] = e.sample;
    }

    const journeys = {
      browse: this.journeySample('browse'),
      checkout: this.journeySample('checkout'),
    };
    const traffic = this.journeyAcc.browse.offered + this.journeyAcc.checkout.offered;
    edges['users>gateway'] = {
      rps: traffic,
      errRate: (journeys.browse.failed + journeys.checkout.failed) / Math.max(1, journeys.browse.ok + journeys.browse.failed + journeys.checkout.ok + journeys.checkout.failed),
      latency: 0,
      timeoutRate: 0,
      cb: 'closed',
    };

    // Error budget: 30-day window at 99.9% = 2,592 seconds of full outage.
    const done = journeys.browse.ok + journeys.browse.failed + journeys.checkout.ok + journeys.checkout.failed;
    const bad = journeys.browse.failed + journeys.checkout.failed;
    const badFrac = done > 0 ? bad / done : 0;
    const budgetSeconds = 30 * 86400 * (1 - SLO.browse.availability);
    this.totals.budgetPct += (badFrac / budgetSeconds) * 100;
    const revenueLost = (journeys.checkout.failed + journeys.checkout.shed) * TRAFFIC.avgOrderValue;
    this.totals.revenueLost += revenueLost;
    this.totals.failed += bad;
    this.totals.shed += journeys.browse.shed + journeys.checkout.shed;
    this.totals.ok += journeys.browse.ok + journeys.checkout.ok;

    for (const id of SERVICES) {
      const rt = this.services[id];
      rt.cpuHistory.push(nodes[id].cpu);
      if (rt.cpuHistory.length > 60) rt.cpuHistory.shift();
    }

    return {
      t: this.t,
      traffic,
      journeys,
      freshness: this.freshnessSample(),
      nodes,
      edges,
      budgetPct: this.totals.budgetPct,
      revenueLost,
      cacheHit: this.redis.up ? this.cacheHit : 0,
    };
  }

  private nodeSample(id: NodeId): NodeSample {
    const acc = this.nodeAcc[id];
    const done = acc.ok + acc.failed;
    const errRate = done > 0 ? acc.failed / done : 0;
    const latency = acc.latN > 0 ? acc.latW / acc.latN : 0;
    const sigma = acc.latN > 0 ? acc.sigmaW / acc.latN : 0.35;
    let ready: number;
    let total: number;
    let crashed = 0;
    let queue = 0;
    if (id in this.services) {
      const rt = this.services[id as ServiceId];
      ready = rt.pods.filter((p) => p.status === 'ready').length;
      total = rt.pods.filter((p) => p.status !== 'terminating').length;
      crashed = rt.pods.filter((p) => p.status === 'crashed').length;
      queue = rt.queue;
    } else if (id === 'pgPrimary' || id === 'pgReplica') {
      const db = this.dbs[id];
      ready = this.t < db.downUntil ? 0 : db.replicas;
      total = db.replicas;
      queue = db.queue;
    } else if (id === 'redis') {
      ready = this.redis.up ? 2 : 1;
      total = 2;
    } else if (id === 'kafka') {
      ready = this.nodeFault('kafka').down ? 0 : 3;
      total = 3;
      queue = this.kafka.partitions.reduce((s, p) => s + p.reduce((a, c) => a + c.n, 0), 0);
    } else {
      ready = 1;
      total = 1;
    }
    const saturation = acc.sat;
    const sample: NodeSample = {
      rps: acc.offered,
      ok: acc.ok,
      failed: acc.failed,
      shed: acc.shed,
      errRate,
      latency: latency * 1000,
      p50: lognormalQuantile(latency, sigma, Z_P50) * 1000,
      p99: lognormalQuantile(latency, sigma, Z_P99) * 1000,
      saturation,
      cpu: acc.cpu,
      queue,
      ready,
      total,
      health: 'ok',
    };
    sample.health = classifyHealth(id, sample, crashed, this);
    return sample;
  }

  private journeySample(j: JourneyId): JourneySample {
    const acc = this.journeyAcc[j];
    const done = acc.ok + acc.failed;
    const errRate = done > 0 ? acc.failed / done : 0;
    const lat = acc.latN > 0 ? acc.latW / acc.latN : 0;
    const sigma = acc.latN > 0 ? acc.sigmaW / acc.latN : 0.35;
    const dep = DEPS.gateway.find((d) => d.to === (j === 'browse' ? 'catalog' : 'orders'))!;
    const cap = this.timeoutS(dep) * (this.patterns.retries === 'naive' ? 1 + RETRY.naiveRetries : 1) + 0.05;
    const p50 = Math.min(lognormalQuantile(lat, sigma, Z_P50), cap) * 1000;
    const p99 = Math.min(lognormalQuantile(lat, sigma, Z_P99), cap) * 1000;
    const slo = SLO[j];
    return {
      offered: acc.offered,
      ok: acc.ok,
      failed: acc.failed,
      shed: acc.shed,
      errRate,
      p50,
      p99,
      sloOk: errRate <= 0.01 && p99 <= slo.p99Ms,
    };
  }

  private freshnessSample(): FreshnessSample {
    const k = this.kafka;
    const partitionLag = k.partitions.map((p) => p.reduce((s, c) => s + c.n, 0));
    let maxAge = 0;
    for (const p of k.partitions) {
      const head = p.find((c) => c.n > 0.5 || c.poison);
      if (head) maxAge = Math.max(maxAge, this.t - head.t);
    }
    return {
      produced: k.produced,
      consumed: k.consumed,
      lag: partitionLag.reduce((a, b) => a + b, 0),
      maxAgeS: maxAge,
      partitionLag,
      outboxBacklog: k.outboxBacklog,
      sloOk: maxAge <= SLO.freshness.maxAgeS,
    };
  }

  private updateCircuitBreakers(): void {
    for (const e of Object.values(this.edges)) {
      if (!this.patterns.circuitBreakers || e.from === 'gateway') {
        if (e.cb !== 'closed') {
          e.cb = 'closed';
          e.cbWindow = [];
        }
        continue;
      }
      e.cbWindow.push({ calls: e.tickCalls, fails: e.tickCalls * e.obsErr });
      if (e.cbWindow.length > CB.windowS) e.cbWindow.shift();
      const from = NODE_META[e.from].label;
      const to = NODE_META[e.to].label;
      if (e.cb === 'closed') {
        const calls = e.cbWindow.reduce((s, w) => s + w.calls, 0);
        const fails = e.cbWindow.reduce((s, w) => s + w.fails, 0);
        if (calls >= CB.minCalls && fails / calls >= CB.failureRatio) {
          e.cb = 'open';
          e.cbSince = this.t;
          this.event('circuit', `Circuit opened: ${from} -> ${to}`, 'warn', `Failure ratio ${((fails / calls) * 100).toFixed(0)}% over ${CB.windowS}s`, e.from);
          this.log('WARN', e.from, this.podName(e.from), `Polly: circuit breaker '${to}' transitioned Closed -> Open (failure ratio ${((fails / calls) * 100).toFixed(0)}%, break ${CB.breakS}s)`);
        }
      } else if (e.cb === 'open') {
        if (this.t - e.cbSince >= CB.breakS) {
          e.cb = 'halfOpen';
          e.cbSince = this.t;
          this.log('INFO', e.from, this.podName(e.from), `Polly: circuit breaker '${to}' Open -> HalfOpen (probing)`);
        }
      } else if (this.t - e.cbSince >= CB.halfOpenS) {
        if (e.obsErr < CB.closeBelow) {
          e.cb = 'closed';
          e.cbWindow = [];
          this.event('circuit', `Circuit closed: ${from} -> ${to}`, 'good', undefined, e.from);
          this.log('INFO', e.from, this.podName(e.from), `Polly: circuit breaker '${to}' HalfOpen -> Closed`);
        } else {
          e.cb = 'open';
          e.cbSince = this.t;
          this.log('WARN', e.from, this.podName(e.from), `Polly: circuit breaker '${to}' HalfOpen -> Open (probe failed: ${(e.obsErr * 100).toFixed(0)}% errors)`);
        }
      }
    }
  }

  private updateCache(): void {
    const r = this.redis;
    if (!r.up) {
      this.cacheHit = 0;
      return;
    }
    // Keys are only (re)populated by successful reads of the database.
    const catalog = this.services.catalog;
    const ctx = this.depContext();
    const succMiss = catalog.lastServed * ctx.missFraction * (catalog.depSurvive.pgReplica ?? 1);
    r.warm = clamp01(r.warm + (succMiss / CACHE_WARM_REF) * (1 - r.warm));
    // Hot keys fill first, so hit ratio rises faster than the share of keys cached.
    this.cacheHit = REDIS.maxHitRatio * Math.pow(r.warm, 0.7);
  }

  /* ---------------------------------------------------------------- */
  /* Kafka (once per tick)                                             */
  /* ---------------------------------------------------------------- */

  private kafkaStep(sample: TickSample): void {
    const k = this.kafka;
    const kafkaDown = this.nodeFault('kafka').down;
    const committed = k.committedThisTick;
    let events: number;
    if (this.patterns.outbox) {
      k.outboxBacklog += committed;
      const publish = kafkaDown ? 0 : Math.min(k.outboxBacklog, 600);
      k.outboxBacklog -= publish;
      events = publish;
    } else {
      events = committed * (1 - k.publishFailFrac);
      const lost = committed * k.publishFailFrac;
      if (lost > 0.5) {
        k.lostEvents += lost;
        if (this.throttle('dualwrite', 6)) {
          this.log('ERROR', 'orders', this.podName('orders'), `order committed but OrderPlaced publish failed: event lost (dual write, no outbox). lost so far: ${Math.round(k.lostEvents)}`, this.traceId());
        }
      }
    }
    k.produced = events;
    for (let p = 0; p < KAFKA.partitions; p++) {
      const n = (events / KAFKA.partitions) * (1 + 0.1 * Math.sin(p * 1.7 + this.t / 9));
      if (n > 0) k.partitions[p].push({ t: this.t, n });
    }

    // Consumer group membership: ready notifier pods.
    const members = this.services.notifier.pods
      .filter((p) => p.status === 'ready')
      .map((p) => p.name)
      .sort();
    if (members.join(',') !== k.members.join(',')) {
      const hadMembers = k.members.length > 0;
      k.members = members;
      k.assignment = {};
      members.forEach((m) => (k.assignment[m] = []));
      for (let p = 0; p < KAFKA.partitions; p++) {
        if (members.length) k.assignment[members[p % members.length]].push(p);
      }
      if (hadMembers || members.length) {
        k.rebalanceUntil = this.t + KAFKA.rebalanceS;
        if (this.throttle('rebalance', 3)) {
          this.log('INFO', 'notifier', 'kafka-consumer', `consumer group 'notifier' rebalancing: ${members.length} member(s), generation ${this.t}`);
        }
      }
    }

    let consumed = 0;
    if (!kafkaDown && this.t >= k.rebalanceUntil) {
      for (const member of members) {
        const pod = this.services.notifier.pods.find((p) => p.name === member);
        if (!pod || pod.status !== 'ready') continue;
        const parts = k.assignment[member] ?? [];
        let budget = KAFKA.consumerRatePerPod;
        let crashed = false;
        const perPart = parts.length ? budget / parts.length : 0;
        for (const p of parts) {
          let allowance = perPart;
          const queue = k.partitions[p];
          while (allowance > 1e-6 && queue.length) {
            const head = queue[0];
            if (head.poison) {
              if (this.patterns.dlq) {
                k.poisonAttempts[p]++;
                if (k.poisonAttempts[p] >= 3) {
                  queue.shift();
                  k.poisonAttempts[p] = 0;
                  k.dlqCount++;
                  this.event('system', `Poison message moved to order-events.DLQ (partition ${p})`, 'good', undefined, 'notifier');
                  this.log('WARN', 'notifier', member, `message order-events[${p}] failed 3 attempts: published to order-events.DLQ and committed offset`);
                }
                // The partition is blocked on this message until it is skipped, dead-lettered or fixed.
              } else {
                this.log('FATAL', 'notifier', member, `Unhandled exception processing order-events[${p}]: System.Text.Json.JsonException: The JSON value could not be converted to System.Decimal. Path: $.total | LineNumber: 0 | BytePositionInLine: 214.`);
                this.crashPod(this.services.notifier, pod, 'Error');
                crashed = true;
              }
              break;
            }
            const take = Math.min(head.n, allowance);
            head.n -= take;
            allowance -= take;
            budget -= take;
            consumed += take;
            if (head.n <= 1e-6) queue.shift();
          }
          if (crashed) break;
        }
      }
    }
    k.consumed = consumed;
    // Keep the freshness sample in this tick consistent with what just happened.
    sample.freshness = this.freshnessSample();
    sample.nodes.notifier = {
      ...sample.nodes.notifier,
      rps: consumed,
      ok: consumed,
      saturation: members.length ? clamp01(consumed / (members.length * KAFKA.consumerRatePerPod)) : 1,
      cpu: members.length ? clamp01(consumed / (members.length * KAFKA.consumerRatePerPod)) : 0,
      queue: sample.freshness.lag,
    };
    sample.nodes.notifier.health = classifyHealth(
      'notifier',
      sample.nodes.notifier,
      this.services.notifier.pods.filter((p) => p.status === 'crashed').length,
      this,
    );
    sample.nodes.kafka = { ...sample.nodes.kafka, rps: events, ok: events, queue: sample.freshness.lag };
    sample.nodes.kafka.health = classifyHealth('kafka', sample.nodes.kafka, 0, this);
    sample.edges[edgeKey('kafka', 'notifier')] = {
      rps: consumed,
      errRate: 0,
      latency: sample.freshness.maxAgeS * 1000,
      timeoutRate: 0,
      cb: 'closed',
    };
  }

  /* ---------------------------------------------------------------- */
  /* Incident state machine                                            */
  /* ---------------------------------------------------------------- */

  private updateIncident(sample: TickSample): void {
    const inc = this.incident;
    if (!inc || inc.phase === 'mitigated' || inc.phase === 'failed') return;
    const started = this.t >= inc.triggerAt;
    if (!started) return;

    const j = sample.journeys;
    inc.impact.failed += j.browse.failed + j.checkout.failed;
    inc.impact.shed += j.browse.shed + j.checkout.shed;
    inc.impact.revenueLost += sample.revenueLost;
    inc.impact.budgetPct = this.totals.budgetPct - (this.history[Math.max(0, this.history.length - 1 - (this.t - inc.triggerAt))]?.budgetPct ?? 0);
    inc.impact.worstBrowseAvail = Math.min(inc.impact.worstBrowseAvail, 1 - j.browse.errRate);
    inc.impact.worstCheckoutAvail = Math.min(inc.impact.worstCheckoutAvail, 1 - j.checkout.errRate);

    if (inc.pagedAt === null) {
      const firing = Object.values(this.alerts).find((a) => a.severity === 'page' && a.state === 'firing');
      if (firing) {
        inc.pagedAt = this.t;
        inc.pageAlert = firing.id;
        inc.phase = 'paged';
        this.event('alert', `PAGE: ${firing.name}`, 'critical', firing.summary);
      }
    }

    const green = j.browse.sloOk && j.checkout.sloOk && sample.freshness.sloOk;
    inc.greenStreak = green ? inc.greenStreak + 1 : 0;
    const elapsed = this.t - inc.triggerAt;
    if (inc.pagedAt !== null && inc.greenStreak >= 30) {
      inc.phase = 'mitigated';
      inc.mitigatedAt = this.t - 29;
      inc.endedAt = this.t;
      this.event('resolve', 'Incident mitigated: all SLOs green for 30s', 'good');
    } else if (inc.pagedAt === null && elapsed >= 150 && inc.greenStreak >= 60) {
      // The responder prevented the page entirely (or the system absorbed the fault).
      inc.phase = 'mitigated';
      inc.mitigatedAt = this.t - 59;
      inc.endedAt = this.t;
      this.event('resolve', 'Incident averted: SLOs never breached', 'good');
    } else if (elapsed >= inc.scenario.maxDurationS) {
      inc.phase = 'failed';
      inc.failedAt = this.t;
      inc.endedAt = this.t;
      this.event('system', 'Escalated: incident exceeded the response window', 'critical', 'The incident commander has taken over.');
    }
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function podDeletionCost(p: Pod): number {
  // Kubernetes prefers deleting pods that are not ready / newest first.
  const rank = p.status === 'crashed' ? 0 : p.status === 'starting' ? 1 : 2;
  return rank * 1e6 - p.createdAt;
}

function classifyHealth(id: NodeId, s: NodeSample, crashed: number, sim: Simulation): Health {
  if (id === 'redis' && !sim.redis.up) return 'down';
  if ((id === 'pgPrimary' || id === 'pgReplica') && s.ready === 0) return 'down';
  if (id === 'kafka' && s.ready === 0) return 'down';
  if (id in SERVICE_SPECS && s.ready === 0) return 'down';
  if (id === 'psp' && sim.pspProvider === 'primary') {
    const f = sim.nodeFault('psp');
    if (f.down) return 'down';
    if (f.latencyMs > 1000) return 'critical';
  }
  if (id === 'notifier') {
    const fresh = sim.history.length ? sim.history[sim.history.length - 1].freshness : null;
    if (crashed > 0 && crashed >= s.total / 2) return 'critical';
    if (crashed > 0 || (fresh && fresh.maxAgeS > 60)) return 'warn';
    return 'ok';
  }
  if (id === 'redis' && sim.cacheHit < 0.5) return 'warn';
  if (s.errRate > 0.1 || s.saturation >= 0.97) return 'critical';
  if (s.errRate > 0.01 || s.saturation > 0.85 || crashed > 0) return 'warn';
  return 'ok';
}

export function describeFault(f: Fault): string {
  switch (f.kind) {
    case 'latency':
      return `+${f.ms.toLocaleString()}ms latency on ${NODE_META[f.target].label}`;
    case 'errors':
      return `${Math.round(f.rate * 100)}% errors on ${NODE_META[f.target].label}`;
    case 'outage':
      return `${NODE_META[f.target].label} outage`;
    case 'slowQueries':
      return `pg-primary queries ${f.factor}x slower`;
    case 'trafficSpike':
      return `Traffic spike x${f.factor}`;
    case 'killPods':
      return `Killed ${Math.round(f.fraction * 100)}% of ${NODE_META[f.target].label} pods`;
    case 'deploy':
      return `Deploy ${NODE_META[f.target].label} ${f.version.name}`;
    case 'poison':
      return `Malformed event on order-events partition ${f.partition}`;
    case 'redisCrash':
      return 'redis-0 crashed';
    case 'dbFailover':
      return 'pg-primary failover';
  }
}

export function describeCommand(c: Command): string {
  switch (c.type) {
    case 'setPattern':
      return `${PATTERN_LABELS[c.key]}: ${typeof c.value === 'boolean' ? (c.value ? 'on' : 'off') : c.value}`;
    case 'scale':
      return `Scale ${NODE_META[c.target].label} ${c.delta > 0 ? '+' : ''}${c.delta}`;
    case 'restart':
      return `Rolling restart ${NODE_META[c.target].label}`;
    case 'rollback':
      return `Roll back ${NODE_META[c.target].label}`;
    case 'failoverDb':
      return 'Fail over pg-primary to standby';
    case 'failoverRedis':
      return 'Promote Redis replica';
    case 'addReadReplica':
      return 'Add a Postgres read replica';
    case 'deployPgBouncer':
      return 'Deploy PgBouncer in front of pg-primary';
    case 'failoverPsp':
      return 'Switch payment provider';
    case 'skipPoison':
      return 'Skip poison message (reset consumer offset)';
    case 'inject':
      return `Inject: ${describeFault(c.fault)}`;
    case 'clearFaults':
      return 'Clear all injected faults';
    case 'ack':
      return 'Acknowledge page';
    case 'hint':
      return 'Hint';
  }
}

export const PATTERN_LABELS: Record<keyof Patterns, string> = {
  timeouts: 'Timeouts',
  retries: 'Retries',
  circuitBreakers: 'Circuit breakers',
  bulkheads: 'Bulkheads',
  loadShedding: 'Load shedding',
  autoscaling: 'Autoscaling (HPA)',
  canary: 'Canary deploys',
  coalescing: 'Request coalescing',
  outbox: 'Transactional outbox',
  dlq: 'Dead-letter queue',
};
