/**
 * Incident scenarios. Each one is a real-world failure mode with a distinct lesson.
 * Every scenario is regression-tested in __tests__/scenarios.test.ts: doing nothing
 * keeps the SLOs red, and the documented fixes turn them green.
 */
import type { Command, Fault, Scenario } from './types';

const is = (cmd: Command, type: Command['type']): boolean => cmd.type === type;
const pattern = (cmd: Command, key: string, value?: unknown): boolean =>
  cmd.type === 'setPattern' && cmd.key === key && (value === undefined || cmd.value === value);
const scaleUp = (cmd: Command, target: string): boolean => cmd.type === 'scale' && cmd.target === target && cmd.delta > 0;
const restart = (cmd: Command, target?: string): boolean => cmd.type === 'restart' && (!target || cmd.target === target);

export const BAD_ORDERS_BUILD = {
  name: 'v2.14.0',
  errorRate: 0.25,
  latencyMs: 30,
  leakMbPerS: 2.6,
  errorLog:
    'Unhandled exception. System.NullReferenceException: Object reference not set to an instance of an object. at Orders.Pricing.CouponEngine.Apply(Cart cart) in /src/Orders/Pricing/CouponEngine.cs:line 87',
};

export const SCENARIOS: Scenario[] = [
  {
    id: 'psp-brownout',
    title: 'Payment Provider Brownout',
    difficulty: 'Easy',
    teaser: 'A third party slows down. Somehow the whole site goes with it.',
    trigger: 'payment-provider latency rose from ~180ms to ~6s',
    rootCause:
      'The third-party payment provider degraded to ~6 s responses. With no explicit timeouts, every hop fell back to HttpClient\'s 100-second default, so payments, then orders, then the gateway filled their concurrency slots with requests waiting on a card processor. Because the gateway is shared, product browsing (which never touches payments) went down with checkout.',
    patterns: { timeouts: false, circuitBreakers: false, retries: 'off', bulkheads: false },
    timeline: [
      { at: 15, fault: { kind: 'latency', target: 'psp', ms: 6000, durationS: 420 }, note: 'payment-provider started answering in ~6s (their incident, not yours)' },
    ],
    hints: [
      'Everything is red, but something turned slow first. Follow the edges right-to-left: check payment-provider latency.',
      "Each hop waits up to HttpClient's default 100 s on a slow call, and every waiting request holds a slot. Turn on timeouts and circuit breakers to stop the cascade.",
      'Payments has a contracted backup provider. Select the payment-provider node and switch providers.',
    ],
    helpful: (c) =>
      pattern(c, 'timeouts', true)
        ? 'Bounded every hop so slow calls stopped holding capacity'
        : pattern(c, 'circuitBreakers', true)
          ? 'Turned a slow dependency into a fast failure'
          : pattern(c, 'bulkheads', true)
            ? 'Isolated checkout capacity from browse capacity'
            : is(c, 'failoverPsp')
              ? 'Routed payments around the degraded provider'
              : null,
    harmful: (c) =>
      pattern(c, 'retries', 'naive')
        ? 'Immediate retries multiplied load on an already slow dependency'
        : restart(c)
          ? 'Restarting pods dropped in-flight requests and did not touch the slow dependency'
          : is(c, 'failoverDb')
            ? 'Failed over a healthy database, adding a second outage'
            : null,
    lessons: [
      "Every network call needs a deadline, shorter than its caller's.",
      'Circuit breakers turn a slow dependency into a fast failure, protecting shared capacity.',
      'Bulkheads stop one route from consuming capacity that another route needs.',
      'Critical third parties need a failover path you can flip in seconds.',
    ],
    maxDurationS: 480,
    seed: 1101,
  },
  {
    id: 'friday-deploy',
    title: 'Friday Deploy',
    difficulty: 'Easy',
    teaser: 'A routine release goes out at 3 AM. Checkout starts throwing.',
    trigger: 'orders-api v2.14.0 rolled out to all pods',
    rootCause:
      'orders-api v2.14.0 shipped a null-reference bug in the new coupon engine (one in four checkouts hit it) and an unbounded in-memory cache that leaked ~2.6 MB/s per pod. Pods began OOM-crashing about two minutes after rollout, shrinking capacity while the autoscaler kept creating new pods on the same broken image.',
    patterns: {},
    timeline: [{ at: 15, fault: { kind: 'deploy', target: 'orders', version: BAD_ORDERS_BUILD }, note: 'CD pipeline started rolling out orders-api v2.14.0' }],
    hints: [
      'Check the event timeline. What changed right before the errors started?',
      'orders-api pods on v2.14.0 throw NullReferenceException, and their memory keeps climbing until they are OOMKilled.',
      'Select orders-api and roll it back to the last known-good version.',
    ],
    helpful: (c) => (c.type === 'rollback' && c.target === 'orders' ? 'Removed the faulty build' : null),
    harmful: (c) =>
      scaleUp(c, 'orders')
        ? 'New pods start on the broken build: more replicas of the bug'
        : restart(c, 'orders')
          ? 'A restart redeploys the same broken image'
          : is(c, 'failoverDb')
            ? 'Failed over a healthy database'
            : null,
    lessons: [
      'When something breaks, ask what changed first. Deploy markers make that a two-second question.',
      'Roll back first, debug later.',
      'Canary deploys with automated analysis would have stopped this at one pod.',
      'A memory leak looks like a sawtooth memory graph and a climbing restart count.',
    ],
    maxDurationS: 480,
    seed: 2202,
  },
  {
    id: 'cache-avalanche',
    title: 'Cache Avalanche',
    difficulty: 'Medium',
    teaser: 'Redis restarts. The database meets 20x its normal read load.',
    trigger: 'redis-0 was OOM-killed and restarted with an empty dataset',
    rootCause:
      "redis-0 ran out of memory under maxmemory-policy noeviction and was OOM-killed. Persistence was disabled, so it came back empty. Around 95% of product-page reads suddenly fell through to pg-replica at ~10 queries each, roughly double what the replica can serve. Keys are only re-populated by successful reads, so a saturated replica kept the cache cold: a self-sustaining loop.",
    patterns: {},
    timeline: [{ at: 15, fault: { kind: 'redisCrash', downS: 20 }, note: 'redis-0 hit maxmemory (noeviction) and was OOM-killed' }],
    hints: [
      'It is browse, not checkout. Which database is suddenly doing far more work, and why? Check the cache hit ratio.',
      'Redis restarted empty. Every miss costs catalog ~10 queries on pg-replica, which cannot absorb a cold cache. Scaling catalog will not help: the replica is the bottleneck.',
      'Promote the warm Redis replica, or enable request coalescing so concurrent misses share one query. A second read replica also works, slowly.',
    ],
    helpful: (c) =>
      is(c, 'failoverRedis')
        ? 'Restored a warm cache'
        : pattern(c, 'coalescing', true)
          ? 'Collapsed duplicate misses into single queries'
          : is(c, 'addReadReplica')
            ? 'Added read capacity'
            : pattern(c, 'loadShedding', true)
              ? 'Protected the replica while the cache warmed'
              : null,
    harmful: (c) =>
      scaleUp(c, 'catalog')
        ? 'More catalog pods meant more connections hammering a saturated replica'
        : restart(c, 'catalog')
          ? 'Restarting catalog dropped requests without touching the cache'
          : is(c, 'failoverDb')
            ? 'Failed over the primary, which was not involved'
            : null,
    lessons: [
      'A load-bearing cache is part of your availability design, not an optimisation.',
      'Plan for cold starts: warm replicas, request coalescing (singleflight), admission control.',
      'Scaling the stateless tier does not help when the database is the bottleneck. It usually hurts.',
      'Use an evicting policy (allkeys-lru) for caches, not noeviction.',
    ],
    maxDurationS: 540,
    seed: 3303,
  },
  {
    id: 'poison-pill',
    title: 'Poison Pill',
    difficulty: 'Medium',
    teaser: 'Checkout is green. Nobody is getting their order confirmation.',
    trigger: 'a malformed OrderPlaced event landed on order-events partition 4',
    rootCause:
      'A partner integration published an OrderPlaced event with total: "N/A" to order-events partition 4. The notifier deserializer threw, the pod crashed before committing its offset, and Kafka handed the partition to the next consumer, which crashed on the same message. Every crash triggered a stop-the-world rebalance, so healthy partitions stalled too.',
    patterns: {},
    timeline: [{ at: 15, fault: { kind: 'poison', partition: 4 }, note: 'Partner integration published OrderPlaced { total: "N/A" } to partition 4' }],
    hints: [
      'HTTP looks fine. Customers are not getting confirmations. Look at the notifier pods and the per-partition lag on kafka.',
      'Every consumer assigned partition 4 crashes on the same message. The group rebalances and the next consumer picks it up and crashes.',
      'Skip the poison message (reset the consumer offset) or enable the dead-letter queue, then let the backlog drain.',
    ],
    helpful: (c) =>
      is(c, 'skipPoison')
        ? 'Moved the consumer group past the poison message'
        : pattern(c, 'dlq', true)
          ? 'Gave consumers a dead-letter path for bad messages'
          : scaleUp(c, 'notifier')
            ? 'Added consumers to drain the backlog faster'
            : null,
    harmful: (c) =>
      restart(c, 'notifier')
        ? 'Restarts trigger more stop-the-world rebalances without changing the message at the head of partition 4'
        : is(c, 'failoverDb')
          ? 'Failed over a healthy database'
          : null,
    lessons: [
      'Asynchronous boundaries contain the blast radius: checkout never noticed.',
      'A consumer must never crash on bad input. Catch, retry a bounded number of times, then dead-letter.',
      "Freshness SLOs and consumer-lag alerts catch failures that never show up as HTTP 5xx.",
      'Consumers beyond the partition count sit idle in Kafka.',
    ],
    maxDurationS: 540,
    seed: 4404,
  },
  {
    id: 'flash-sale',
    title: 'Flash Sale',
    difficulty: 'Hard',
    teaser: 'Traffic x5. The autoscaler saves the day, then takes down the database.',
    trigger: 'an unannounced flash sale multiplied traffic by 5',
    rootCause:
      'An unannounced flash sale multiplied traffic by 5. The HPA did exactly what it was told and scaled orders-api and inventory-api out, and every new pod opened its own 20-connection Npgsql pool. Requested connections blew past Postgres max_connections=200, so new connections were refused and checkout failed, even though database CPU was fine.',
    patterns: {},
    timeline: [
      { at: 15, fault: { kind: 'trafficSpike', factor: 5, rampS: 20, durationS: 600 }, note: 'Marketing launched a flash sale without telling anyone: traffic x5' },
    ],
    hints: [
      'The autoscaler is working. Watch pg-primary connections as orders-api and inventory-api scale out.',
      "Every new pod opens a 20-connection pool. Postgres allows 200. Past that: 'sorry, too many clients already'.",
      'Put PgBouncer in front of pg-primary (transaction pooling), and/or enable load shedding so the gateway admits only what you can serve.',
    ],
    helpful: (c) =>
      is(c, 'deployPgBouncer')
        ? 'Multiplexed thousands of client connections onto a few server connections'
        : pattern(c, 'loadShedding', true)
          ? 'Admitted only the traffic the system could serve'
          : null,
    harmful: (c) =>
      is(c, 'failoverDb')
        ? 'A failover dropped every connection and added an outage to an overload'
        : scaleUp(c, 'orders') || scaleUp(c, 'inventory')
          ? 'More pods meant more connection pools against a full database'
          : restart(c, 'orders') || restart(c, 'inventory')
            ? 'Restarting under peak load removed capacity'
            : null,
    lessons: [
      'Autoscaling the app tier moves the bottleneck; it does not remove it.',
      'Connection count is a capacity limit. Put a pooler (PgBouncer) in front of Postgres.',
      'Admission control protects the system when demand exceeds capacity.',
      'Load test the whole path, database included, at the scale your HPA allows.',
    ],
    maxDurationS: 600,
    seed: 5505,
  },
  {
    id: 'retry-storm',
    title: 'Retry Storm',
    difficulty: 'Hard',
    teaser: 'The database hiccups for 15 seconds. The outage does not end.',
    trigger: 'a 15s slowdown on pg-primary (autovacuum during a checkpoint)',
    rootCause:
      'A 15-second slowdown on pg-primary (autovacuum overlapping a checkpoint) made inventory calls time out. Three layers of immediate retries (gateway -> orders -> inventory) multiplied load, and orders-api\'s FIFO queue filled with requests the gateway had already abandoned. The gateway retried those too. Once offered load exceeded capacity, the system stayed down long after the trigger disappeared: a textbook metastable failure.',
    patterns: { retries: 'naive', circuitBreakers: false, loadShedding: false, autoscaling: false },
    timeline: [
      { at: 15, fault: { kind: 'slowQueries', factor: 60, durationS: 15 }, note: 'autovacuum overlapped a checkpoint on pg-primary: queries ~60x slower for 15s' },
    ],
    hints: [
      'pg-primary recovered a while ago. Why has nothing else? Compare the load offered to orders-api with real user traffic.',
      "Every layer retries 3 times, immediately. Requests in orders-api's FIFO queue have already timed out at the gateway, which retries them again. The system is stuck doing dead work.",
      'Break the loop: retries with backoff and a budget, or load shedding so queued requests are still alive when served. Re-enabling autoscaling works too, slowly. Scaling only orders-api moves the overload down to inventory-api.',
    ],
    helpful: (c) =>
      pattern(c, 'retries', 'smart') || pattern(c, 'retries', 'off')
        ? 'Removed the retry amplification'
        : pattern(c, 'loadShedding', true)
          ? 'Dropped dead work so served requests could succeed'
          : pattern(c, 'autoscaling', true)
            ? 'Let every tier scale above the amplified load'
            : null,
    harmful: (c) =>
      restart(c, 'orders')
        ? 'A rolling restart removed capacity while the retry loop kept running'
        : is(c, 'failoverDb')
          ? 'The database had already recovered; failing over added a second outage'
          : null,
    lessons: [
      'Retries are load. Use backoff with jitter and a retry budget, and retry at one layer only.',
      'Metastable failures outlive their trigger. Fixing the original cause does not end the outage.',
      'FIFO queues plus timeouts produce dead work. Bound queues by time, or switch to LIFO under overload.',
      'Scaling one tier just moves amplified load to the next one down.',
    ],
    maxDurationS: 600,
    seed: 6606,
  },
];

