import type { Simulation } from '../sim/engine';
import { NODE_META, SERVICES } from '../sim/topology';
import type { Command, NodeId, PatternKey, ServiceId, SyncServiceId } from '../sim/types';

export interface ActionDef {
  id: string;
  label: string;
  description: string;
  group: 'Kubernetes' | 'Data' | 'Traffic' | 'Messaging';
  node: NodeId;
  cmd: Command;
  available: boolean;
  unavailableReason?: string;
}

export const PATTERN_INFO: Record<PatternKey, { label: string; detail: string }> = {
  timeouts: {
    label: 'Timeouts',
    detail: 'Explicit deadlines on every call (Polly timeout, CommandTimeout, syncTimeout). Off means library defaults: HttpClient 100 s, Npgsql 30 s, Redis 5 s.',
  },
  retries: {
    label: 'Retries',
    detail: 'naive = 3 immediate retries at every hop. smart = exponential backoff with jitter, at most 2 retries, capped by a 10% retry budget.',
  },
  circuitBreakers: {
    label: 'Circuit breakers',
    detail: 'Polly breakers on service-to-service and database calls: open at 50% failures over 10 s, fail fast for 10 s, then probe. Gateway routes have no breaker.',
  },
  bulkheads: {
    label: 'Bulkheads',
    detail: 'No single dependency may hold more than 40% of a service’s concurrency, so one slow route cannot starve the others.',
  },
  loadShedding: {
    label: 'Load shedding',
    detail: 'Gateway rate limits (browse 1,500/s, checkout 100/s) plus time-bounded queues (≤250 ms) so servers never work on requests whose caller already gave up.',
  },
  autoscaling: {
    label: 'Autoscaling',
    detail: 'HPA on CPU: target 60%, evaluated every 15 s, 120 s scale-down stabilization. KEDA scales the notifier on Kafka lag (max = partitions).',
  },
  canary: {
    label: 'Canary deploys',
    detail: 'New builds go to one pod first; automated analysis promotes or rolls back after 40 s. Applies to the next rollout.',
  },
  coalescing: {
    label: 'Request coalescing',
    detail: 'Concurrent cache misses for the same key share a single database query (singleflight).',
  },
  outbox: {
    label: 'Transactional outbox',
    detail: 'Orders write events to an outbox table in the same transaction and a relay publishes them. Off means a synchronous dual write to Kafka.',
  },
  dlq: {
    label: 'Dead-letter queue',
    detail: 'Messages that fail 3 times are parked on order-events.DLQ instead of crashing the consumer.',
  },
};

export const PATTERN_ORDER: PatternKey[] = ['timeouts', 'retries', 'circuitBreakers', 'bulkheads', 'loadShedding', 'autoscaling', 'canary', 'coalescing', 'outbox', 'dlq'];

export function nodeActions(sim: Simulation, node: NodeId): ActionDef[] {
  const out: ActionDef[] = [];
  const label = NODE_META[node].label;
  if ((SERVICES as readonly string[]).includes(node)) {
    const id = node as ServiceId;
    const rt = sim.services[id];
    out.push({ id: `scale-up-${id}`, label: 'Scale +2', description: `Add two ${label} replicas`, group: 'Kubernetes', node, cmd: { type: 'scale', target: id, delta: 2 }, available: rt.desired < 24 });
    out.push({ id: `scale-down-${id}`, label: 'Scale −1', description: `Remove one ${label} replica`, group: 'Kubernetes', node, cmd: { type: 'scale', target: id, delta: -1 }, available: rt.desired > 1 });
    out.push({ id: `restart-${id}`, label: 'Rolling restart', description: `kubectl rollout restart ${label}`, group: 'Kubernetes', node, cmd: { type: 'restart', target: id }, available: true });
    if (id !== 'notifier') {
      const canRollback = rt.targetVersion !== rt.stableVersion || (rt.rollout !== null && rt.rollout.reason === 'deploy');
      out.push({
        id: `rollback-${id}`,
        label: 'Roll back',
        description: `Return ${label} to ${rt.stableVersion}`,
        group: 'Kubernetes',
        node,
        cmd: { type: 'rollback', target: id as SyncServiceId },
        available: canRollback,
        unavailableReason: 'Already on the last known-good version',
      });
    }
  }
  if (node === 'pgPrimary') {
    out.push({ id: 'failover-db', label: 'Fail over to standby', description: 'Promote the standby (≈12 s of write downtime)', group: 'Data', node, cmd: { type: 'failoverDb' }, available: sim.dbs.pgPrimary.downUntil <= sim.t });
    out.push({
      id: 'pgbouncer',
      label: 'Deploy PgBouncer',
      description: 'Transaction pooling: many client connections, 60 server connections',
      group: 'Data',
      node,
      cmd: { type: 'deployPgBouncer' },
      available: sim.pgbouncer.state === 'off',
      unavailableReason: sim.pgbouncer.state === 'rolling' ? 'Rolling out…' : 'Already running',
    });
  }
  if (node === 'pgReplica') {
    out.push({
      id: 'read-replica',
      label: 'Add read replica',
      description: 'Provision another replica (≈60 s)',
      group: 'Data',
      node,
      cmd: { type: 'addReadReplica' },
      available: sim.dbs.pgReplica.replicaReadyAt <= sim.t,
      unavailableReason: 'Provisioning…',
    });
  }
  if (node === 'redis') {
    out.push({
      id: 'redis-failover',
      label: 'Promote replica',
      description: 'Sentinel failover to the warm replica',
      group: 'Data',
      node,
      cmd: { type: 'failoverRedis' },
      available: sim.redis.failoverAvailable,
      unavailableReason: 'Replica is still re-syncing',
    });
  }
  if (node === 'psp') {
    out.push({
      id: 'psp-failover',
      label: sim.pspProvider === 'primary' ? 'Switch to backup provider' : 'Switch back to primary',
      description: 'Flip the payments.provider flag',
      group: 'Traffic',
      node,
      cmd: { type: 'failoverPsp' },
      available: true,
    });
  }
  if (node === 'kafka' || node === 'notifier') {
    out.push({
      id: `skip-poison-${node}`,
      label: 'Skip poison message',
      description: 'kafka-consumer-groups --reset-offsets --shift-by 1',
      group: 'Messaging',
      node,
      cmd: { type: 'skipPoison' },
      available: true,
    });
  }
  return out;
}

export function allActions(sim: Simulation): ActionDef[] {
  const seen = new Set<string>();
  return (Object.keys(NODE_META) as NodeId[]).flatMap((n) => nodeActions(sim, n)).filter((a) => {
    const key = JSON.stringify(a.cmd);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
