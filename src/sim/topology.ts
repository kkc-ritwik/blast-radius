/**
 * The simulated system: an e-commerce backend with 11 components.
 *
 *   users -> gateway -> catalog  -> redis
 *                               \-> pg-replica        (cache misses: ~10 queries per page)
 *                    -> orders   -> inventory -> pg-primary
 *                                -> payments  -> psp  (third-party payment provider)
 *                                -> pg-primary        (order rows + outbox)
 *                                -> kafka -> notifier (order confirmations)
 *
 * Numbers are chosen so the normal state is healthy but not over-provisioned
 * (services run at 25-45% CPU), which is what makes the failure modes realistic.
 */
import type { DbId, NodeId, NodeKind, Patterns, ServiceId, SyncServiceId, VersionSpec } from './types';

export interface NodeMeta {
  id: NodeId;
  label: string;
  tech: string;
  kind: NodeKind;
  description: string;
}

export const NODE_META: Record<NodeId, NodeMeta> = {
  gateway: {
    id: 'gateway',
    label: 'api-gateway',
    tech: 'YARP · .NET 9',
    kind: 'gateway',
    description: 'Edge proxy. Routes browse traffic to catalog and checkout traffic to orders. Owns rate limits.',
  },
  catalog: {
    id: 'catalog',
    label: 'catalog-api',
    tech: 'ASP.NET Core 9',
    kind: 'service',
    description: 'Product pages. Reads through Redis; a cache miss costs ~10 queries on the read replica.',
  },
  orders: {
    id: 'orders',
    label: 'orders-api',
    tech: 'ASP.NET Core 9',
    kind: 'service',
    description: 'Checkout orchestrator: reserves stock, charges the card, writes the order, emits OrderPlaced.',
  },
  payments: {
    id: 'payments',
    label: 'payments-api',
    tech: 'ASP.NET Core 9',
    kind: 'service',
    description: 'Wraps the third-party payment provider (PSP).',
  },
  inventory: {
    id: 'inventory',
    label: 'inventory-api',
    tech: 'Spring Boot 3',
    kind: 'service',
    description: 'Stock reservations on the primary database.',
  },
  notifier: {
    id: 'notifier',
    label: 'notifier-worker',
    tech: '.NET Worker',
    kind: 'worker',
    description: 'Kafka consumer group that sends order confirmations.',
  },
  redis: {
    id: 'redis',
    label: 'redis',
    tech: 'Redis 7 · primary + replica',
    kind: 'cache',
    description: 'Read-through cache for catalog. Normally ~95% hit ratio.',
  },
  pgPrimary: {
    id: 'pgPrimary',
    label: 'pg-primary',
    tech: 'PostgreSQL 16',
    kind: 'database',
    description: 'Writes: orders, stock, outbox. max_connections=200.',
  },
  pgReplica: {
    id: 'pgReplica',
    label: 'pg-replica',
    tech: 'PostgreSQL 16 · read replica',
    kind: 'database',
    description: 'Serves catalog reads on cache misses.',
  },
  kafka: {
    id: 'kafka',
    label: 'kafka',
    tech: 'topic order-events · 6 partitions',
    kind: 'queue',
    description: 'Event log between checkout and asynchronous consumers.',
  },
  psp: {
    id: 'psp',
    label: 'payment-provider',
    tech: 'External · HTTPS',
    kind: 'external',
    description: 'Third-party card processor. You do not control it. A backup provider is contracted.',
  },
};

export const SYNC_SERVICES: readonly SyncServiceId[] = ['gateway', 'catalog', 'orders', 'payments', 'inventory'];
export const SERVICES: readonly ServiceId[] = [...SYNC_SERVICES, 'notifier'];
export const ALL_NODES: readonly NodeId[] = [
  'gateway',
  'catalog',
  'orders',
  'payments',
  'inventory',
  'redis',
  'pgReplica',
  'pgPrimary',
  'psp',
  'kafka',
  'notifier',
];

export interface ServiceSpec {
  id: ServiceId;
  initialReplicas: number;
  minReplicas: number;
  maxReplicas: number;
  coresPerPod: number;
  /** CPU time per request (ms). */
  cpuMs: number;
  /** Non-CPU own processing time per request (ms): serialization, framework, etc. */
  ownMs: number;
  /** Max concurrent in-flight requests per pod (Kestrel limit / worker slots). */
  concurrency: number;
  maxQueuePerPod: number;
  startupS: number;
  baseMemMb: number;
  memLimitMb: number;
  /** DB connection pool (Npgsql Max Pool Size) per pod. */
  pool?: { db: DbId; size: number };
}

