/**
 * Turns simulation state into realistic, correlated log lines.
 *
 * Messages mirror what the real libraries print (HttpClient, Polly, Npgsql,
 * StackExchange.Redis, Confluent.Kafka, Postgres, kubelet), so reading the
 * logs is a genuine diagnostic skill inside the game.
 */
import { DEPS, edgeKey, NODE_META, SERVICE_SPECS, SYNC_SERVICES, DB_SPECS } from './topology';
import type { Rng } from './rng';
import type { Simulation } from './engine';
import type { SyncServiceId, TickSample } from './types';

const OPS: Record<string, string> = {
  catalog: 'GET http://catalog-api/api/products/{id}',
  orders: 'POST http://orders-api/api/orders',
  payments: 'POST http://payments-api/api/charges',
  inventory: 'POST http://inventory-api/api/reservations',
  psp: 'POST https://api.payment-provider.example/v1/payment_intents',
};

const SQL: Record<string, string[]> = {
  pgPrimary: ['UPDATE stock SET reserved = reserved + $1 WHERE sku = $2', 'INSERT INTO orders (id, customer_id, total) VALUES ($1, $2, $3)', 'INSERT INTO outbox (aggregate_id, type, payload) VALUES ($1, $2, $3)'],
  pgReplica: ['SELECT p.*, v.* FROM products p JOIN variants v ON v.product_id = p.id WHERE p.id = $1', 'SELECT * FROM prices WHERE sku = ANY($1)', 'SELECT avg(rating), count(*) FROM reviews WHERE product_id = $1'],
};

function fmtTimeout(s: number): string {
  const total = Math.round(s);
  const hh = String(Math.floor(total / 3600)).padStart(2, '0');
  const mm = String(Math.floor(total / 60) % 60).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  const ms = Math.round((s - Math.floor(s)) * 1000);
  return ms ? `${hh}:${mm}:${ss}.${String(ms).padStart(3, '0')}` : `${hh}:${mm}:${ss}`;
}

