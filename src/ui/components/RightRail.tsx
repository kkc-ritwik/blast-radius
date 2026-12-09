import { useState } from 'react';
import { BellRing, Eye, FlaskConical, ListChecks, Moon, ShieldCheck, Lightbulb, TriangleAlert, CircleCheck, RotateCcw, Play } from 'lucide-react';
import { describeFault } from '../../sim/engine';
import { CHAOS_PRESETS, SCENARIOS } from '../../sim/scenarios';
import { NODE_META } from '../../sim/topology';
import type { Command, NodeId, PatternKey, RetryPolicy } from '../../sim/types';
import { allActions, PATTERN_INFO, PATTERN_ORDER } from '../actions';
import { fmtSeconds } from '../format';
import type { Controller } from '../hooks/useSimulation';
import { Inspector } from './Inspector';

export type RailTab = 'inspect' | 'patterns' | 'runbook' | 'chaos';

interface Props {
  ctl: Controller;
  selected: NodeId | null;
  onSelect: (n: NodeId | null) => void;
  onAction: (cmd: Command) => void;
  tab: RailTab;
  setTab: (t: RailTab) => void;
  onOpenPicker: () => void;
  onOpenPostmortem: () => void;
}

function lockReason(ctl: Controller): string | null {
  const { config, sim } = ctl;
  if (config.mode === 'replay') return 'Replay: actions are re-executed from the recording.';
  if (config.mode !== 'incident' || !sim.incident) return null;
  const inc = sim.incident;
  if (inc.pagedAt === null && inc.phase === 'calm') return 'Nothing is wrong yet. Actions unlock when you are paged.';
  if (inc.ackAt === null && inc.phase !== 'mitigated' && inc.phase !== 'failed') return 'Acknowledge the page to start responding.';
  return null;
}

export function RightRail({ ctl, selected, onSelect, onAction, tab, setTab, onOpenPicker, onOpenPostmortem }: Props) {
  const locked = lockReason(ctl);
  const sandbox = ctl.config.mode === 'sandbox';
  const tabs: { id: RailTab; label: string; icon: React.ReactNode }[] = [
    { id: 'inspect', label: 'Inspect', icon: <Eye size={14} /> },
    { id: 'patterns', label: 'Patterns', icon: <ShieldCheck size={14} /> },
    { id: 'runbook', label: 'Runbook', icon: <ListChecks size={14} /> },
    ...(sandbox ? [{ id: 'chaos' as RailTab, label: 'Chaos', icon: <FlaskConical size={14} /> }] : []),
  ];
  return (
    <aside className="rail" aria-label="Response panel">
      <IncidentCard ctl={ctl} onAction={onAction} onOpenPicker={onOpenPicker} onOpenPostmortem={onOpenPostmortem} />
      <div className="tabs" role="tablist">
        {tabs.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} className={`tab ${tab === t.id ? 'tab--on' : ''}`} onClick={() => setTab(t.id)}>
            {t.icon}
            {t.label}
          </button>
        ))}
      </div>
      <div className="rail__body">
        {tab === 'inspect' && <Inspector sim={ctl.sim} node={selected} onAction={onAction} onSelect={onSelect} locked={locked} />}
        {tab === 'patterns' && <PatternsPanel ctl={ctl} onAction={onAction} locked={locked} />}
        {tab === 'runbook' && <RunbookPanel ctl={ctl} onAction={onAction} locked={locked} onSelect={(n) => { onSelect(n); setTab('inspect'); }} />}
        {tab === 'chaos' && sandbox && <ChaosPanel ctl={ctl} onAction={onAction} />}
      </div>
    </aside>
  );
}

