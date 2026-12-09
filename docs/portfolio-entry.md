# Adding Blast Radius to My-Portfolio

1. Copy `public/og.png` from this repository to the portfolio's `public/blast-radius.png`.
2. Paste this object at the top of `projectsData` in the portfolio's `src/data/projects.ts`, so it is the first project people see.

```ts
  {
    title: "Blast Radius",
    description:
      "A production incident simulator: a live model of a .NET 9 and Spring Boot microservices platform on Kubernetes. You get paged, diagnose the outage, contain the blast radius and receive a graded, blameless postmortem.",
    image: "blast-radius.png",
    tech: [
      "TypeScript",
      "React 19",
      "Vite",
      "SVG & Canvas",
      "Vitest",
      "GitHub Actions",
      "GitHub Pages",
      "Distributed systems modelling",
      "SRE: SLOs & burn-rate alerts",
    ],
    github: "https://github.com/kkc-ritwik/blast-radius",
    live: "https://kkc-ritwik.github.io/blast-radius/",
    details: {
      problem:
        "Engineers learn incident response during real outages, at 3 AM, with customers watching. Resilience patterns like timeouts, retry budgets and circuit breakers are easy to describe and hard to build intuition for.",
      solution:
        "A deterministic, in-browser simulation of an e-commerce platform: queueing, connection pools, retries, circuit breakers, Kubernetes autoscaling and rollouts, and Kafka consumer groups. Six seeded incidents page you through SLO burn-rate alerts. You respond with real remediations, and every run is scored and written up as a postmortem.",
      features: [
        "Six incidents, including a retry storm, a cache avalanche, a poison message and a flash sale that exhausts Postgres connections",
        "Live topology, golden signals, searchable logs, distributed traces and alerts",
        "Ten resilience patterns that change the model's behaviour, plus a chaos sandbox with 11 faults",
        "Graded, blameless postmortems with Markdown export",
        "Event-sourced replay links: the viewer's browser re-executes your exact run",
        "Vitest suite that proves every incident pages, stays broken if ignored, and yields to each documented fix",
      ],
      impact:
        "Shows production judgement in a form anyone can try in two minutes: diagnose the failure, choose the fix that matches the cause, and explain it in a postmortem.",
    },
  },
```
