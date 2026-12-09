import { BookOpen, Command as CommandIcon, FastForward, LayoutGrid, Pause, Play } from 'lucide-react';
import { AUTHOR } from '../../config/author';
import { SPEEDS } from '../hooks/useSimulation';
import type { Controller } from '../hooks/useSimulation';

interface Props {
  ctl: Controller;
  onHome: () => void;
  onOpenPicker: () => void;
  onOpenPalette: () => void;
  onOpenHow: () => void;
  onOpenAbout: () => void;
}

export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" className="logo">
      <circle cx="16" cy="16" r="14" fill="none" stroke="currentColor" strokeOpacity="0.28" strokeWidth="2" />
      <circle cx="16" cy="16" r="9" fill="none" stroke="currentColor" strokeOpacity="0.55" strokeWidth="2" />
      <circle cx="16" cy="16" r="4" fill="#f45c5c" />
    </svg>
  );
}

export function TopBar({ ctl, onHome, onOpenPicker, onOpenPalette, onOpenHow, onOpenAbout }: Props) {
  const { sim, config } = ctl;
  const paging = Object.values(sim.alerts).some((a) => a.state === 'firing' && a.severity === 'page');
  const modeLabel =
    config.mode === 'sandbox' ? 'Sandbox' : config.mode === 'replay' ? `Replay · ${config.scenario?.title ?? ''}` : `Incident · ${config.scenario?.title ?? ''}`;

  return (
    <header className="topbar">
      <button className="brand" onClick={onHome} title="Back to the start screen">
        <Logo />
        <span className="brand__name">Blast Radius</span>
      </button>
      <span className={`mode mode--${config.mode}`}>{modeLabel}</span>

      <div className="topbar__center">
        <span className={`clock ${paging ? 'clock--paging' : ''}`} title="Simulated wall clock">
          <span className="clock__dot" aria-hidden="true" />
          <span className="mono">{sim.clock()}</span>
        </span>
        {ctl.fastForwarding && !ctl.paused && (
          <span className="ff" title="Time runs at 8× until something breaks">
            <FastForward size={13} /> <span>fast-forward until paged</span>
          </span>
        )}
        <div className="speed" role="group" aria-label="Simulation speed">
          <button className="icon-btn" onClick={() => ctl.setPaused((p) => !p)} aria-label={ctl.paused ? 'Resume (Space)' : 'Pause (Space)'} title={ctl.paused ? 'Resume (Space)' : 'Pause (Space)'}>
            {ctl.paused ? <Play size={14} /> : <Pause size={14} />}
          </button>
          {SPEEDS.map((s, i) => (
            <button
              key={s}
              className={`seg__btn ${ctl.speed === s && !ctl.paused ? 'seg__btn--on' : ''}`}
              onClick={() => {
                ctl.setSpeed(s);
                ctl.setPaused(false);
              }}
              title={`${s}× (${i + 1})`}
              aria-pressed={ctl.speed === s}
            >
              {s}×
            </button>
          ))}
        </div>
      </div>

      <nav className="topbar__right">
        <button className="btn btn--ghost btn--sm" onClick={onOpenPicker} aria-label="Incidents" title="Pick an incident">
          <LayoutGrid size={14} /> <span className="hide-md">Incidents</span>
        </button>
        <button className="btn btn--ghost btn--sm" onClick={onOpenPalette} aria-label="Command palette" title="Command palette (Ctrl+K)">
          <CommandIcon size={14} /> <kbd>Ctrl K</kbd>
        </button>
        <button className="btn btn--ghost btn--sm" onClick={onOpenHow} aria-label="How it works" title="How it works (?)">
          <BookOpen size={14} /> <span className="hide-md">How it works</span>
        </button>
        <button className="byline" onClick={onOpenAbout}>
          Built by <b>{AUTHOR.name}</b>
        </button>
      </nav>
    </header>
  );
}
