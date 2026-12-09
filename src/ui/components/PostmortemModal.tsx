import { useMemo } from 'react';
import { ClipboardCopy, Download, FlaskConical, Link2, RotateCcw, SkipForward } from 'lucide-react';
import type { Simulation } from '../../sim/engine';
import { buildPostmortem, postmortemToMarkdown } from '../../sim/postmortem';
import type { Outcome } from '../../sim/scoring';
import { fmtCount, fmtMoney, fmtSeconds } from '../format';
import { Modal } from './Modal';

interface Props {
  sim: Simulation;
  isReplay: boolean;
  onClose: () => void;
  onCopy: (text: string, what: string) => void;
  onCopyReplay: () => void;
  onRetry: () => void;
  onNext: () => void;
  onSandbox: () => void;
}

const OUTCOME: Record<Outcome, string> = {
  mitigated: 'Mitigated',
  averted: 'Averted before the page',
  'self-healed': 'Recovered on its own',
  escalated: 'Escalated',
  'in-progress': 'In progress',
};

export function PostmortemModal({ sim, isReplay, onClose, onCopy, onCopyReplay, onRetry, onNext, onSandbox }: Props) {
  // Snapshot at open time; the simulation keeps running behind the modal.
  const pm = useMemo(() => buildPostmortem(sim), [sim]);
  if (!pm) return null;
  const c = pm.card;
  const md = postmortemToMarkdown(pm);

  const download = () => {
    const blob = new Blob([md], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `postmortem-${pm.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <Modal label={`Postmortem: ${pm.title}`} onClose={onClose} className="modal--wide postmortem">
      <header className="pm__head">
        <div className={`grade grade--${c.grade}`} aria-label={`Grade ${c.grade}`}>
          {c.grade}
        </div>
        <div className="pm__headtext">
          <p className="pm__eyebrow">
            Blameless postmortem{isReplay ? ' · replayed run' : ''} · {pm.severity} · {pm.status}
          </p>
          <h2 className="modal__title">{pm.title}</h2>
          <p className="muted">
            <b className="pm__score mono">{c.score}</b>/1000 · {OUTCOME[c.outcome]}
          </p>
        </div>
      </header>

      <dl className="pm__metrics">
        <Metric k="Time to detect" v={fmtSeconds(c.ttdS)} hint="trigger → page" />
        <Metric k="Time to ack" v={fmtSeconds(c.mttaS)} hint="page → ack" />
        <Metric k="Time to mitigate" v={fmtSeconds(c.mttmS)} hint="page → 30s green" />
        <Metric k="Customer impact" v={fmtSeconds(c.durationS)} />
        <Metric k="Error budget" v={`${c.budgetPct.toFixed(2)}%`} hint="of 30 days" />
        <Metric k="Revenue lost" v={fmtMoney(c.revenueLost)} hint="estimated" />
        <Metric k="Failed requests" v={fmtCount(c.failedRequests)} />
      </dl>

      <div className="pm__actions">
        <button className="btn btn--sm" onClick={() => onCopy(md, 'Postmortem copied as Markdown')}>
          <ClipboardCopy size={14} /> Copy Markdown
        </button>
        <button className="btn btn--sm" onClick={download}>
          <Download size={14} /> Download .md
        </button>
        <button className="btn btn--sm" onClick={onCopyReplay}>
          <Link2 size={14} /> Copy replay link
        </button>
        <span className="pm__spacer" />
        <button className="btn btn--sm" onClick={onRetry}>
          <RotateCcw size={14} /> {isReplay ? 'Play it yourself' : 'Retry'}
        </button>
        <button className="btn btn--primary btn--sm" onClick={onNext}>
          <SkipForward size={14} /> Next incident
        </button>
        <button className="btn btn--ghost btn--sm" onClick={onSandbox}>
          <FlaskConical size={14} /> Sandbox
        </button>
      </div>

      <div className="pm__body">
        <div className="pm__main">
          <Section title="Summary">
            <p>{pm.summary}</p>
          </Section>
          <Section title="Impact">
            <List items={pm.impact} />
          </Section>
          <Section title="Root cause">
            <p>{pm.rootCause}</p>
          </Section>
          <Section title="Contributing factors">
            <List items={pm.contributing} />
          </Section>
          <div className="pm__two">
            <Section title="What went well">
              <List items={pm.wentWell} className="list--good" />
            </Section>
            <Section title="What went poorly">
              <List items={pm.wentPoorly.length ? pm.wentPoorly : ['Nothing notable.']} className="list--bad" />
            </Section>
          </div>
          <Section title="Action items">
            <ul className="list list--todo">
              {pm.actionItems.map((a) => (
                <li key={a}>
                  <span className="todo" aria-hidden="true" /> {a}
                </li>
              ))}
            </ul>
          </Section>
          <Section title="Lessons">
            <List items={pm.lessons} />
          </Section>
        </div>
        <aside className="pm__side">
          <Section title="Timeline">
            <ol className="pm__timeline">
              {pm.timeline.map((t, i) => (
                <li key={i} className={`tl tl--${t.severity}`}>
                  <span className="mono tl__time">{t.time}</span>
                  <span className={`ev__kind ev__kind--${t.kind}`}>{t.kind}</span>
                  <span className="tl__text">{t.text}</span>
                </li>
              ))}
            </ol>
          </Section>
          <Section title="Score">
            <table className="pm__score-table">
              <tbody>
                {c.breakdown.map((b) => (
                  <tr key={b.label}>
                    <td>{b.label}</td>
                    <td className={`mono ${b.points < 0 ? 'bad' : ''}`}>{b.points > 0 && b.label !== 'Starting score' ? `+${b.points}` : b.points}</td>
                  </tr>
                ))}
                <tr className="pm__total">
                  <td>Total</td>
                  <td className="mono">{c.score}</td>
                </tr>
              </tbody>
            </table>
            <p className="muted small">S ≥ 880 · A ≥ 760 · B ≥ 620 · C ≥ 480 · D ≥ 340</p>
          </Section>
        </aside>
      </div>
    </Modal>
  );
}

function Metric({ k, v, hint }: { k: string; v: string; hint?: string }) {
  return (
    <div className="pm__metric">
      <dt>{k}</dt>
      <dd className="mono">{v}</dd>
      {hint && <span className="muted small">{hint}</span>}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="pm__section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function List({ items, className = '' }: { items: string[]; className?: string }) {
  return (
    <ul className={`list ${className}`}>
      {items.map((i) => (
        <li key={i}>{i}</li>
      ))}
    </ul>
  );
}