export function emitStateLogs(sim: Simulation, s: TickSample, rng: Rng): void {
  const p = sim.patterns;

  for (const from of SYNC_SERVICES) {
    for (const dep of DEPS[from]) {
      const e = sim.edges[edgeKey(from, dep.to)];
      if (e.sample.rps < 0.5 && e.cb === 'closed') continue;
      const to = NODE_META[dep.to].label;
      const T = sim.timeoutS(dep);
      const pod = () => sim.podName(from);

      if (e.cb === 'open' && sim.throttle(`cbopen:${e.key}`, 4)) {
        sim.log('ERROR', from, pod(), `Polly.CircuitBreaker.BrokenCircuitException: The circuit is now open and is not allowing calls. (${to})`, sim.traceId());
        continue;
      }
      if (e.timeoutRate > 0.05 && sim.throttle(`timeout:${e.key}`, 2)) {
        let msg: string;
        if (dep.protocol === 'http') {
          msg = p.timeouts
            ? `Polly.Timeout.TimeoutRejectedException: The operation didn't complete within the allowed timeout of '${fmtTimeout(T)}'. ${OPS[dep.to] ?? to}`
            : `System.Threading.Tasks.TaskCanceledException: The request was canceled due to the configured HttpClient.Timeout of ${T} seconds elapsing. ${OPS[dep.to] ?? to}`;
        } else if (dep.protocol === 'sql') {
          msg = `Npgsql.NpgsqlException (0x80004005): Exception while reading from stream ---> System.TimeoutException: Timeout during reading attempt (CommandTimeout=${T}s) [${to}]`;
        } else if (dep.protocol === 'redis') {
          msg = `StackExchange.Redis.RedisTimeoutException: Timeout performing GET (${Math.round(T * 1000)}ms), inst: 0, qu: 41, qs: 212, in: 0 [redis]`;
        } else {
          msg = `Confluent.Kafka.ProduceException: Local: Message timed out (order-events)`;
        }
        sim.log(e.timeoutRate > 0.3 ? 'ERROR' : 'WARN', from, pod(), msg, sim.traceId());
        if (p.retries === 'naive' && e.obsErr > 0.2 && sim.throttle(`retry:${e.key}`, 3)) {
          sim.log('WARN', from, pod(), `Polly: Retry 3 of 3 for '${to}' after 0ms (immediate retry, no jitter)`);
        } else if (p.retries === 'smart' && e.obsErr > 0.15 && sim.throttle(`budget:${e.key}`, 6)) {
          sim.log('INFO', from, pod(), `Polly: retry budget exhausted for '${to}' (10% of requests): failing fast instead of retrying`);
        }
        continue;
      }
      // Fast failures from the callee.
      if (e.obsErr > 0.05 && sim.throttle(`err:${e.key}`, 2)) {
        let msg: string | null = null;
        if (dep.to === 'pgPrimary' || dep.to === 'pgReplica') {
          const db = sim.dbs[dep.to];
          if (sim.t < db.downUntil) msg = `Npgsql.NpgsqlException (0x80004005): Failed to connect to 10.4.2.17:5432 ---> System.Net.Sockets.SocketException (111): Connection refused`;
          else if (db.refusedFrac > 0.01) msg = `Npgsql.PostgresException (0x80004005): 53300: sorry, too many clients already`;
        } else if (dep.to === 'redis' && !sim.redis.up) {
          msg = `StackExchange.Redis.RedisConnectionException: No connection is active/available to service this operation: GET product:${rng.int(1000, 9999)}`;
        } else if (dep.to === 'psp') {
          msg = `Payment provider responded 503 Service Unavailable (${OPS.psp})`;
        } else if (dep.to in SERVICE_SPECS) {
          const callee = sim.services[dep.to as SyncServiceId];
          const overflow = callee.view.fastFrac > 0.05;
          msg = overflow
            ? `HTTP 503 from ${to}: upstream rejected request (${p.loadShedding ? 'load shed' : 'queue full'})`
            : `HTTP 500 from ${to}: Internal Server Error`;
        }
        if (msg) sim.log('ERROR', from, pod(), msg, sim.traceId());
      }
    }
  }

  // Connection pool exhaustion inside clients.
  for (const id of ['catalog', 'orders', 'inventory'] as const) {
    const rt = sim.services[id];
    const spec = SERVICE_SPECS[id];
    if (rt.poolFail > 0.05 && spec.pool && sim.throttle(`pool:${id}`, 3)) {
      sim.log(
        'ERROR',
        id,
        sim.podName(id),
        `Npgsql.NpgsqlException: The connection pool has been exhausted, either raise 'Max Pool Size' (currently ${spec.pool.size}) or 'Timeout' (currently ${p.timeouts ? 1 : 15} seconds) in your connection string.`,
        sim.traceId(),
      );
    }
  }

  // Bad builds throw.
  for (const id of SYNC_SERVICES) {
    const rt = sim.services[id];
    const bad = rt.pods.find((pod) => pod.status === 'ready' && rt.versions[pod.version].errorRate > 0.02);
    if (bad && sim.throttle(`ver:${id}`, 2)) {
      const v = rt.versions[bad.version];
      sim.log('ERROR', id, bad.name, v.errorLog ?? `Unhandled exception in ${v.name}`, sim.traceId());
    }
    const hot = rt.pods.find((pod) => pod.status === 'ready' && pod.memMb > SERVICE_SPECS[id].memLimitMb * 0.8);
    if (hot && sim.throttle(`gc:${hot.name}`, 8)) {
      sim.log('WARN', id, hot.name, `GC: gen2 collection paused ${rng.range(0.4, 1.4).toFixed(2)}s, managed heap ${Math.round(hot.memMb)}MB / container limit ${SERVICE_SPECS[id].memLimitMb}MB`);
    }
    const n = s.nodes[id];
    if (n.queue > 20 && n.saturation > 0.95 && sim.throttle(`queue:${id}`, 4)) {
      const wait = n.latency / 1000;
      sim.log('WARN', id, sim.podName(id), `ConcurrencyLimiter: ${Math.round(n.queue)} requests queued (limit ${SERVICE_SPECS[id].concurrency} in-flight/pod), oldest waited ${wait.toFixed(1)}s`);
    }
  }

  // Gateway shedding.
  const shed = s.journeys.browse.shed + s.journeys.checkout.shed;
  if (shed > 1 && sim.throttle('shed', 3)) {
    sim.log('WARN', 'gateway', sim.podName('gateway'), `RateLimiter: rejected ${Math.round(shed)} req/s with 429 Too Many Requests (route /checkout: ${Math.round(s.journeys.checkout.shed)}/s)`);
  }

  // Database-side logs.
  const slow = sim.slowQueryFactor();
  if (slow > 1.5 && sim.throttle('slowq', 2)) {
    sim.log('WARN', 'pgPrimary', 'pg-primary-0', `LOG: duration: ${(4 * slow * (0.8 + rng.float() * 0.6)).toFixed(1)} ms  statement: ${rng.pick(SQL.pgPrimary)}`);
  }
  const prim = sim.dbs.pgPrimary;
  if (prim.refusedFrac > 0.01 && sim.throttle('pgconns', 3)) {
    sim.log('FATAL', 'pgPrimary', 'pg-primary-0', `FATAL: sorry, too many clients already (${prim.serverConns} requested, max_connections=${DB_SPECS.pgPrimary.maxConnections})`);
  }
  const rep = s.nodes.pgReplica;
  if (rep.saturation > 0.9 && sim.throttle('replica-hot', 3)) {
    sim.log('WARN', 'pgReplica', 'pg-replica-0', `LOG: duration: ${(rep.latency * (0.8 + rng.float())).toFixed(1)} ms  statement: ${rng.pick(SQL.pgReplica)}`);
  }

  // Cache.
  if (sim.redis.up && s.cacheHit < 0.6 && sim.throttle('cachehit', 5)) {
    sim.log('WARN', 'catalog', sim.podName('catalog'), `cache hit ratio ${(s.cacheHit * 100).toFixed(0)}% (expected ~95%): ${Math.round(s.nodes.pgReplica.rps)} queries/s falling through to pg-replica`);
  }

  // PSP latency.
  const psp = s.nodes.psp;
  if (psp.p50 > 1000 && sim.throttle('psp-slow', 3)) {
    sim.log('WARN', 'payments', sim.podName('payments'), `payment provider latency p50=${Math.round(psp.p50).toLocaleString()}ms (baseline ~180ms) on POST /v1/payment_intents`);
  }

  // Consumer lag.
  if (s.freshness.lag > 500 && sim.throttle('lag', 6)) {
    const worst = s.freshness.partitionLag.indexOf(Math.max(...s.freshness.partitionLag));
    sim.log('WARN', 'notifier', 'kafka-lag-exporter', `consumer group notifier lag=${Math.round(s.freshness.lag).toLocaleString()} on order-events (worst: partition ${worst}, ${Math.round(s.freshness.partitionLag[worst]).toLocaleString()} msgs, oldest ${s.freshness.maxAgeS}s)`);
  }
  if (p.outbox && s.freshness.outboxBacklog > 50 && sim.throttle('outbox', 6)) {
    sim.log('WARN', 'orders', 'outbox-relay', `outbox relay backlog ${Math.round(s.freshness.outboxBacklog).toLocaleString()} rows (broker unavailable, events are safe in pg)`);
  }

  // Healthy background noise so logs feel alive.
  if (sim.throttle('noise', 2)) {
    const choice = rng.int(0, 3);
    if (choice === 0 && s.nodes.catalog.errRate < 0.05) {
      sim.log('INFO', 'catalog', sim.podName('catalog'), `HTTP GET /api/products/${rng.int(1000, 9999)} responded 200 in ${Math.max(2, Math.round(s.nodes.catalog.p50))} ms`, sim.traceId());
    } else if (choice === 1 && s.nodes.orders.errRate < 0.05) {
      sim.log('INFO', 'orders', sim.podName('orders'), `HTTP POST /api/orders responded 201 in ${Math.round(s.nodes.orders.p50)} ms (order ${rng.hex(8)})`, sim.traceId());
    } else if (choice === 2 && s.freshness.consumed > 0) {
      sim.log('INFO', 'notifier', sim.podName('notifier'), `sent order confirmation email (partition ${rng.int(0, 5)}, lag ${Math.round(s.freshness.lag)})`);
    } else if (choice === 3) {
      sim.log('DEBUG', 'gateway', sim.podName('gateway'), `route checkout -> orders-api: ${s.journeys.checkout.offered.toFixed(0)} rps, browse -> catalog-api: ${s.journeys.browse.offered.toFixed(0)} rps`);
    }
  }
}
