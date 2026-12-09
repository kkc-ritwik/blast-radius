import { BellRing } from 'lucide-react';
import type { Simulation } from '../../sim/engine';
import { Modal } from './Modal';

export function Pager({ sim, onAck }: { sim: Simulation; onAck: () => void }) {
  const inc = sim.incident;
  if (!inc || inc.pagedAt === null) return null;
  const alert = inc.pageAlert ? sim.alerts[inc.pageAlert] : null;
  const firing = Object.values(sim.alerts).filter((a) => a.state === 'firing');
  return (
    <Modal label="You are being paged" className="pager" closable={false} backdrop="clear">
      <div className="pager__head">
        <span className="pager__app">
          <BellRing size={15} /> On-call pager
        </span>
        <span className="mono muted">{sim.clock(inc.pagedAt)}</span>
      </div>
      <div className="pager__sev">
        <span className="sev sev--page">SEV-2</span>
        <span className="pager__state">firing</span>
        <span className="muted small">
          {firing.length} alert{firing.length === 1 ? '' : 's'} firing
        </span>
      </div>
      <h2 className="pager__title mono">{alert?.name ?? 'SLO burn'}</h2>
      <p className="pager__summary">{alert?.summary}</p>
      {alert?.value && <p className="pager__value mono">{alert.value}</p>}
      <p className="pager__runbook muted small">Customers are affected right now. Acknowledge to take ownership; then start at the map and follow the red.</p>
      <button className="btn btn--danger btn--block btn--lg" onClick={onAck} data-autofocus>
        Acknowledge <kbd>A</kbd>
      </button>
    </Modal>
  );
}
