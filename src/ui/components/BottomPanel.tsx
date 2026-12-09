import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Activity, ArrowDownToLine, History, ScrollText, Search, Siren, Waypoints, X } from 'lucide-react';
import type { Simulation } from '../../sim/engine';
import { NODE_META, SLO } from '../../sim/topology';
import type { Trace } from '../../sim/traces';
import type { LogLine, NodeId } from '../../sim/types';
import { fmtMs } from '../format';
import type { Controller } from '../hooks/useSimulation';
import { Signals } from './Signals';

export type BottomTab = 'signals' | 'logs' | 'traces' | 'events' | 'alerts';

interface Props {
  ctl: Controller;
  tab: BottomTab;
  setTab: (t: BottomTab) => void;
  selected: NodeId | null;
  onSelect: (n: NodeId | null) => void;
}

export function BottomPanel({ ctl, tab, setTab, selected, onSelect }: Props) {
  const { sim } = ctl;
  const [pinned, setPinned] = useState<Trace | null>(null);
  const firing = Object.values(sim.alerts).filter((a) => a.state === 'firing').length;
  const recentErrors = countRecentErrors(sim);

  const tabs: { id: BottomTab; label: string; icon: ReactNode; badge?: ReactNode }[] = [
    { id: 'signals', label: 'Signals', icon: <Activity size={14} /> },
    { id: 'logs', label: 'Logs', icon: <ScrollText size={14} />, badge: recentErrors > 0 ? <span className="count count--bad">{recentErrors > 99 ? '99+' : recentErrors}</span> : null },
    { id: 'traces', label: 'Traces', icon: <Waypoints size={14} /> },
    { id: 'events', label: 'Events', icon: <History size={14} /> },
    { id: 'alerts', label: 'Alerts', icon: <Siren size={14} />, badge: firing > 0 ? <span className="count count--bad">{firing}</span> : null },
  ];

  const openTraceFromLog = (l: LogLine) => {
    const tr = traceForLog(ctl, l);
    if (tr) {
      setPinned(tr);
      setTab('traces');
    }
  };

  return (
    <section className="bottom" aria-label="Telemetry">
      <div className="tabs tabs--bottom" role="tablist">
        {tabs.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} className={`tab ${tab === t.id ? 'tab--on' : ''}`} onClick={() => setTab(t.id)}>
            {t.icon}
            {t.label}
            {t.badge}
          </button>
        ))}
        <span className="tabs__spacer" />
        {selected && (
          <button className="scope-chip" onClick={() => onSelect(null)} title="Clear selection">
            scope: <span className="mono">{NODE_META[selected].label}</span> <X size={12} />
          </button>
        )}
      </div>
      <div className="bottom__body">
        {tab === 'signals' && <Signals sim={sim} node={selected} onClear={() => onSelect(null)} />}
        {tab === 'logs' && <LogsPanel sim={sim} selected={selected} onTrace={openTraceFromLog} />}
        {tab === 'traces' && <TracesPanel ctl={ctl} pinned={pinned} setPinned={setPinned} />}
        {tab === 'events' && <EventsPanel sim={sim} onSelect={onSelect} />}
        {tab === 'alerts' && <AlertsPanel sim={sim} />}
      </div>
    </section>
  );
}

function countRecentErrors(sim: Simulation): number {
  let n = 0;
  for (let i = sim.logs.length - 1; i >= 0; i--) {
    const l = sim.logs[i];
    if (l.t < sim.t - 30) break;
    if (l.level === 'ERROR' || l.level === 'FATAL') n++;
  }
  return n;
}

/* ------------------------------------------------------------------ */
/* Logs                                                                */
/* ------------------------------------------------------------------ */

type LevelFilter = 'all' | 'warn' | 'error';
const LEVEL_RANK: Record<LogLine['level'], number> = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3, FATAL: 4 };
const SOURCE_OPTIONS: LogLine['node'][] = [...(Object.keys(NODE_META) as NodeId[]), 'k8s', 'deploy', 'alertmanager'];
const sourceLabel = (n: LogLine['node']) => (n in NODE_META ? NODE_META[n as NodeId].label : n);