function IncidentCard({ ctl, onAction, onOpenPicker, onOpenPostmortem }: { ctl: Controller; onAction: (c: Command) => void; onOpenPicker: () => void; onOpenPostmortem: () => void }) {
  const { sim, config } = ctl;
  const [revealed, setRevealed] = useState(0);
  const inc = sim.incident;

  if (config.mode === 'sandbox') {
    return (
      <div className="card card--sandbox">
        <div className="card__eyebrow">
          <FlaskConical size={14} /> Sandbox
        </div>
        <p className="card__text">Break things on purpose. Inject faults from <b>Chaos</b>, flip resilience <b>Patterns</b>, and watch the blast radius change.</p>
        <button className="btn btn--primary btn--sm" onClick={onOpenPicker}>
          <BellRing size={14} /> Take an incident instead
        </button>
      </div>
    );
  }

  if (config.mode === 'replay' && config.replay) {
    const startT = inc?.startTick ?? 0;
    const pct = Math.min(100, ((sim.t - startT) / Math.max(1, config.replay.e - startT)) * 100);
    return (
      <div className="card">
        <div className="card__eyebrow">
          <Play size={14} /> Replay · {config.scenario?.title}
        </div>
        <p className="card__text">Someone’s exact response, re-executed deterministically from a {config.replay.c.length}-command log.</p>
        <div className="progress">
          <i style={{ width: `${pct}%` }} />
        </div>
        <div className="card__row">
          {ctl.replayDone && (
            <button className="btn btn--primary btn--sm" onClick={onOpenPostmortem}>
              Read their postmortem
            </button>
          )}
          <button className="btn btn--sm" onClick={onOpenPicker}>
            Play it yourself
          </button>
        </div>
      </div>
    );
  }

  if (!inc) return null;
  const sc = inc.scenario;
  const sinceTrigger = Math.max(0, sim.t - inc.triggerAt);

  if (inc.phase === 'calm' && inc.pagedAt === null) {
    return (
      <div className="card card--calm">
        <div className="card__eyebrow">
          <Moon size={14} /> On call · {sim.clock()}
        </div>
        <p className="card__title">All quiet.</p>
        <p className="card__text">Watch the system while it’s healthy. Time is fast-forwarding until something breaks.</p>
        <div className="zzz" aria-hidden="true">
          <span>z</span>
          <span>z</span>
          <span>z</span>
        </div>
      </div>
    );
  }

  if (inc.phase === 'mitigated' || inc.phase === 'failed') {
    const ok = inc.phase === 'mitigated';
    return (
      <div className={`card ${ok ? 'card--good' : 'card--bad'}`}>
        <div className="card__eyebrow">
          {ok ? <CircleCheck size={14} /> : <TriangleAlert size={14} />} {ok ? 'Mitigated' : 'Escalated'} · {sc.title}
        </div>
        <p className="card__text">
          {ok ? `All SLOs green for 30s. Customer impact lasted ${fmtSeconds((inc.mitigatedAt ?? sim.t) - inc.triggerAt)}.` : 'The response window expired. The incident commander has taken over.'}
        </p>
        <div className="card__row">
          <button className="btn btn--primary btn--sm" onClick={onOpenPostmortem}>
            Read your postmortem
          </button>
          <button className="btn btn--sm" onClick={onOpenPicker}>
            <RotateCcw size={13} /> Next incident
          </button>
        </div>
      </div>
    );
  }

  const alert = inc.pageAlert ? sim.alerts[inc.pageAlert] : null;
  const acked = inc.ackAt !== null;
  return (
    <div className={`card ${acked ? 'card--active' : 'card--paging'}`}>
      <div className="card__eyebrow">
        <BellRing size={14} /> {acked ? 'Incident in progress' : 'You are being paged'} · {sc.difficulty}
      </div>
      <p className="card__title mono">{alert?.name ?? 'SLO burn'}</p>
      <p className="card__text">{alert?.summary}</p>
      {!acked ? (
        <button className="btn btn--danger btn--block" onClick={() => onAction({ type: 'ack' })}>
          Acknowledge page <kbd>A</kbd>
        </button>
      ) : (
        <>
          <div className="objective">
            <div className="objective__label">
              Goal: every SLO green for 30s <span className="mono">{inc.greenStreak}/30s</span>
            </div>
            <div className="progress progress--good">
              <i style={{ width: `${(inc.greenStreak / 30) * 100}%` }} />
            </div>
          </div>
          <div className="timers">
            <span>
              impact <b className="mono">{fmtSeconds(sinceTrigger)}</b>
            </span>
            <span>
              ack <b className="mono">{fmtSeconds(inc.ackAt !== null && inc.pagedAt !== null ? inc.ackAt - inc.pagedAt : null)}</b>
            </span>
            <span>
              budget <b className="mono">{inc.impact.budgetPct.toFixed(2)}%</b>
            </span>
          </div>
          <div className="hints">
            {sc.hints.slice(0, revealed).map((h, i) => (
              <p key={i} className="hint">
                <Lightbulb size={13} /> {h}
              </p>
            ))}
            {revealed < sc.hints.length && (
              <button
                className="btn btn--ghost btn--xs"
                onClick={() => {
                  setRevealed((r) => r + 1);
                  onAction({ type: 'hint' });
                }}
              >
                <Lightbulb size={13} /> {revealed === 0 ? 'Need a hint? (−50 pts)' : 'Another hint (−50 pts)'}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function PatternsPanel({ ctl, onAction, locked }: { ctl: Controller; onAction: (c: Command) => void; locked: string | null }) {
  const p = ctl.sim.patterns;
  return (
    <div className="patterns">
      <p className="muted small">Resilience settings, pushed live as dynamic config. Each one changes the model’s behaviour, not just a label.</p>
      {locked && <p className="locked-note">{locked}</p>}
      {PATTERN_ORDER.map((key) => {
        const info = PATTERN_INFO[key];
        if (key === 'retries') {
          return (
            <div key={key} className="pattern">
              <div className="pattern__row">
                <span className="pattern__label">{info.label}</span>
                <div className="seg" role="radiogroup" aria-label="Retry policy">
                  {(['off', 'naive', 'smart'] as RetryPolicy[]).map((v) => (
                    <button key={v} role="radio" aria-checked={p.retries === v} className={`seg__btn ${p.retries === v ? 'seg__btn--on' : ''}`} disabled={!!locked} onClick={() => onAction({ type: 'setPattern', key, value: v })}>
                      {v}
                    </button>
                  ))}
                </div>
              </div>
              <p className="pattern__detail">{info.detail}</p>
            </div>
          );
        }
        const on = p[key as Exclude<PatternKey, 'retries'>] as boolean;
        return (
          <div key={key} className="pattern">
            <div className="pattern__row">
              <span className="pattern__label">{info.label}</span>
              <button
                role="switch"
                aria-checked={on}
                aria-label={info.label}
                className={`switch ${on ? 'switch--on' : ''}`}
                disabled={!!locked}
                onClick={() => onAction({ type: 'setPattern', key, value: !on })}
              >
                <i />
              </button>
            </div>
            <p className="pattern__detail">{info.detail}</p>
          </div>
        );
      })}
    </div>
  );
}

function RunbookPanel({ ctl, onAction, locked, onSelect }: { ctl: Controller; onAction: (c: Command) => void; locked: string | null; onSelect: (n: NodeId) => void }) {
  const actions = allActions(ctl.sim);
  const groups = ['Kubernetes', 'Data', 'Traffic', 'Messaging'] as const;
  return (
    <div className="runbook">
      <p className="muted small">
        Every remediation available to on-call. Press <kbd>Ctrl</kbd>+<kbd>K</kbd> to search them.
      </p>
      {locked && <p className="locked-note">{locked}</p>}
      {groups.map((g) => {
        const list = actions.filter((a) => a.group === g);
        if (!list.length) return null;
        const nodes = [...new Set(list.map((a) => a.node))];
        return (
          <div key={g} className="runbook__group">
            <h4 className="rail-label">{g}</h4>
            {nodes.map((n) => (
              <div key={n} className="runbook__item">
                <button className="linklike mono runbook__node" onClick={() => onSelect(n)}>
                  {NODE_META[n].label}
                </button>
                <div className="runbook__btns">
                  {list
                    .filter((a) => a.node === n)
                    .map((a) => (
                      <button
                        key={a.id}
                        className="btn btn--xs"
                        disabled={!a.available || !!locked}
                        title={a.available ? a.description : a.unavailableReason}
                        onClick={() => onAction(a.cmd)}
                      >
                        {a.label}
                      </button>
                    ))}
                </div>
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

function ChaosPanel({ ctl, onAction }: { ctl: Controller; onAction: (c: Command) => void }) {
  const active = ctl.sim.faults;
  return (
    <div className="chaos">
      <p className="muted small">Inject a failure and watch it propagate. Then try the same fault with different patterns.</p>
      <div className="chaos__grid">
        {CHAOS_PRESETS.map((p) => (
          <button key={p.id} className="btn btn--action" onClick={() => onAction({ type: 'inject', fault: p.fault })}>
            <span>{p.label}</span>
            <small>{p.description}</small>
          </button>
        ))}
      </div>
      <h4 className="rail-label">Active faults</h4>
      {active.length === 0 ? (
        <p className="muted small">None.</p>
      ) : (
        <ul className="faults">
          {active.map((f) => (
            <li key={f.id}>
              {describeFault(f.fault)}
              <span className="muted mono">{Number.isFinite(f.until) ? ` · ${f.until - ctl.sim.t}s left` : ' · until cleared'}</span>
            </li>
          ))}
        </ul>
      )}
      <button className="btn btn--sm" onClick={() => onAction({ type: 'clearFaults' })}>
        Clear all faults
      </button>
      <p className="muted small">Want a guided version? There are {SCENARIOS.length} scored incidents.</p>
    </div>
  );
}
