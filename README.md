# Blast Radius

**03:07 AM. Your phone is buzzing.**

Blast Radius is a production incident simulator. A model of an e-commerce platform runs live in your browser: six services on Kubernetes (.NET 9 and Spring Boot) with PostgreSQL, Redis and Kafka behind them. Something breaks. You get paged, find the fault, contain the blast radius, and receive a graded, blameless postmortem.

**[▶ Take the page](https://kkc-ritwik.github.io/blast-radius/)** · [Open the sandbox](https://kkc-ritwik.github.io/blast-radius/#/sandbox) · [How it works](#how-it-works)

![An incident in progress: the topology map, golden signals and the orders-api inspector](docs/incident.png)

The failures are modelled, not scripted. Queues, connection pools, retries, circuit breakers and autoscalers interact, so the right fix depends on the cause. Some actions make things worse.

## What you can do

- **Get paged.** Alerts fire from SLO burn rates, the same way they would in production. Time fast-forwards until they do.
- **Investigate.** A live topology map with request flow, pods, connection pools, breaker states and Kafka partition lag. Golden-signal charts, searchable logs, distributed traces you can open from any log line, an event timeline and alert states.
- **Act.** Roll back a deploy, scale, restart, fail over Postgres or Redis, add a read replica, deploy PgBouncer, switch payment providers, skip a poison message, or toggle 10 resilience patterns live. Everything is also reachable from a command palette (<kbd>Ctrl</kbd>+<kbd>K</kbd>).
- **Get graded.** Time to detect, acknowledge and mitigate, error budget burned, revenue lost, and actions that helped or hurt. The result is a postmortem with a timeline, root cause, contributing factors and action items. Export it as Markdown.
- **Share a replay.** A replay link carries your exact run. The viewer's browser re-executes it deterministically, so they see what you did and get the same score.
- **Break things in the sandbox.** Inject any of 11 faults, flip patterns, and watch how far the damage spreads.

| | |
|---|---|
| ![The pager](docs/pager.png) | ![A distributed trace opened from a log line](docs/trace.png) |
| ![The generated postmortem](docs/postmortem.png) | ![Sandbox: circuit breakers open during a payment-provider brownout](docs/sandbox.png) |

## The incidents

| Incident | Difficulty | What you see |
|---|---|---|
| Payment Provider Brownout | Easy | A third party slows down. Somehow the whole site goes with it. |
| Friday Deploy | Easy | A routine release goes out at 3 AM. Checkout starts throwing. |
| Cache Avalanche | Medium | Redis restarts. The database meets 20x its normal read load. |
| Poison Pill | Medium | Checkout is green. Nobody is getting their order confirmation. |
| Flash Sale | Hard | Traffic x5. The autoscaler saves the day, then takes down the database. |
| Retry Storm | Hard | The database hiccups for 15 seconds. The outage does not end. |

<details>
<summary>Spoilers: what each incident is about</summary>

- **Payment Provider Brownout:** a slow dependency is worse than a dead one. Without timeouts, breakers or bulkheads, payment calls hold every upstream slot until product browsing fails too.
- **Friday Deploy:** a null-reference bug plus a memory leak. Pods are OOMKilled, then CrashLoopBackOff. Roll back first, debug later. Canary analysis would have caught it.
- **Cache Avalanche:** a cold cache stampedes the read replica. Request coalescing, a warm replica or more read capacity each fix it, at different speeds.
- **Poison Pill:** one malformed event blocks a Kafka partition. Every HTTP dashboard is green. Only the freshness SLO notices.
- **Flash Sale:** the HPA scales pods, each pod opens a connection pool, and Postgres hits `max_connections`. PgBouncer or load shedding fixes it.
- **Retry Storm:** a metastable failure. Naive retries at every hop keep the system overloaded after the trigger is gone, and restarts don't help. Retry budgets, load shedding or capacity do.

</details>

## How it works

### The model

One tick is one simulated second, split into four substeps. Traffic is modelled as a fluid of request rates, not individual requests, which keeps the engine fast enough to fast-forward in the browser and to run every scenario thousands of ticks in CI.

- **Every component is a queue.** A service has pods, each with a fixed number of concurrent slots and CPU cores. Throughput is capped at `min(slots / hold time, cores / CPU per request)`. Past that, a FIFO queue builds, latency climbs (Little's law, `L = λW`), and callers time out while the server keeps working on requests nobody is waiting for.
- **Slowness travels upstream.** A request holds its slot for as long as its downstream calls take, so a slow dependency consumes the caller's concurrency. Latency tails are lognormal, which is how timeouts end up with a measurable effect.
- **Retries multiply load.** Naive retries at every hop amplify traffic by up to `1 + f + f² + f³` per layer. Smart retries use exponential backoff with jitter and stop at a 10% retry budget.
- **Resilience patterns are mechanics, not labels.** Polly-style circuit breakers (50% failures over 10 s, half-open probes), bulkheads at 40% of concurrency, gateway rate limits with bounded queues, explicit timeouts versus library defaults (HttpClient 100 s, Npgsql 30 s).
- **Data tier.** Per-pod Npgsql pools against Postgres `max_connections = 200`, PgBouncer transaction pooling, a read replica, Redis with a cache that refills only on successful reads, and failovers with realistic downtime.
- **Kubernetes.** HPA on CPU (target 60%, 15 s loop, 120 s scale-down stabilisation), readiness-gated rolling updates, canary analysis with automatic rollback, OOMKilled and CrashLoopBackOff with exponential backoff, and KEDA-style scaling of the consumer on lag.
- **Kafka.** Six partitions, consumer-group rebalances, a poison message that blocks its partition, a dead-letter queue, and the transactional outbox compared with dual writes.
- **SLOs and alerting.** 99.9% availability, p99 latency targets and a 60 s freshness SLO for order confirmations. Pages fire on multi-window burn rates: a 30 s and a 120 s window must both exceed 14.4×, the SRE workbook's fast-burn threshold, with the windows compressed to fit a short incident.

### The modelled system

```
users ─▶ api-gateway (YARP, .NET 9)
           ├─▶ catalog-api (ASP.NET Core 9) ─▶ Redis, pg-replica
           └─▶ orders-api (ASP.NET Core 9) ─┬─▶ inventory-api (Spring Boot 3) ─▶ pg-primary
                                            ├─▶ payments-api (ASP.NET Core 9) ─▶ payment provider (external)
                                            ├─▶ pg-primary
                                            └─▶ Kafka: order-events ─▶ notifier-worker (.NET Worker)
```

### Determinism and replays

The engine never calls `Math.random()` or reads the clock. It uses a seeded PRNG, and every user action is a command applied at a tick boundary and appended to a log. A run is therefore fully described by `(scenario, seed, commands)`. A replay link is that triple, base64url-encoded in the URL hash. There is no server, so the viewer's browser re-executes the run and reaches the same state and score.

### Code layout

```
src/
  sim/                framework-free TypeScript, about 4,000 lines
    engine.ts         fluid queueing model, Kubernetes controllers, Kafka, incident state machine
    topology.ts       services, dependencies, capacities, timeouts, SLOs
    scenarios.ts      the six incidents and the sandbox fault presets
    alerts.ts         burn-rate and threshold alerting
    logs.ts           log lines derived from model state (Polly, Npgsql, kubelet, Kafka, ...)
    traces.ts         sampled distributed traces, consistent with the metrics at that moment
    scoring.ts        grading
    postmortem.ts     blameless postmortem generator and Markdown export
    replay.ts         event-sourced replays
    __tests__/        Vitest suite
  ui/                 React components: SVG topology with a canvas particle layer, hand-written SVG charts,
                      inspector, telemetry panels, command palette, overlays
  App.tsx             routing, keyboard shortcuts, incident lifecycle
```

No backend, no chart library, no state-management library.

### Testing

The Vitest suite treats the incidents as specifications. For every scenario it checks that:

- the page fires;
- ignoring it leaves the system broken;
- every documented fix mitigates it;
- harmful actions (for example, restarting pods during the retry storm) don't.

It also covers:

- determinism and exact replay, including that a shared replay link reproduces the live score;
- retry amplification, breakers opening, HPA scaling, canary auto-rollback, the outbox and PgBouncer's connection cap;
- traces staying consistent with the metrics;
- chaos presets keeping every value finite.

CI runs lint, typecheck, the tests and a production build on every push.

### What's simplified

- Traffic is a fluid, not individual requests. Traces are sampled from the model's state rather than recorded.
- One region and one cluster. No network partitions between pods. Each database and Redis is a single capacity pool.
- GC pauses, thread-pool starvation and noisy neighbours are folded into service time.
- Postmortems are generated from templates and from what you did. No LLM involved.

## Keyboard

| Key | Action |
|---|---|
| <kbd>Space</kbd> | Pause or resume |
| <kbd>1</kbd>–<kbd>4</kbd> | Speed 1×, 2×, 4×, 8× |
| <kbd>A</kbd> | Acknowledge the page |
| <kbd>Ctrl</kbd>+<kbd>K</kbd> or <kbd>K</kbd> | Command palette |
| <kbd>?</kbd> | How it works |
| <kbd>Esc</kbd> | Close a dialog or clear the selection |

## Run locally

Requires Node.js 20.19+ (CI uses 24).

```bash
npm ci
npm run dev          # http://localhost:5173
npm test             # simulation test suite
npm run lint && npm run typecheck && npm run build
```

`npm run sim:report` prints the scenario tests verbosely. To inspect the model's numbers while tuning, run `TUNE=1 npx vitest run src/sim/__tests__/tune.test.ts --silent=false`.

## Deploy

The site is static and hosted free on GitHub Pages. `.github/workflows/deploy.yml` runs the tests, builds with `BASE_PATH=/<repository-name>/`, and publishes on every push to `main`.

1. Push this repository to GitHub.
2. In **Settings → Pages → Build and deployment**, set **Source** to **GitHub Actions**.
3. Push to `main`. The site appears at `https://<user>.github.io/<repository-name>/`.

If the repository or user name differs from `kkc-ritwik/blast-radius`, update the URLs in `index.html` (the Open Graph tags) and in `src/config/author.ts`.

## Author

Built by **Ritwik Raj**, a .NET and distributed systems engineer. [GitHub](https://github.com/kkc-ritwik) · [LinkedIn](https://www.linkedin.com/in/kkc-ritwik/)

## License

[MIT](LICENSE)
