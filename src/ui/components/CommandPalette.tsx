import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { Search } from 'lucide-react';
import { SCENARIOS } from '../../sim/scenarios';
import { NODE_META } from '../../sim/topology';
import type { Command, NodeId, PatternKey, RetryPolicy } from '../../sim/types';
import { allActions, PATTERN_INFO, PATTERN_ORDER } from '../actions';
import type { Controller } from '../hooks/useSimulation';
import { Modal } from './Modal';
import type { BottomTab } from './BottomPanel';

export interface PaletteHandlers {
  onAction: (cmd: Command) => void;
  onSelect: (n: NodeId) => void;
  onPlay: (id: string) => void;
  onSandbox: () => void;
  onBottomTab: (t: BottomTab) => void;
  onHow: () => void;
  onAbout: () => void;
  onPostmortem: () => void;
}

interface Item {
  id: string;
  group: string;
  label: string;
  hint?: string;
  disabled?: boolean;
  run: () => void;
}

export function CommandPalette({ ctl, onClose, h }: { ctl: Controller; onClose: () => void; h: PaletteHandlers }) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const { sim, config } = ctl;

  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    if (sim.incident && sim.incident.pagedAt !== null && sim.incident.ackAt === null && config.mode === 'incident') {
      out.push({ id: 'ack', group: 'Respond', label: 'Acknowledge the page', hint: 'A', run: () => h.onAction({ type: 'ack' }) });
    }
    for (const a of allActions(sim)) {
      out.push({
        id: a.id,
        group: 'Respond',
        label: `${NODE_META[a.node].label}: ${a.label}`,
        hint: a.available ? a.description : a.unavailableReason,
        disabled: !a.available,
        run: () => h.onAction(a.cmd),
      });
    }
    for (const key of PATTERN_ORDER) {
      if (key === 'retries') {
        for (const v of ['off', 'naive', 'smart'] as RetryPolicy[]) {
          if (sim.patterns.retries === v) continue;
          out.push({ id: `retries-${v}`, group: 'Patterns', label: `Retries: ${v}`, hint: PATTERN_INFO.retries.detail, run: () => h.onAction({ type: 'setPattern', key, value: v }) });
        }
        continue;
      }
      const on = sim.patterns[key as Exclude<PatternKey, 'retries'>] as boolean;
      out.push({
        id: `pattern-${key}`,
        group: 'Patterns',
        label: `${on ? 'Turn off' : 'Turn on'} ${PATTERN_INFO[key].label.toLowerCase()}`,
        hint: PATTERN_INFO[key].detail,
        run: () => h.onAction({ type: 'setPattern', key, value: !on }),
      });
    }
    for (const id of Object.keys(NODE_META) as NodeId[]) {
      out.push({ id: `inspect-${id}`, group: 'Inspect', label: `Inspect ${NODE_META[id].label}`, hint: NODE_META[id].tech, run: () => h.onSelect(id) });
    }
    for (const t of ['signals', 'logs', 'traces', 'events', 'alerts'] as BottomTab[]) {
      out.push({ id: `tab-${t}`, group: 'View', label: `Show ${t}`, run: () => h.onBottomTab(t) });
    }
    out.push({ id: 'pause', group: 'View', label: ctl.paused ? 'Resume simulation' : 'Pause simulation', hint: 'Space', run: () => ctl.setPaused((p) => !p) });
    if (sim.incident && (sim.incident.phase === 'mitigated' || sim.incident.phase === 'failed' || ctl.replayDone)) {
      out.push({ id: 'pm', group: 'View', label: 'Read the postmortem', run: h.onPostmortem });
    }
    out.push({ id: 'how', group: 'View', label: 'How it works', run: h.onHow });
    out.push({ id: 'about', group: 'View', label: 'About the author', run: h.onAbout });
    for (const s of SCENARIOS) {
      out.push({ id: `play-${s.id}`, group: 'Incidents', label: `Start incident: ${s.title}`, hint: `${s.difficulty} · ${s.teaser}`, run: () => h.onPlay(s.id) });
    }
    out.push({ id: 'sandbox', group: 'Incidents', label: 'Open the sandbox', run: h.onSandbox });
    return out;
    // Rebuilt on open and when the simulation advances.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sim, ctl.version, ctl.paused, config.mode]);

  const filtered = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return items;
    return items.filter((it) => {
      const hay = `${it.group} ${it.label} ${it.hint ?? ''}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }, [items, query]);

  const clamped = Math.min(cursor, Math.max(0, filtered.length - 1));
  const activeId = filtered[clamped]?.id;

  useEffect(() => {
    if (activeId) document.getElementById(`pal-${activeId}`)?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);

  const run = (it: Item | undefined) => {
    if (!it || it.disabled) return;
    onClose();
    it.run();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor((c) => Math.min(filtered.length - 1, c + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor((c) => Math.max(0, c - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      run(filtered[clamped]);
    }
  };

  let lastGroup = '';
  return (
    <Modal label="Command palette" onClose={onClose} className="palette" closable>
      <label className="palette__input">
        <Search size={16} aria-hidden="true" />
        <input
          data-autofocus
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setCursor(0);
          }}
          onKeyDown={onKeyDown}
          placeholder="Type a command: roll back, pgbouncer, breakers, logs…"
          aria-label="Search commands"
          aria-controls="palette-list"
          aria-activedescendant={filtered[clamped] ? `pal-${filtered[clamped].id}` : undefined}
        />
      </label>
      <ul className="palette__list" id="palette-list" role="listbox">
        {filtered.length === 0 && <li className="muted small empty">No matching commands.</li>}
        {filtered.map((it, i) => {
          const header = it.group !== lastGroup ? it.group : null;
          lastGroup = it.group;
          return (
            <li key={it.id} role="presentation">
              {header && <div className="palette__group">{header}</div>}
              <div
                id={`pal-${it.id}`}
                role="option"
                aria-selected={i === clamped}
                aria-disabled={it.disabled}
                className={`palette__item ${i === clamped ? 'palette__item--on' : ''} ${it.disabled ? 'palette__item--off' : ''}`}
                onMouseMove={() => setCursor(i)}
                onClick={() => run(it)}
              >
                <span>{it.label}</span>
                {it.hint && <small>{it.hint}</small>}
              </div>
            </li>
          );
        })}
      </ul>
      <div className="palette__foot muted small">
        <span>
          <kbd>↑</kbd> <kbd>↓</kbd> to move
        </span>
        <span>
          <kbd>Enter</kbd> to run
        </span>
        <span>
          <kbd>Esc</kbd> to close
        </span>
      </div>
    </Modal>
  );
}