function LogsPanel({ sim, selected, onTrace }: { sim: Simulation; selected: NodeId | null; onTrace: (l: LogLine) => void }) {
  const [level, setLevel] = useState<LevelFilter>('all');
  const [source, setSource] = useState<string>('auto');
  const [query, setQuery] = useState('');
  const [follow, setFollow] = useState(true);
  const scroller = useRef<HTMLDivElement>(null);
  const lastId = sim.logs.length ? sim.logs[sim.logs.length - 1].id : 0;

  const effectiveSource = source === 'auto' ? selected : source === 'all' ? null : source;
  const lines = useMemo(() => {
    const q = query.trim().toLowerCase();
    const min = level === 'error' ? 3 : level === 'warn' ? 2 : 0;
    const out: LogLine[] = [];
    for (let i = sim.logs.length - 1; i >= 0 && out.length < 400; i--) {
      const l = sim.logs[i];
      if (LEVEL_RANK[l.level] < min) continue;
      if (effectiveSource && l.node !== effectiveSource) continue;
      if (q && !l.message.toLowerCase().includes(q) && !l.source.toLowerCase().includes(q)) continue;
      out.push(l);
    }
    return out.reverse();
    // lastId stands in for the mutable log array.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sim, lastId, level, effectiveSource, query]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [lines, follow]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
    if (!atBottom && follow) setFollow(false);
    if (atBottom && !follow) setFollow(true);
  };

  return (
    <div className="logs">
      <div className="toolbar">
        <div className="seg" role="radiogroup" aria-label="Minimum level">
          {(['all', 'warn', 'error'] as LevelFilter[]).map((v) => (
            <button key={v} role="radio" aria-checked={level === v} className={`seg__btn ${level === v ? 'seg__btn--on' : ''}`} onClick={() => setLevel(v)}>
              {v === 'all' ? 'all' : v === 'warn' ? 'warn+' : 'error+'}
            </button>
          ))}
        </div>
        <select className="select" value={source} onChange={(e) => setSource(e.target.value)} aria-label="Source">
          <option value="auto">{selected ? `follow map: ${NODE_META[selected].label}` : 'follow map selection'}</option>
          <option value="all">all sources</option>
          {SOURCE_OPTIONS.map((n) => (
            <option key={n} value={n}>
              {sourceLabel(n)}
            </option>
          ))}
        </select>
        <label className="search">
          <Search size={13} aria-hidden="true" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search logs (e.g. timeout, 53300, OOM)" aria-label="Search logs" />
        </label>
        <button className={`btn btn--xs ${follow ? 'btn--on' : ''}`} onClick={() => setFollow((f) => !f)} aria-pressed={follow} title="Follow new lines">
          <ArrowDownToLine size={13} /> follow
        </button>
      </div>
      <div className="logs__body" ref={scroller} onScroll={onScroll} role="log" aria-live="off">
        {lines.length === 0 && <p className="muted small empty">No log lines match.</p>}
        {lines.map((l) => (
          <div key={l.id} className={`log log--${l.level.toLowerCase()}`}>
            <span className="log__time">{sim.clock(l.t)}</span>
            <span className={`log__lvl log__lvl--${l.level.toLowerCase()}`}>{l.level}</span>
            <span className="log__src" title={l.source}>
              {l.source}
            </span>
            <span className="log__msg">{l.message}</span>
            {l.traceId && (
              <button className="log__trace" onClick={() => onTrace(l)} title={`Open trace ${l.traceId}`}>
                trace
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

const journeyFor = (l: LogLine): 'browse' | 'checkout' => {
  if (l.node === 'catalog' || l.node === 'redis' || l.node === 'pgReplica') return 'browse';
  if (l.node === 'gateway') return /orders|checkout/i.test(l.message) ? 'checkout' : 'browse';
  return 'checkout';
};

/** Find a sampled trace for the log line's moment whose outcome matches the line. */
function traceForLog(ctl: Controller, l: LogLine): Trace | null {
  const want = LEVEL_RANK[l.level] >= 2 ? 'error' : 'ok';
  let fallback: Trace | null = null;
  for (let salt = 1; salt <= 40; salt++) {
    const tr = ctl.traceAt(journeyFor(l), l.t, l.id * 101 + salt);
    if (!tr) return null;
    fallback ??= tr;
    if (tr.status === want) return { ...tr, id: l.traceId ?? tr.id };
  }
  return fallback && { ...fallback, id: l.traceId ?? fallback.id };
}

/* ------------------------------------------------------------------ */
/* Traces                                                              */
/* ------------------------------------------------------------------ */

type TraceFilter = 'all' | 'errors' | 'slow';
const ROUTE = { browse: 'GET /api/products/{id}', checkout: 'POST /api/checkout' };
const isSlow = (t: Trace) => t.duration > SLO[t.journey].p99Ms;

function TracesPanel({ ctl, pinned, setPinned }: { ctl: Controller; pinned: Trace | null; setPinned: (t: Trace | null) => void }) {
  const [filter, setFilter] = useState<TraceFilter>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const list = ctl.traces.filter((t) => (filter === 'errors' ? t.status === 'error' : filter === 'slow' ? isSlow(t) : true));
  const active = pinned && (selectedId === null || selectedId === pinned.id) ? pinned : (ctl.traces.find((t) => t.id === selectedId) ?? pinned ?? list[0] ?? null);

  return (
    <div className="traces">
      <div className="traces__list">
        <div className="toolbar">
          <div className="seg" role="radiogroup" aria-label="Trace filter">
            {(['all', 'errors', 'slow'] as TraceFilter[]).map((v) => (
              <button key={v} role="radio" aria-checked={filter === v} className={`seg__btn ${filter === v ? 'seg__btn--on' : ''}`} onClick={() => setFilter(v)}>
                {v}
              </button>
            ))}
          </div>
        </div>
        <ul>
          {pinned && (
            <li>
              <TraceRow t={pinned} clock={(t) => ctl.sim.clock(t)} active={active?.id === pinned.id} onClick={() => setSelectedId(pinned.id)} pinned onUnpin={() => setPinned(null)} />
            </li>
          )}
          {list.map((t) => (
            <li key={t.id}>
              <TraceRow t={t} clock={(x) => ctl.sim.clock(x)} active={active?.id === t.id} onClick={() => setSelectedId(t.id)} />
            </li>
          ))}
          {list.length === 0 && !pinned && <li className="muted small empty">No traces yet.</li>}
        </ul>
      </div>
      <div className="traces__detail">{active ? <Waterfall trace={active} clock={(t) => ctl.sim.clock(t)} /> : <p className="muted small empty">Sampled traces appear here every few seconds.</p>}</div>
    </div>
  );
}

function TraceRow({ t, clock, active, onClick, pinned, onUnpin }: { t: Trace; clock: (t: number) => string; active: boolean; onClick: () => void; pinned?: boolean; onUnpin?: () => void }) {
  return (
    <div className={`trace-row ${active ? 'trace-row--on' : ''}`}>
      <button className="trace-row__main" onClick={onClick}>
        <span className={`dot dot--${t.status === 'error' ? 'bad' : isSlow(t) ? 'warn' : 'ok'}`} aria-hidden="true" />
        <span className="mono trace-row__time">{clock(t.t)}</span>
        <span className="trace-row__route">{t.journey}</span>
        <span className={`mono trace-row__dur ${isSlow(t) ? 'bad' : ''}`}>{fmtMs(t.duration)}</span>
        <span className="sr-only">{t.status === 'error' ? 'failed' : 'succeeded'}</span>
      </button>
      {pinned && (
        <button className="trace-row__pin" onClick={onUnpin} title="Opened from a log line. Click to unpin." aria-label="Unpin trace opened from log">
          log <X size={11} />
        </button>
      )}
    </div>
  );
}

function Waterfall({ trace, clock }: { trace: Trace; clock: (t: number) => string }) {
  const total = Math.max(trace.duration, ...trace.spans.map((s) => s.start + s.duration), 1);
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  return (
    <div className="waterfall">
      <div className="waterfall__head">
        <span className={`badge badge--${trace.status === 'error' ? 'critical' : 'ok'}`}>{trace.status === 'error' ? '✕ failed' : '● ok'}</span>
        <span className="mono">{ROUTE[trace.journey]}</span>
        <span className="mono muted">{fmtMs(trace.duration)}</span>
        <span className="mono muted">{clock(trace.t)}</span>
        <span className="mono muted waterfall__id" title="trace id">
          {trace.id}
        </span>
      </div>
      <div className="waterfall__axis" aria-hidden="true">
        {ticks.map((f) => (
          <span key={f} style={{ left: `calc(var(--wf-label) + (100% - var(--wf-label)) * ${f})` }}>
            {fmtMs(total * f)}
          </span>
        ))}
      </div>
      <ol className="waterfall__spans">
        {trace.spans.map((s) => {
          const left = (s.start / total) * 100;
          const end = ((s.start + s.duration) / total) * 100;
          // Long bars carry their label inside; short ones put it just after the bar.
          const inside = end > 65 && end - left > 30;
          const text = `${fmtMs(s.duration)}${s.note ? ` · ${s.note}` : s.status !== 'ok' ? ` · ${s.status}` : ''}`;
          return (
            <li key={s.id} className={`span span--${s.status}`}>
              <span className="span__label" style={{ paddingLeft: `${s.depth * 12}px` }} title={`${NODE_META[s.node].label} · ${s.name}`}>
                <b className="mono">{NODE_META[s.node].label}</b> <span className="muted">{s.name}</span>
              </span>
              <span className="span__track">
                <i style={{ left: `${left}%`, width: `${Math.max(0.4, end - left)}%` }} />
                <em className={inside ? 'span__in' : ''} style={inside ? { right: `${100 - end}%` } : { left: `${end}%` }}>
                  {text}
                </em>
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Events & alerts                                                     */
/* ------------------------------------------------------------------ */

const SEV_ICON: Record<string, string> = { good: '●', info: '○', warn: '▲', critical: '✕' };

function EventsPanel({ sim, onSelect }: { sim: Simulation; onSelect: (n: NodeId) => void }) {
  const [hideRoutine, setHideRoutine] = useState(true);
  const events = sim.events.filter((e) => !hideRoutine || (e.kind !== 'system' && !(e.kind === 'k8s' && e.severity === 'info'))).slice(-200).reverse();
  return (
    <div className="events">
      <div className="toolbar">
        <label className="check">
          <input type="checkbox" checked={hideRoutine} onChange={(e) => setHideRoutine(e.target.checked)} /> hide routine Kubernetes events
        </label>
      </div>
      <ol className="events__list">
        {events.length === 0 && <li className="muted small empty">Nothing has happened yet.</li>}
        {events.map((e) => (
          <li key={e.id} className={`ev ev--${e.severity}`}>
            <span className="ev__icon" aria-hidden="true">
              {SEV_ICON[e.severity]}
            </span>
            <span className="ev__time mono">{sim.clock(e.t)}</span>
            <span className={`ev__kind ev__kind--${e.kind}`}>{e.kind}</span>
            <span className="ev__title">
              {e.title}
              {e.detail && <span className="ev__detail"> · {e.detail}</span>}
            </span>
            {e.node && (
              <button className="linklike mono ev__node" onClick={() => onSelect(e.node!)}>
                {NODE_META[e.node].label}
              </button>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

const STATE_RANK = { firing: 0, pending: 1, inactive: 2 } as const;

function AlertsPanel({ sim }: { sim: Simulation }) {
  const alerts = Object.values(sim.alerts).sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state] || (a.severity === b.severity ? 0 : a.severity === 'page' ? -1 : 1));
  return (
    <div className="alerts">
      <table className="alerts__table">
        <thead>
          <tr>
            <th>state</th>
            <th>alert</th>
            <th>severity</th>
            <th>value</th>
            <th>since</th>
            <th>fired</th>
          </tr>
        </thead>
        <tbody>
          {alerts.map((a) => (
            <tr key={a.id} className={`alert alert--${a.state}`}>
              <td>
                <span className={`alert__state alert__state--${a.state}`}>{a.state}</span>
              </td>
              <td>
                <div className="mono">{a.name}</div>
                <div className="muted small">{a.summary}</div>
              </td>
              <td>
                <span className={`sev sev--${a.severity}`}>{a.severity}</span>
              </td>
              <td className="mono small">{a.state === 'inactive' ? '—' : a.value}</td>
              <td className="mono small">{a.state === 'inactive' ? '—' : sim.clock(a.since)}</td>
              <td className="mono small">{a.firedCount}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