export const scenarioById = (id: string): Scenario | undefined => SCENARIOS.find((s) => s.id === id);

export interface ChaosPreset {
  id: string;
  label: string;
  description: string;
  fault: Fault;
}

export const CHAOS_PRESETS: ChaosPreset[] = [
  { id: 'psp-slow', label: 'Payment provider brownout', description: '+6s latency on the PSP for 5 min', fault: { kind: 'latency', target: 'psp', ms: 6000, durationS: 300 } },
  { id: 'psp-down', label: 'Payment provider outage', description: 'PSP returns 503 for 2 min', fault: { kind: 'outage', target: 'psp', durationS: 120 } },
  { id: 'slow-db', label: 'Slow queries on pg-primary', description: 'Missing index: queries 20x slower for 90s', fault: { kind: 'slowQueries', factor: 20, durationS: 90 } },
  { id: 'db-failover', label: 'pg-primary failover', description: 'Primary unreachable for 12s', fault: { kind: 'dbFailover', downS: 12 } },
  { id: 'redis-crash', label: 'Redis crash (cold restart)', description: 'Down 20s, returns empty', fault: { kind: 'redisCrash', downS: 20 } },
  { id: 'kill-orders', label: 'Kill half of orders-api', description: 'SIGKILL 50% of pods', fault: { kind: 'killPods', target: 'orders', fraction: 0.5 } },
  { id: 'spike', label: 'Traffic spike x4', description: 'Ramps over 15s, lasts 3 min', fault: { kind: 'trafficSpike', factor: 4, rampS: 15, durationS: 180 } },
  { id: 'bad-deploy', label: 'Bad orders-api deploy', description: 'v2.14.0: 25% errors + memory leak', fault: { kind: 'deploy', target: 'orders', version: BAD_ORDERS_BUILD } },
  { id: 'poison', label: 'Poison message', description: 'Malformed event on partition 2', fault: { kind: 'poison', partition: 2 } },
  { id: 'kafka-down', label: 'Kafka broker outage', description: 'Brokers unreachable for 90s', fault: { kind: 'outage', target: 'kafka', durationS: 90 } },
  { id: 'inventory-errors', label: 'inventory-api errors', description: '40% HTTP 500 for 60s', fault: { kind: 'errors', target: 'inventory', rate: 0.4, durationS: 60 } },
];