export const SERVICE_SPECS: Record<ServiceId, ServiceSpec> = {
  gateway: {
    id: 'gateway',
    initialReplicas: 3,
    minReplicas: 3,
    maxReplicas: 10,
    coresPerPod: 1,
    cpuMs: 1.2,
    ownMs: 2,
    concurrency: 128,
    maxQueuePerPod: 400,
    startupS: 12,
    baseMemMb: 140,
    memLimitMb: 512,
  },
  catalog: {
    id: 'catalog',
    initialReplicas: 3,
    minReplicas: 3,
    maxReplicas: 15,
    coresPerPod: 1,
    cpuMs: 3.5,
    ownMs: 4,
    concurrency: 64,
    maxQueuePerPod: 200,
    startupS: 20,
    baseMemMb: 210,
    memLimitMb: 512,
    pool: { db: 'pgReplica', size: 20 },
  },
  orders: {
    id: 'orders',
    initialReplicas: 4,
    minReplicas: 4,
    maxReplicas: 16,
    coresPerPod: 0.5,
    cpuMs: 15,
    ownMs: 12,
    concurrency: 32,
    maxQueuePerPod: 200,
    startupS: 25,
    baseMemMb: 180,
    memLimitMb: 512,
    pool: { db: 'pgPrimary', size: 20 },
  },
  payments: {
    id: 'payments',
    initialReplicas: 3,
    minReplicas: 3,
    maxReplicas: 12,
    coresPerPod: 0.5,
    cpuMs: 6,
    ownMs: 6,
    concurrency: 64,
    maxQueuePerPod: 200,
    startupS: 20,
    baseMemMb: 160,
    memLimitMb: 512,
  },
  inventory: {
    id: 'inventory',
    initialReplicas: 3,
    minReplicas: 3,
    maxReplicas: 12,
    coresPerPod: 0.5,
    cpuMs: 8,
    ownMs: 6,
    concurrency: 32,
    maxQueuePerPod: 200,
    startupS: 30,
    baseMemMb: 380,
    memLimitMb: 1024,
    pool: { db: 'pgPrimary', size: 20 },
  },
  notifier: {
    id: 'notifier',
    initialReplicas: 3,
    minReplicas: 3,
    maxReplicas: 6,
    coresPerPod: 0.5,
    cpuMs: 10,
    ownMs: 10,
    concurrency: 1,
    maxQueuePerPod: 0,
    startupS: 8,
    baseMemMb: 120,
    memLimitMb: 256,
  },
};

export const DB_SPECS: Record<DbId, { cores: number; queryMs: number; maxConnections: number }> = {
  pgPrimary: { cores: 8, queryMs: 4, maxConnections: 200 },
  pgReplica: { cores: 8, queryMs: 3, maxConnections: 200 },
};

export const REDIS = { opMs: 0.6, maxHitRatio: 0.95 };
export const PSP = { latencyMs: 180, backupLatencyMs: 240 };
export const KAFKA = { partitions: 6, produceMs: 4, consumerRatePerPod: 60, rebalanceS: 3 };

/** Queries a catalog page needs when it misses the cache. */
export const QUERIES_PER_MISS = 10;
/** Share of duplicate concurrent misses collapsed by request coalescing (singleflight). */
export const COALESCED_LOAD_FACTOR = 0.15;

export const TRAFFIC = {
  baseRps: 400,
  checkoutShare: 0.15,
  avgOrderValue: 48,
};

/** Rate limits the gateway enforces when load shedding is on (capacity planning numbers). */
export const GATEWAY_RATE_LIMITS = { browse: 1500, checkout: 100 };

/** Max time a request may sit in a queue when load shedding is on (CoDel-style target). */
export const SHED_MAX_WAIT_S = 0.25;

export const STABLE_VERSIONS: Record<SyncServiceId, VersionSpec> = {
  gateway: { name: 'v1.31.0', errorRate: 0.0002, latencyMs: 0, leakMbPerS: 0 },
  catalog: { name: 'v3.8.1', errorRate: 0.0003, latencyMs: 0, leakMbPerS: 0 },
  orders: { name: 'v2.13.2', errorRate: 0.0004, latencyMs: 0, leakMbPerS: 0 },
  payments: { name: 'v1.9.4', errorRate: 0.0003, latencyMs: 0, leakMbPerS: 0 },
  inventory: { name: 'v4.2.0', errorRate: 0.0002, latencyMs: 0, leakMbPerS: 0 },
};

/* ------------------------------------------------------------------ */
/* Synchronous dependency graph                                         */
/* ------------------------------------------------------------------ */

export interface DepContext {
  patterns: Patterns;
  routeShare: { browse: number; checkout: number };
  missFraction: number;
}

