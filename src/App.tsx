import { useCallback, useEffect, useRef, useState } from 'react';
import { CircleCheck, Info, TriangleAlert } from 'lucide-react';
import { describeCommand } from './sim/engine';
import { createReplay, decodeReplay, encodeReplay, type Replay } from './sim/replay';
import { SCENARIOS, scenarioById } from './sim/scenarios';
import { scoreIncident } from './sim/scoring';
import type { Command, NodeId } from './sim/types';
import { BottomPanel, type BottomTab } from './ui/components/BottomPanel';
import { CommandPalette } from './ui/components/CommandPalette';
import { AboutModal, HowItWorks } from './ui/components/InfoModals';
import { Intro } from './ui/components/Intro';
import { Pager } from './ui/components/Pager';
import { PostmortemModal } from './ui/components/PostmortemModal';
import { RightRail, type RailTab } from './ui/components/RightRail';
import { ScenarioPicker } from './ui/components/ScenarioPicker';
import { SloStrip } from './ui/components/Signals';
import { TopBar } from './ui/components/TopBar';
import { Topology } from './ui/components/Topology';
import { SPEEDS, useSimulation } from './ui/hooks/useSimulation';
import { loadProgress, saveResult, type Progress } from './ui/progress';

type Overlay = 'intro' | 'picker' | 'postmortem' | 'palette' | 'about' | 'how' | null;
type Tone = 'info' | 'good' | 'bad';
interface Toast {
  id: number;
  text: string;
  tone: Tone;
}

type Route = { kind: 'home'; error?: string } | { kind: 'play'; id: string } | { kind: 'sandbox' } | { kind: 'replay'; replay: Replay };

