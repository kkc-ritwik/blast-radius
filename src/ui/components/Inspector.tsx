import type { Simulation } from '../../sim/engine';
import { DB_SPECS, DEPS, edgeKey, KAFKA, NODE_META, SERVICE_SPECS, SERVICES, SYNC_SERVICES } from '../../sim/topology';
import type { Command, NodeId, ServiceId, SyncServiceId } from '../../sim/types';
import { nodeActions } from '../actions';
import { fmtMs, fmtPct, fmtRps } from '../format';

interface Props {
  sim: Simulation;
  node: NodeId | null;
  onAction: (cmd: Command) => void;
  onSelect: (n: NodeId) => void;
  locked: string | null;
}

export function Inspector({ sim, node, onAction, onSelect, locked }: Props) {
  const s = sim.latest;
  if (!s) return null;
  if (!node) {
    const worst = (Object.keys(NODE_META) as NodeId[])
      .map((id) => ({ id, n: s.nodes[id] }))
      .filter((x) => x.n.health !== 'ok')
      .sort((a, b) => rank(b.n.health) - rank(a.n.health));
    return (
      <div className="inspector inspector--empty">
        <p className="muted">Select a component on the map to inspect pods, dependencies and actions.</p>
        {worst.length > 0 ? (
          <>
            <h4 className="rail-label">Unhealthy right now</h4>
            <ul className="worst">
              {worst.map(({ id, n }) => (
                <li key={id}>
                  <button className={`chip chip--${n.health}`} onClick={() => onSelect(id)}>
                    <span aria-hidden="true">{n.health === 'warn' ? '▲' : '✕'}</span> {NODE_META[id].label}
                    <span className="chip__meta">{n.health}</span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="good-note">● All components healthy.</p>
        )}
      </div>
    );
  }

  const meta = NODE_META[node];
  const n = s.nodes[node];
  const actions = nodeActions(sim, node);
  const isService = (SERVICES as readonly string[]).includes(node);

  return (
    <div className="inspector">
      <div className="inspector__head">
        <div>
          <h3 className="mono">{meta.label}</h3>
          <div className="muted small">{meta.tech}</div>
        </div>
        <span className={`badge badge--${n.health}`}>{n.health === 'ok' ? '● healthy' : n.health === 'warn' ? '▲ degraded' : n.health === 'down' ? '✕ down' : '✕ critical'}</span>
      </div>
      <p className="inspector__desc">{meta.description}</p>

      <dl className="stats">
        <Stat k="Throughput" v={fmtRps(n.rps)} />
        <Stat k="Errors" v={fmtPct(n.errRate)} bad={n.errRate > 0.01} />
        <Stat k="p50 / p99" v={`${fmtMs(n.p50)} / ${fmtMs(n.p99)}`} />
        <Stat k="Saturation" v={fmtPct(n.saturation, 0)} bad={n.saturation > 0.85} />
        {isService && <Stat k="CPU" v={fmtPct(n.cpu, 0)} />}
        {isService && node !== 'notifier' && <Stat k="Queue" v={Math.round(n.queue).toLocaleString()} bad={n.queue > 50} />}
      </dl>

      {actions.length > 0 && (
        <div className="actions">
          <h4 className="rail-label">Actions</h4>
          {locked && <p className="locked-note">{locked}</p>}
          <div className="actions__grid">
            {actions.map((a) => (
              <button
                key={a.id}
                className="btn btn--action"
                disabled={!a.available || !!locked}
                title={a.available ? a.description : a.unavailableReason}
                onClick={() => onAction(a.cmd)}
              >
                <span>{a.label}</span>
                <small>{a.available ? a.description : a.unavailableReason}</small>
              </button>
            ))}
          </div>
        </div>
      )}

      {isService && <Pods sim={sim} id={node as ServiceId} />}
      {(SYNC_SERVICES as readonly string[]).includes(node) && <Dependencies sim={sim} id={node as SyncServiceId} onSelect={onSelect} />}
      {(node === 'pgPrimary' || node === 'pgReplica') && <DbDetail sim={sim} id={node} />}
      {node === 'redis' && (
        <dl className="stats">
          <Stat k="Hit ratio" v={fmtPct(s.cacheHit, 0)} bad={s.cacheHit < 0.6} />
          <Stat k="Keys cached" v={fmtPct(sim.redis.warm, 0)} />
          <Stat k="redis-0" v={sim.redis.up ? 'up' : 'down'} bad={!sim.redis.up} />
          <Stat k="Warm replica" v={sim.redis.failoverAvailable ? 'available' : 're-syncing'} />
        </dl>
      )}
      {(node === 'kafka' || node === 'notifier') && <KafkaDetail sim={sim} />}
      {node === 'psp' && (
        <dl className="stats">
          <Stat k="Provider" v={sim.pspProvider} />
          <Stat k="Latency p50" v={fmtMs(n.p50)} bad={n.p50 > 1000} />
        </dl>
      )}
    </div>
  );
}

const rank = (h: string) => (h === 'down' ? 3 : h === 'critical' ? 2 : h === 'warn' ? 1 : 0);

function Stat({ k, v, bad }: { k: string; v: string; bad?: boolean }) {
  return (
    <div className={`stat ${bad ? 'stat--bad' : ''}`}>
      <dt>{k}</dt>
      <dd>{v}</dd>
    </div>
  );
}

function Pods({ sim, id }: { sim: Simulation; id: ServiceId }) {
  const rt = sim.services[id];
  const spec = SERVICE_SPECS[id];
  return (
    <div className="pods">
      <h4 className="rail-label">
        Pods <span className="muted">{rt.pods.filter((p) => p.status === 'ready').length} ready / {rt.desired} desired
        {sim.patterns.autoscaling && id !== 'notifier' ? ` · HPA ${rt.hpaMin}–${rt.hpaMax}` : ''}</span>
      </h4>
      {rt.rollout && (
        <p className="rollout">
          {rt.rollout.reason === 'deploy' ? 'Rolling out' : rt.rollout.reason === 'rollback' ? 'Rolling back to' : 'Restarting'} <span className="mono">{rt.rollout.to}</span>
          {rt.rollout.canary === 'analysing' ? ' (canary analysis)' : ''}
        </p>
      )}
      <ul className="pod-list">
        {rt.pods.slice(0, 12).map((p) => (
          <li key={p.name} className={`pod-row pod-row--${p.status}`}>
            <span className="mono pod-row__name" title={p.name}>
              {p.name.slice(p.name.indexOf('-') + 1)}
            </span>
            <span className={`pod-row__status pod-row__status--${p.status}`}>
              {p.status === 'crashed' ? (p.restarts >= 2 ? 'CrashLoopBackOff' : p.lastReason ?? 'Error') : p.status}
            </span>
            <span className={`mono pod-row__ver ${p.version !== rt.stableVersion ? 'pod-row__ver--new' : ''}`}>{p.version}</span>
            <span className="pod-row__mem" title={`memory ${Math.round(p.memMb)}Mi / ${spec.memLimitMb}Mi`}>
              <i style={{ width: `${Math.min(100, (p.memMb / spec.memLimitMb) * 100)}%` }} className={p.memMb > spec.memLimitMb * 0.8 ? 'hot' : ''} />
            </span>
            <span className="pod-row__restarts" title="restarts">
              {p.restarts ? `↻${p.restarts}` : ''}
            </span>
          </li>
        ))}
      </ul>
      {rt.pods.length > 12 && <p className="muted small">+{rt.pods.length - 12} more</p>}
    </div>
  );
}

function Dependencies({ sim, id, onSelect }: { sim: Simulation; id: SyncServiceId; onSelect: (n: NodeId) => void }) {
  const deps = DEPS[id];
  return (
    <div className="deps">
      <h4 className="rail-label">Outbound calls (as this service sees them)</h4>
      <ul className="deps__list">
        {deps.map((d) => {
          const e = sim.edges[edgeKey(id, d.to)];
          const cbOn = sim.patterns.circuitBreakers && id !== 'gateway';
          return (
            <li key={d.to} className="dep">
              <div className="dep__top">
                <button className="linklike mono" onClick={() => onSelect(d.to)}>
                  {NODE_META[d.to].label}
                </button>
                <span className={`mono cb cb--${cbOn ? e.cb : 'off'}`}>{cbOn ? (e.cb === 'halfOpen' ? 'half-open' : e.cb) : 'no breaker'}</span>
              </div>
              <div className="dep__stats mono">
                <span>{Math.round(e.sample.rps)}/s</span>
                <span className={e.obsErr > 0.01 ? 'bad' : ''}>{fmtPct(e.obsErr, 1)} err</span>
                <span>{fmtMs(e.obsLat * 1000)}</span>
                <span className="muted">timeout {fmtMs(sim.timeoutS(d) * 1000)}</span>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function DbDetail({ sim, id }: { sim: Simulation; id: 'pgPrimary' | 'pgReplica' }) {
  const db = sim.dbs[id];
  const spec = DB_SPECS[id];
  const clients = SERVICES.filter((s) => SERVICE_SPECS[s].pool?.db === id);
  return (
    <div>
      <dl className="stats">
        <Stat k="Client connections" v={`${db.clientConns}`} bad={db.clientConns > spec.maxConnections && !(id === 'pgPrimary' && sim.pgbouncer.state === 'on')} />
        <Stat k="Server connections" v={`${db.serverConns} / ${spec.maxConnections}`} bad={db.serverConns > spec.maxConnections} />
        <Stat k="Refused" v={fmtPct(db.refusedFrac)} bad={db.refusedFrac > 0} />
        <Stat k="Nodes" v={`${db.replicas}${db.replicaReadyAt > sim.t ? ' (+1 provisioning)' : ''}`} />
        {id === 'pgPrimary' && <Stat k="PgBouncer" v={sim.pgbouncer.state} />}
      </dl>
      <p className="muted small">
        Pools: {clients.map((c) => `${NODE_META[c].label} ${sim.readyPods(c).length}×${SERVICE_SPECS[c].pool!.size}`).join(' + ')}
      </p>
    </div>
  );
}

function KafkaDetail({ sim }: { sim: Simulation }) {
  const s = sim.latest!;
  const k = sim.kafka;
  const max = Math.max(1, ...s.freshness.partitionLag);
  const owner = (p: number) => Object.entries(k.assignment).find(([, parts]) => parts.includes(p))?.[0];
  return (
    <div>
      <h4 className="rail-label">order-events partitions</h4>
      <ul className="partitions">
        {s.freshness.partitionLag.map((lag, p) => (
          <li key={p}>
            <span className="mono">p{p}</span>
            <span className="partitions__bar">
              <i style={{ width: `${(lag / max) * 100}%` }} className={lag > 300 ? 'hot' : ''} />
            </span>
            <span className="mono partitions__lag">{Math.round(lag).toLocaleString()}</span>
            <span className="mono muted partitions__owner" title={owner(p) ?? 'unassigned'}>
              {owner(p)?.split('-').pop() ?? '—'}
            </span>
          </li>
        ))}
      </ul>
      <dl className="stats">
        <Stat k="Consumers" v={`${k.members.length} / ${KAFKA.partitions} partitions`} />
        <Stat k="Oldest event" v={`${s.freshness.maxAgeS}s`} bad={!s.freshness.sloOk} />
        <Stat k="DLQ" v={`${k.dlqCount}`} />
        <Stat k="Outbox backlog" v={Math.round(k.outboxBacklog).toLocaleString()} />
        {k.lostEvents > 0 && <Stat k="Lost (dual write)" v={Math.round(k.lostEvents).toLocaleString()} bad />}
      </dl>
    </div>
  );
}