export interface DepSpec {
  to: NodeId;
  /** Fraction of the caller's requests that make this call. */
  share: (c: DepContext) => number;
  /** Sequential calls per such request (drives latency). */
  calls: number;
  /** Multiplier on the load actually sent (coalescing, etc). */
  loadFactor?: (c: DepContext) => number;
  critical: boolean;
  /** Timeout when the "timeouts" pattern is on (ms). */
  timeoutMs: number;
  /** Library default when no explicit timeout is configured (ms). */
  defaultTimeoutMs: number;
  protocol: 'http' | 'sql' | 'redis' | 'kafka';
}

const HTTP_DEFAULT = 100_000; // HttpClient.Timeout default: 100 s
const SQL_DEFAULT = 30_000; // Npgsql CommandTimeout default: 30 s
const REDIS_DEFAULT = 5_000; // StackExchange.Redis syncTimeout default: 5 s
const KAFKA_DEFAULT = 30_000; // Confluent producer message.timeout (effective for sync produce)

export const DEPS: Record<SyncServiceId, DepSpec[]> = {
  gateway: [
    {
      to: 'catalog',
      share: (c) => c.routeShare.browse,
      calls: 1,
      critical: true,
      timeoutMs: 1000,
      defaultTimeoutMs: HTTP_DEFAULT,
      protocol: 'http',
    },
    {
      to: 'orders',
      share: (c) => c.routeShare.checkout,
      calls: 1,
      critical: true,
      timeoutMs: 3000,
      defaultTimeoutMs: HTTP_DEFAULT,
      protocol: 'http',
    },
  ],
  catalog: [
    { to: 'redis', share: () => 1, calls: 1, critical: false, timeoutMs: 50, defaultTimeoutMs: REDIS_DEFAULT, protocol: 'redis' },
    {
      to: 'pgReplica',
      share: (c) => c.missFraction,
      calls: QUERIES_PER_MISS,
      loadFactor: (c) => (c.patterns.coalescing ? COALESCED_LOAD_FACTOR : 1),
      critical: true,
      timeoutMs: 1000,
      defaultTimeoutMs: SQL_DEFAULT,
      protocol: 'sql',
    },
  ],
  orders: [
    { to: 'inventory', share: () => 1, calls: 1, critical: true, timeoutMs: 500, defaultTimeoutMs: HTTP_DEFAULT, protocol: 'http' },
    { to: 'payments', share: () => 1, calls: 1, critical: true, timeoutMs: 2000, defaultTimeoutMs: HTTP_DEFAULT, protocol: 'http' },
    {
      to: 'pgPrimary',
      share: () => 1,
      calls: 2,
      loadFactor: (c) => (c.patterns.outbox ? 1.5 : 1),
      critical: true,
      timeoutMs: 1000,
      defaultTimeoutMs: SQL_DEFAULT,
      protocol: 'sql',
    },
    {
      to: 'kafka',
      share: (c) => (c.patterns.outbox ? 0 : 1),
      calls: 1,
      critical: true,
      timeoutMs: 500,
      defaultTimeoutMs: KAFKA_DEFAULT,
      protocol: 'kafka',
    },
  ],
  payments: [
    { to: 'psp', share: () => 1, calls: 1, critical: true, timeoutMs: 1500, defaultTimeoutMs: HTTP_DEFAULT, protocol: 'http' },
  ],
  inventory: [
    { to: 'pgPrimary', share: () => 1, calls: 1, critical: true, timeoutMs: 1000, defaultTimeoutMs: SQL_DEFAULT, protocol: 'sql' },
  ],
};

export const edgeKey = (from: NodeId, to: NodeId): string => `${from}>${to}`;

export interface EdgeDef {
  key: string;
  from: NodeId | 'users';
  to: NodeId;
  async?: boolean;
}

/** Every drawable edge, including the async ones that are not request/response. */
export const EDGES: EdgeDef[] = [
  { key: 'users>gateway', from: 'users', to: 'gateway' },
  ...SYNC_SERVICES.flatMap((s) => DEPS[s].map((d) => ({ key: edgeKey(s, d.to), from: s as NodeId, to: d.to }))),
  { key: edgeKey('kafka', 'notifier'), from: 'kafka', to: 'notifier', async: true },
];

export const DEFAULT_PATTERNS: Patterns = {
  timeouts: true,
  retries: 'smart',
  circuitBreakers: true,
  bulkheads: false,
  loadShedding: false,
  autoscaling: true,
  canary: false,
  coalescing: false,
  outbox: true,
  dlq: false,
};

export const SLO = {
  browse: { availability: 0.999, p99Ms: 500 },
  checkout: { availability: 0.999, p99Ms: 1500 },
  freshness: { maxAgeS: 60 },
  /** The page threshold: burning a 30-day budget 14.4x too fast (SRE workbook, 2% in 1h). */
  burnRatePage: 14.4,
};