function parseHash(hash: string): Route {
  const h = hash.replace(/^#/, '');
  if (h.startsWith('replay=')) {
    const replay = decodeReplay(h.slice('replay='.length));
    return replay ? { kind: 'replay', replay } : { kind: 'home', error: 'That replay link is damaged or from an older version.' };
  }
  const m = /^\/play\/([\w-]+)$/.exec(h);
  if (m && scenarioById(m[1])) return { kind: 'play', id: m[1] };
  if (h === '/sandbox') return { kind: 'sandbox' };
  return { kind: 'home' };
}

function usePrefersReducedMotion(): boolean {
  const query = '(prefers-reduced-motion: reduce)';
  const [reduced, setReduced] = useState(() => window.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setReduced(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return reduced;
}

const TONE_ICON = { info: Info, good: CircleCheck, bad: TriangleAlert };

export default function App() {
  const ctl = useSimulation();
  const { sim, config } = ctl;
  const [selected, setSelected] = useState<NodeId | null>(null);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [railTab, setRailTab] = useState<RailTab>('inspect');
  const [bottomTab, setBottomTab] = useState<BottomTab>('signals');
  const [progress, setProgress] = useState<Progress>(() => loadProgress());
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastId = useRef(0);
  const reducedMotion = usePrefersReducedMotion();

  const toast = useCallback((text: string, tone: Tone = 'info') => {
    const id = ++toastId.current;
    setToasts((t) => [...t.slice(-3), { id, text, tone }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3800);
  }, []);

  /* ---------------------------------------------------------------- */
  /* Navigation                                                        */
  /* ---------------------------------------------------------------- */

  const navigate = (hash: string) => {
    const url = hash ? hash : window.location.pathname + window.location.search;
    if (window.location.hash !== hash) window.history.pushState(null, '', url);
  };

  const resetView = () => {
    setSelected(null);
    setRailTab('inspect');
    setBottomTab('signals');
  };

  const play = useCallback(
    (id: string, push = true) => {
      ctl.start('incident', id);
      resetView();
      setOverlay(null);
      if (push) navigate(`#/play/${id}`);
    },
    // ctl.start is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const openSandbox = useCallback(
    (push = true) => {
      ctl.start('sandbox');
      resetView();
      setOverlay(null);
      if (push) navigate('#/sandbox');
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const watchReplay = useCallback(
    (r: Replay) => {
      ctl.start('replay', undefined, r);
      resetView();
      setOverlay(null);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    const apply = () => {
      const r = parseHash(window.location.hash);
      if (r.kind === 'play') play(r.id, false);
      else if (r.kind === 'sandbox') openSandbox(false);
      else if (r.kind === 'replay') watchReplay(r.replay);
      else {
        setOverlay('intro');
        if (r.error) toast(r.error, 'bad');
      }
    };
    apply();
    window.addEventListener('hashchange', apply);
    return () => window.removeEventListener('hashchange', apply);
  }, [play, openSandbox, watchReplay, toast]);

  const goHome = () => {
    navigate('');
    setOverlay('intro');
  };

  const takeThePage = () => {
    const first = ['friday-deploy', ...SCENARIOS.map((s) => s.id)].find((id) => !progress[id]);
    play(first ?? SCENARIOS[Math.floor(Math.random() * SCENARIOS.length)].id);
  };

  const nextIncident = () => {
    const idx = SCENARIOS.findIndex((s) => s.id === config.scenario?.id);
    const after = [...SCENARIOS.slice(idx + 1), ...SCENARIOS.slice(0, idx + 1)];
    play((after.find((s) => !progress[s.id]) ?? after[0]).id);
  };

  /* ---------------------------------------------------------------- */
  /* Actions                                                           */
  /* ---------------------------------------------------------------- */

  const act = (cmd: Command) => {
    const r = ctl.dispatch(cmd);
    if (!r.ok) {
      toast(r.reason ?? 'Not available right now.', 'bad');
      return;
    }
    if (cmd.type === 'hint') return;
    if (cmd.type === 'ack') toast('Page acknowledged. You own this incident now.', 'info');
    else toast(describeCommand(cmd), cmd.type === 'inject' ? 'bad' : 'good');
  };

  const selectNode = (n: NodeId | null) => {
    setSelected(n);
    if (n) setRailTab('inspect');
  };

  const copyText = async (text: string, message: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(message, 'good');
    } catch {
      window.prompt('Copy this:', text);
    }
  };

  const copyReplay = () => {
    const inc = sim.incident;
    const r: Replay | null = config.mode === 'replay' ? config.replay : inc ? createReplay(sim, inc.scenario.id) : null;
    if (!r) return;
    const url = `${window.location.origin}${window.location.pathname}#replay=${encodeReplay(r)}`;
    void copyText(url, 'Replay link copied. Whoever opens it watches your exact run.');
  };

  /* ---------------------------------------------------------------- */
  /* Incident lifecycle                                                */
  /* ---------------------------------------------------------------- */

  const phase = sim.incident?.phase;
  const prevPhase = useRef(phase);
  useEffect(() => {
    const was = prevPhase.current;
    prevPhase.current = phase;
    if (config.mode !== 'incident' || was === phase || (phase !== 'mitigated' && phase !== 'failed')) return;
    const inc = sim.incident;
    const card = scoreIncident(sim);
    if (inc && card) setProgress(saveResult(inc.scenario.id, card));
    const t = window.setTimeout(() => setOverlay((o) => (o === null ? 'postmortem' : o)), 1600);
    return () => window.clearTimeout(t);
  }, [phase, sim, config.mode]);

  useEffect(() => {
    if (!ctl.replayDone) return;
    const t = window.setTimeout(() => setOverlay((o) => (o === null ? 'postmortem' : o)), 800);
    return () => window.clearTimeout(t);
  }, [ctl.replayDone]);

  const inc = sim.incident;
  const paging = config.mode === 'incident' && !!inc && inc.pagedAt !== null && inc.ackAt === null && inc.phase !== 'mitigated' && inc.phase !== 'failed';
  const showPager = paging && overlay === null;

  useEffect(() => {
    document.title = paging ? '(1) Paged · Blast Radius' : 'Blast Radius · production incident simulator';
  }, [paging]);

  /* ---------------------------------------------------------------- */
  /* Keyboard                                                          */
  /* ---------------------------------------------------------------- */

  const live = useRef({ overlay, act, ctl });
  live.current = { overlay, act, ctl };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { overlay: ov, act: run, ctl: c } = live.current;
      const target = e.target as HTMLElement | null;
      const typing = !!target?.closest('input, textarea, select, [contenteditable="true"]');
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (ov !== 'intro') setOverlay((o) => (o === 'palette' ? null : 'palette'));
        return;
      }
      if (e.key === 'Escape') {
        if (ov && ov !== 'intro') setOverlay(null);
        else if (!ov) setSelected(null);
        return;
      }
      if (typing || e.ctrlKey || e.metaKey || e.altKey || ov) return;
      const k = e.key.toLowerCase();
      if (k === ' ') {
        e.preventDefault();
        c.setPaused((p) => !p);
      } else if (k >= '1' && k <= '4') {
        c.setSpeed(SPEEDS[Number(k) - 1]);
        c.setPaused(false);
      } else if (k === 'a') {
        const i = c.sim.incident;
        if (c.config.mode === 'incident' && i && i.pagedAt !== null && i.ackAt === null) run({ type: 'ack' });
      } else if (k === 'k') {
        setOverlay('palette');
      } else if (k === '?') {
        setOverlay('how');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /* ---------------------------------------------------------------- */
  /* Render                                                            */
  /* ---------------------------------------------------------------- */

  const blocked = overlay !== null || showPager;
  const completed = SCENARIOS.filter((s) => progress[s.id]).length;

  return (
    <div className="app">
      <div className="shell" inert={blocked}>
        <TopBar
          ctl={ctl}
          onHome={goHome}
          onOpenPicker={() => setOverlay('picker')}
          onOpenPalette={() => setOverlay('palette')}
          onOpenHow={() => setOverlay('how')}
          onOpenAbout={() => setOverlay('about')}
        />
        <main className="main">
          <div className="workspace">
            <SloStrip sim={sim} />
            <div className="stage">
              <Topology sim={sim} version={ctl.version} selected={selected} onSelect={selectNode} reducedMotion={reducedMotion} speed={ctl.effectiveSpeed} paused={ctl.paused} />
              <div className="stage__legend" aria-hidden="true">
                <span>
                  <i className="lg lg--ok" /> requests
                </span>
                <span>
                  <i className="lg lg--err" /> errors
                </span>
                <span>
                  <i className="lg lg--async" /> events
                </span>
                <span className="muted">line width = traffic · click a component</span>
              </div>
              {ctl.paused && <div className="stage__paused">Paused · press Space</div>}
            </div>
            <p className="mobile-note">This is a dense operations console: it works on a phone, but it’s built for a laptop screen.</p>
            <BottomPanel ctl={ctl} tab={bottomTab} setTab={setBottomTab} selected={selected} onSelect={selectNode} />
          </div>
          <RightRail
            ctl={ctl}
            selected={selected}
            onSelect={selectNode}
            onAction={act}
            tab={railTab}
            setTab={setRailTab}
            onOpenPicker={() => setOverlay('picker')}
            onOpenPostmortem={() => setOverlay('postmortem')}
          />
        </main>
      </div>

      {overlay === 'intro' && <Intro onTakePage={takeThePage} onPick={() => setOverlay('picker')} onSandbox={() => openSandbox()} completed={completed} />}
      {showPager && <Pager sim={sim} onAck={() => act({ type: 'ack' })} />}
      {overlay === 'picker' && <ScenarioPicker progress={progress} onPlay={(id) => play(id)} onSandbox={() => openSandbox()} onClose={() => setOverlay(null)} />}
      {overlay === 'postmortem' && sim.incident && (
        <PostmortemModal
          sim={sim}
          isReplay={config.mode === 'replay'}
          onClose={() => setOverlay(null)}
          onCopy={(text, msg) => void copyText(text, msg)}
          onCopyReplay={copyReplay}
          onRetry={() => play(sim.incident!.scenario.id)}
          onNext={nextIncident}
          onSandbox={() => openSandbox()}
        />
      )}
      {overlay === 'palette' && (
        <CommandPalette
          ctl={ctl}
          onClose={() => setOverlay(null)}
          h={{
            onAction: act,
            onSelect: selectNode,
            onPlay: (id) => play(id),
            onSandbox: () => openSandbox(),
            onBottomTab: setBottomTab,
            onHow: () => setOverlay('how'),
            onAbout: () => setOverlay('about'),
            onPostmortem: () => setOverlay('postmortem'),
          }}
        />
      )}
      {overlay === 'about' && <AboutModal onClose={() => setOverlay(null)} />}
      {overlay === 'how' && <HowItWorks onClose={() => setOverlay(null)} />}

      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => {
          const Icon = TONE_ICON[t.tone];
          return (
            <div key={t.id} className={`toast toast--${t.tone}`}>
              <Icon size={15} aria-hidden="true" /> {t.text}
            </div>
          );
        })}
      </div>
    </div>
  );
}
