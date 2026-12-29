# collector

*Part of [Fleet Runner](../README.md), alongside the
[Android](../runner-android), [iOS](../runner-ios),
[desktop](../runner-machine), [Roku](../runner-roku) and
[web](runner-web) runners.*

The brain of **Fleet Runner**: a personal device lab that turns a shelf of old
phones into something you can send work to. It holds the device registry, the
job queue, the artifact store, the results database, and the dashboard.

One queued job can install a build on every attached device, run a Maestro or
XCUITest suite across them, benchmark llama.cpp on real silicon, classify a
few hundred images through Core ML and LiteRT, screenshot a website on two
real phones and diff it against a baseline, or drain a battery on purpose and
plot the curve. The runners are separate programs —
[iOS](../runner-ios) (with a tvOS target),
[Android](../runner-android), the [machine](../runner-machine) agent for
laptops and desktops, a [web](runner-web) runner this collector serves at
`/runner`, and a [Roku](../runner-roku) channel — that speak a shared JSON
protocol, not shared code.

Node + Fastify + SQLite in WAL mode. No build step for the server, no broker,
no cloud.

![The results screen: llama.cpp benchmark numbers from a real phone](docs/img/results.png)

## How it fits together

![How it fits together: agents on the shelf, a machine runner and a browser runner speak one JSON protocol to the collector, which holds the queue, registry, leases, artifacts, results and scheduler and serves the dashboard; a host executor on a Mac claims host jobs and drives the shelf from outside](../docs/img/architecture.png)

Two kinds of job. **Device jobs** are claimed by the runner app on the phone
itself — benchmarks, batch inference, vision evals. **Host jobs** are claimed
by an executor on a Mac and drive a device from outside, because installing an
APK or tapping through a UI test is not something an app can do to itself.

## Run it

Needs Node 22.13 or newer. Nothing else.

```bash
npm install
npm start                # collector + dashboard on http://127.0.0.1:8788
```

That is a working collector against an empty database. To see it do something,
build a runner from one of the app repos, point it at this address, and enqueue
a job:

```bash
curl -X POST http://127.0.0.1:8788/api/v1/jobs -H 'content-type: application/json' -d '{
  "schema": 1, "job_id": "bench-1", "workload": "benchmark",
  "executor": "device", "backend": "synthetic",
  "params": { "prompt_tokens": 256, "gen_tokens": 64, "measure_iters": 3 },
  "targets": { "pool": "ml-capable" }
}'
```

Or, with the `fleet` CLI installed, `fleetr run benchmark --backend synthetic
--pool ml-capable --param prompt_tokens=256 ...`, which validates, queues,
waits, and exits with the verdict.

```bash
npm test                 # typecheck, build the dashboard, run the suite
npm run executor         # host executor: claims host jobs, drives devices
npm run dash:dev         # dashboard dev server, proxying /api
```

`npm test` starts its own collector on a spare port with a temporary database,
so it never touches a real fleet's history.

## The workloads

