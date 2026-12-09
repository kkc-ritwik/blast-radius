import { ArrowRight, FlaskConical } from 'lucide-react';
import { SCENARIOS } from '../../sim/scenarios';
import type { Progress } from '../progress';
import { Modal } from './Modal';

interface Props {
  progress: Progress;
  onPlay: (id: string) => void;
  onSandbox: () => void;
  onClose: () => void;
}

export function ScenarioPicker({ progress, onPlay, onSandbox, onClose }: Props) {
  return (
    <Modal label="Pick an incident" onClose={onClose} className="modal--wide picker">
      <h2 className="modal__title">Pick an incident</h2>
      <p className="muted">
        Each incident is seeded, so everyone gets the same failure. The page arrives when the alerts fire, not before. Your score depends on how fast you contain the impact and
        whether your actions helped or made things worse.
      </p>
      <div className="picker__grid">
        {SCENARIOS.map((s, i) => {
          const best = progress[s.id];
          return (
            <button key={s.id} className="scenario" onClick={() => onPlay(s.id)} data-autofocus={i === 0 ? true : undefined}>
              <div className="scenario__top">
                <span className={`diff diff--${s.difficulty.toLowerCase()}`}>{s.difficulty}</span>
                {best && (
                  <span className={`grade grade--${best.grade} grade--sm`} title={`Best score ${best.score}`}>
                    {best.grade}
                  </span>
                )}
              </div>
              <h3 className="scenario__title">{s.title}</h3>
              <p className="scenario__teaser">{s.teaser}</p>
              <span className="scenario__go">
                {best ? `Best ${best.score} · play again` : 'Take the page'} <ArrowRight size={14} />
              </span>
            </button>
          );
        })}
        <button className="scenario scenario--sandbox" onClick={onSandbox}>
          <div className="scenario__top">
            <span className="diff diff--sandbox">Free play</span>
          </div>
          <h3 className="scenario__title">
            <FlaskConical size={16} /> Sandbox
          </h3>
          <p className="scenario__teaser">No pager, no score. Inject any fault, toggle any pattern, and watch what breaks.</p>
          <span className="scenario__go">
            Open <ArrowRight size={14} />
          </span>
        </button>
      </div>
    </Modal>
  );
}
