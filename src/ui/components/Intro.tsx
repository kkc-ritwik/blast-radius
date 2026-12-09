import { ArrowRight, Code2, FlaskConical, LayoutGrid } from 'lucide-react';
import { AUTHOR } from '../../config/author';
import { SCENARIOS } from '../../sim/scenarios';
import { Logo } from './TopBar';

interface Props {
  onTakePage: () => void;
  onPick: () => void;
  onSandbox: () => void;
  completed: number;
}

export function Intro({ onTakePage, onPick, onSandbox, completed }: Props) {
  return (
    <div className="intro" role="dialog" aria-modal="true" aria-labelledby="intro-title">
      <div className="intro__inner">
        <div className="intro__brand">
          <Logo size={26} />
          <span>Blast Radius</span>
          <span className="intro__tag">a production incident simulator</span>
        </div>

        <div className="intro__hero">
          <div>
            <p className="intro__time mono" aria-hidden="true">
              03<span className="blink">:</span>07 AM
            </p>
            <h1 id="intro-title" className="intro__title">
              Your phone is buzzing.
            </h1>
            <p className="intro__lede">
              Production is running live in this tab: six services on Kubernetes (.NET&nbsp;9 and Spring&nbsp;Boot) with PostgreSQL, Redis and Kafka behind them. The failures behave
              the way real ones do: retry storms, connection-pool exhaustion, cache stampedes, poison messages. You’re on call. Find the fault, contain the blast radius, and get a
              graded postmortem.
            </p>
            <div className="intro__cta">
              <button className="btn btn--primary btn--lg" onClick={onTakePage} data-autofocus>
                Take the page <ArrowRight size={16} />
              </button>
              <button className="btn btn--lg" onClick={onPick}>
                <LayoutGrid size={16} /> Pick an incident
              </button>
              <button className="btn btn--ghost btn--lg" onClick={onSandbox}>
                <FlaskConical size={16} /> Open the sandbox
              </button>
            </div>
            <ul className="intro__facts">
              <li>
                <b>{SCENARIOS.length}</b> scored incidents{completed > 0 ? ` (${completed} solved)` : ''}
              </li>
              <li>
                <b>10</b> resilience patterns you can toggle live
              </li>
              <li>
                <b>Deterministic</b> engine, so every run can be replayed from a link
              </li>
              <li>
                <b>No backend</b>: it all runs in your browser
              </li>
            </ul>
          </div>

          <div className="phone" aria-hidden="true">
            <div className="phone__notch" />
            <div className="phone__time mono">3:07</div>
            <div className="phone__date">Saturday</div>
            <div className="notif">
              <div className="notif__head">
                <span className="notif__app">
                  <i /> ON-CALL
                </span>
                <span>now</span>
              </div>
              <div className="notif__title mono">[FIRING] CheckoutAvailabilityBurnRate</div>
              <div className="notif__body">Checkout availability SLO (99.9%) is burning its error budget at 175×. orders-api error rate 17.5%.</div>
            </div>
            <div className="notif notif--muted">
              <div className="notif__head">
                <span className="notif__app">
                  <i /> ON-CALL
                </span>
                <span>1m ago</span>
              </div>
              <div className="notif__title mono">[FIRING] KubePodCrashLooping</div>
              <div className="notif__body">orders-api-6f8d9c7b54-x2kq9: 3 restarts (OOMKilled)</div>
            </div>
          </div>
        </div>

        <footer className="intro__footer">
          <span>
            Built by <b>{AUTHOR.name}</b>, {AUTHOR.role}.
          </span>
          <span className="intro__links">
            {AUTHOR.links.github && (
              <a href={AUTHOR.links.github} target="_blank" rel="noreferrer">
                GitHub
              </a>
            )}
            {AUTHOR.links.linkedin && (
              <a href={AUTHOR.links.linkedin} target="_blank" rel="noreferrer">
                LinkedIn
              </a>
            )}
            {AUTHOR.links.portfolio && (
              <a href={AUTHOR.links.portfolio} target="_blank" rel="noreferrer">
                Portfolio
              </a>
            )}
            {AUTHOR.links.source && (
              <a href={AUTHOR.links.source} target="_blank" rel="noreferrer">
                <Code2 size={14} /> Source
              </a>
            )}
          </span>
        </footer>
      </div>
    </div>
  );
}