| Workload | Runs on | What it does |
|---|---|---|
| `benchmark` | device | Prefill/decode tok/s via llama.cpp, or a synthetic SHA-256 backend that is identical on both platforms so old hardware still produces comparable numbers |
| `batch` / `pipeline` | device | Real generation over a set of inputs, or staged work across several devices |
| `vision-eval` | device | Top-1/top-5 accuracy and per-image latency for an image classifier, via Core ML or LiteRT |
| `install` | host | One artifact onto every attached device — `adb install`, or `simctl`/`devicectl` |
| `ui-test` | host | Maestro flows or an XCUITest bundle per device, JUnit parsed back into results |
| `web-test` / `web-shots` | host | Playwright suites, and visual-regression captures diffed against an accepted baseline — including on real phone screens |
| `web-audit` / `web-unfurl` | host | Crawl-and-audit with a real browser; and the raw HTML that link-preview bots actually see, which is a different answer |
| `web-read` | host | A public page that builds itself with scripts, read as text, for a reader that follows robots.txt |
| `thermal` | device | The same benchmark run back to back for a quarter hour, so the answer is a curve: does the cold number survive the device getting warm |
| `cold-start` | host | Launch the installed build from cold, warm and hot; p50 and p95 per state, per device |
| `drain` / `soak` | host | Battery curve under a replayed GPX track; and whether a runner is still alive hours later |
| `build` | machine | Check out a ref, build it, publish the product as an artifact the next `install` can name |
| `speech-eval` / `embed-eval` | device | Word error rate and real-time factor for on-device transcription; recall-at-k and throughput for on-device embeddings |
| `vantage` | device, machine | DNS, connect, TLS and TTFB to your own sites from wherever each agent is, so "the site is slow" and "my wifi is slow" stop being the same answer |
| `locale-shots` | host | A screenshot flow under every locale, including RTL, bundled as a store-ready contact sheet |
| `app-soak` / `a11y-audit` | host | Memory, jank and crashes over hours; and the accessibility tree diffed against a baseline at the largest dynamic type |
| `upgrade-test` | host | Install the version users have, seed it, upgrade **in place**, and check the data survived. The path a clean-install suite never covers, and the one that loses people |
| `build-check` | host | Put a tester build on a real phone, open it, visit each main tab, again at the largest text size, and say in one sentence whether it works |
| `size-report` | host | What a user downloads, what lands on the device, and which parts are big — per ABI, on every push, so the trend exists when somebody finally asks |
| `llm-eval` | machine | Scores what a device generated against an eval set — exact, regex, JSON-shape and model-judged rules — so a quantisation is measured for whether it is still RIGHT, not only how fast it is wrong |
| `self-check` | host, machine | The fleet inspects its own hosts: disk, tool versions, clock drift, agents actually loaded |
| `archive` / `digest` | host | Pull store reviews and Search Console data; then have the shelf summarize its own reviews using its own models |
| `enrol` | host | Point every attached device's runner at a collector, without anybody typing |
| `explore` | host | A vision model explores a build and files reproduced crashes, hangs, dead controls and accessibility defects as findings |
| `tvloop` | host | tvloop's hardware suite on a Roku the fleet has locked: doctor, sideload, contract tests, a JUnit replay of its flows |
| `model-convert` / `dataset-prep` | machine | A checkpoint into GGUF, Core ML or TFLite; an eval set that carries its licence and source |
| `serve` / `shell` | machine | Host a model for the length of a lease; run a script whose hash the machine's owner pinned by hand |

That is all <!-- count:workloads -->37 shipped workloads. `GET /api/v1/workloads` (or `fleetr
workloads`) lists them with their params and an example spec, plus anything a
registered agent declares that the collector does not know.

Full reference, including every parameter and the failure modes worth
knowing: **[the documentation](https://addisdev.github.io/fleet-runner/)**.
Start at [Concepts](https://addisdev.github.io/fleet-runner/concepts/) for how
the queue thinks, or [Workloads](https://addisdev.github.io/fleet-runner/workloads/)
for what it can be asked to do.

## Control API

Scripts, CI, the `fleet` CLI and AI agents use the versioned API under
`/api/v1`: devices, workloads, jobs (enqueue, validate, wait, cancel, retry),
results and artifacts. `GET /api/v1/openapi.json` describes it, and
`GET /metrics` serves the fleet in Prometheus text format. The older
unversioned routes still work and answer with a `Deprecation` header. Runners
speak the separate runner protocol. See
[the HTTP API](https://addisdev.github.io/fleet-runner/api/).

## Status and threat model

Built and running: every phase of the original plan, a dashboard with live
updates over SSE, an alert engine, and a scheduler. The first real payload was
an [on-device plant-ID evaluation](evals/greenfolio-plant-id.md) across both
platforms — 77% top-1 at 7 ms per image on a phone, which answered a product
question that had been guesswork.

**There is no authentication by default.** The collector is reachable on a
home LAN and is meant to stay that way; anyone who can reach it can enqueue a
job. `FLEET_DASH_TOKEN` guards the dashboard's mutations, but that is a speed
bump against a stray browser tab, not an access control — `POST /jobs` stays
open so `curl` and CI keep working.

Scoped bearer tokens are opt-in: `FLEET_AUTH=tokens` requires one on the
control API, and `FLEET_AUTH_PROTOCOL=token` also on the runner protocol, for
fleets whose runners can send one (the phone, TV and browser runners cannot).
See [Authentication](https://addisdev.github.io/fleet-runner/deploy/auth/).
With tokens on, still serve the collector over TLS or keep it on a private
network: tokens are bearer secrets with no proof of possession, and unless
`FLEET_AUTH_PROTOCOL=token` is set the runner protocol answers anyone who can
reach it.

That posture depends on every agent being on the same LAN, which stops being
true the moment one of them is a laptop that leaves the house. `FLEET_BIND`
is the knob for that case: a comma-separated list of addresses to answer on,
defaulting to every interface. Set it to loopback plus the host's own tailnet
address and the collector is reachable from your own devices anywhere and from
nothing else — no port forward, no hotel wifi, no guest network.

```bash
FLEET_BIND=127.0.0.1,100.x.y.z npm start
```

The network is the access control either way. `FLEET_BIND` only decides which
network that is.

## License

MIT — see [LICENSE](LICENSE). Third-party components and the licensing of the
models and datasets used by the evals are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
