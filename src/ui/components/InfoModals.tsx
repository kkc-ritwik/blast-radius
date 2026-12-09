import { Code2, Mail } from 'lucide-react';
import { AUTHOR } from '../../config/author';
import { Modal } from './Modal';
import { Logo } from './TopBar';

export function AboutModal({ onClose }: { onClose: () => void }) {
  const l = AUTHOR.links;
  return (
    <Modal label={`About ${AUTHOR.name}`} onClose={onClose} className="about">
      <p className="pm__eyebrow">Built by</p>
      <h2 className="modal__title">{AUTHOR.name}</h2>
      <p className="about__role">{AUTHOR.role}</p>
      <p>{AUTHOR.pitch}</p>
      <p className="about__avail">
        <span className="dot dot--ok" aria-hidden="true" /> {AUTHOR.availability}
      </p>
      <div className="about__links">
        {l.github && (
          <a className="btn btn--sm" href={l.github} target="_blank" rel="noreferrer">
            GitHub
          </a>
        )}
        {l.linkedin && (
          <a className="btn btn--sm" href={l.linkedin} target="_blank" rel="noreferrer">
            LinkedIn
          </a>
        )}
        {l.portfolio && (
          <a className="btn btn--sm" href={l.portfolio} target="_blank" rel="noreferrer">
            Portfolio
          </a>
        )}
        {l.email && (
          <a className="btn btn--sm" href={`mailto:${l.email}`}>
            <Mail size={14} /> Email
          </a>
        )}
        {l.source && (
          <a className="btn btn--primary btn--sm" href={l.source} target="_blank" rel="noreferrer">
            <Code2 size={14} /> Read the source
          </a>
        )}
      </div>
      <h3 className="about__h">What this project shows</h3>
      <ul className="list">
        <li>
          <b>Distributed-systems judgement.</b> The failure modes are modelled, not scripted: queues, pools, retries and breakers interact, so the right fix depends on the cause.
        </li>
        <li>
          <b>Production practice.</b> SLOs with multi-window burn-rate alerts, Kubernetes rollouts and autoscaling, Kafka consumer groups, blameless postmortems.
        </li>
        <li>
          <b>Engineering rigour.</b> A deterministic, event-sourced engine with a Vitest suite that proves every incident pages, stays broken when ignored, and yields to each documented
          fix.
        </li>
        <li>
          <b>Frontend craft.</b> React 19 and TypeScript, with hand-built SVG and canvas visualisations, no chart library, keyboard-first, and screen-reader labels.
        </li>
      </ul>
    </Modal>
  );
}

export function HowItWorks({ onClose }: { onClose: () => void }) {
  return (
    <Modal label="How it works" onClose={onClose} className="modal--wide how">
      <div className="how__head">
        <Logo size={28} />
        <div>
          <h2 className="modal__title">How Blast Radius works</h2>
          <p className="muted">A discrete-time model of a production system: one tick is one simulated second, split into four substeps.</p>
        </div>
      </div>
      <div className="how__grid">
        <section>
          <h3>Every component is a queue</h3>
          <p>
            A service has pods, each with a fixed number of concurrent slots and CPU cores. Throughput is capped at <code>min(slots / hold time, cores / CPU per request)</code>. Past
            that, a FIFO queue builds, latency climbs (Little’s law: <code>L = λW</code>), and callers time out while the server keeps working on requests nobody is waiting for.
          </p>
        </section>
        <section>
          <h3>Slowness travels upstream</h3>
          <p>
            A request holds its slot for the whole time its downstream calls take. A 6-second payment provider therefore eats orders-api concurrency, then the gateway’s, and product
            browsing fails too. Timeouts and bulkheads cut that chain.
          </p>
        </section>
        <section>
          <h3>Retries multiply load</h3>
          <p>
            Naive retries at every hop amplify traffic by up to <code>1 + f + f² + f³</code> per layer, which turns a 15-second blip into a stable outage. Smart retries back off with
            jitter and stop at a 10% retry budget.
          </p>
        </section>
        <section>
          <h3>Breakers, pools and shedding</h3>
          <p>
            Polly-style circuit breakers open at 50% failures over 10 s. Each pod’s Npgsql pool holds up to 20 connections against Postgres’ <code>max_connections = 200</code>, so
            scaling out can exhaust the database. PgBouncer multiplexes. Gateway rate limits and bounded queues shed load early.
          </p>
        </section>
        <section>
          <h3>Kubernetes and Kafka</h3>
          <p>
            HPA on CPU (target 60%, 15 s loop, 120 s scale-down window), readiness-gated rolling updates, canary analysis, OOMKilled and CrashLoopBackOff with exponential backoff.
            Kafka has six partitions, consumer-group rebalances, poison messages, a DLQ, and the outbox pattern compared with dual writes.
          </p>
        </section>
        <section>
          <h3>SLOs decide when you get paged</h3>
          <p>
            Pages fire on multi-window burn rates: a 30 s and a 120 s window must both exceed 14.4×, the SRE workbook’s fast-burn threshold, with the windows compressed to fit a
            short incident. Latency and order-confirmation freshness page too. The score weighs error budget burned, time to mitigate, and whether your actions helped.
          </p>
        </section>
      </div>
      <div className="how__grid how__grid--2">
        <section>
          <h3>How it’s built</h3>
          <ul className="list">
            <li>A deterministic engine: a seeded PRNG plus an event-sourced command log. A replay link is just (scenario, seed, commands), re-executed in the viewer’s browser.</li>
            <li>A TypeScript engine of about 4,000 lines, with Vitest scenario tests that run in CI: each incident must page, stay broken if ignored, and recover under every documented fix.</li>
            <li>React 19, Vite and hand-written SVG and canvas. Static hosting, no backend, no tracking.</li>
          </ul>
        </section>
        <section>
          <h3>What’s simplified</h3>
          <ul className="list">
            <li>Traffic is a fluid (rates per second), not individual requests. Traces are sampled from the model’s state, not recorded.</li>
            <li>One region and one cluster. No network partitions between pods. Each database and Redis is one capacity pool.</li>
            <li>Latency tails are lognormal. GC pauses, thread-pool starvation and noisy neighbours are folded into service time.</li>
            <li>Postmortems are generated from templates and what you did. No LLM involved.</li>
          </ul>
        </section>
      </div>
      <p className="muted small how__keys">
        Keys: <kbd>Space</kbd> pause · <kbd>1</kbd>–<kbd>4</kbd> speed · <kbd>A</kbd> acknowledge · <kbd>Ctrl</kbd>+<kbd>K</kbd> commands · <kbd>Esc</kbd> close or deselect
      </p>
    </Modal>
  );
}
