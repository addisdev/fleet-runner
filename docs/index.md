# Fleet Runner

A shelf of old phones, turned into a device lab you can send work to.

One queued job installs a build on every attached device, runs a UI suite
across them, benchmarks llama.cpp on real silicon, classifies a few hundred
images through Core ML and LiteRT, screenshots a website on two real phone
screens and diffs it against a baseline, or drains a battery on purpose and
plots the curve. Everything lands in one results database with one dashboard
in front of it.

![How it fits together: agents on the shelf, a machine runner and a browser runner speak one JSON protocol to the collector, which holds the queue, registry, leases, artifacts, results and scheduler and serves the dashboard; a host executor on a Mac claims host jobs and drives the shelf from outside](img/architecture.png)

## Start here

```
fleet up
```

A collector and a machine agent, supervised, on the machine you are typing on.
Getting `fleet` is one command -- [Install](install/index.md) has it per
platform, with an honest column about which of them anybody has actually run a
fleet on. The answer is macOS; the suites run on all three.

<div class="grid cards" markdown>

-   __[Install](install/index.md)__

    ---

    `fleet` onto macOS, Windows, Linux or Docker, and how a phone, a
    television, a Roku or a browser joins.

-   __[Get started](getting-started.md)__

    ---

    `fleet up`, a real job, and a result you can look at.
    Node 22.13 and nothing else.

-   __[Concepts](concepts.md)__

    ---

    How the queue thinks: device and host jobs, leases, capabilities,
    constraints, chains, fan-out and preemption.

-   __[Workloads](workloads/index.md)__

    ---

    All <!-- count:workloads -->37 of them, what each measures, and what each refuses to guess.

-   __[Exploratory QA](explore/index.md)__

    ---

    A vision model uses tonight's build the way a person would, and files
    only the bugs that reproduce on a clean install.

-   __[The protocol](protocol.md)__

    ---

    Register, long-poll, claim, beacon, report. Enough to write a runner in a
    language none of ours are in.

-   __[Wire in your app](integration/index.md)__

    ---

    Publish builds on merge, run a nightly on your own devices, block a pull
    request on the verdict.

-   __[AI agents and automation](agents.md)__

    ---

    `fleetr` for scripts and coding agents, a skill that tells an agent how to
    use it, and MCP tools, locally or behind your company's sign-in.

-   __[Deploy](deploy/index.md)__

    ---

    Where the services live, keeping them up with `fleet service`, and the
    networking that bites.

</div>

## How it fits together

**Device jobs** are claimed by the agent on the device itself. **Host jobs** are
claimed by an executor on a Mac and drive a device from outside, because
installing an APK or tapping through a UI test is not something an app can do
to itself.

The runners share a protocol, not code — including a synthetic SHA-256
benchmark that is identical on every platform token for token. That is what
lets a 2019 Android phone, a current iPhone and a laptop produce numbers you
can put in the same table, which is the difference between a fleet and a pile
of phones.

## A warning worth reading before you deploy anything

**By default there is no authentication.** The collector is meant for a home
LAN or a tailnet, and anyone who can reach it can enqueue a job. Scoped tokens
and an audit log are opt-in with `FLEET_AUTH=tokens`
([Authentication](deploy/auth.md)); the default does not change. This is stated
as a posture rather than apologised for, and [the security
policy](https://github.com/taylab-studio/fleet-runner/blob/main/SECURITY.md)
describes what that does and does not cover. Do not put it on the internet.

## Where things live

The code is one repository with eight components that ship independently and
share no code, only the protocol.

One brain --
[`collector/`](https://github.com/taylab-studio/fleet-runner/tree/main/collector),
which also holds the host executor, the [exploratory QA](explore/index.md)
workload, and the browser runner it serves at `/runner`.

Five runners, in five languages, sharing not one line:
[`runner-android/`](https://github.com/taylab-studio/fleet-runner/tree/main/runner-android)
(Kotlin),
[`runner-ios/`](https://github.com/taylab-studio/fleet-runner/tree/main/runner-ios)
(Swift),
[`runner-machine/`](https://github.com/taylab-studio/fleet-runner/tree/main/runner-machine)
(TypeScript),
[`collector/runner-web/`](https://github.com/taylab-studio/fleet-runner/tree/main/collector/runner-web)
(JavaScript) and
[`runner-roku/`](https://github.com/taylab-studio/fleet-runner/tree/main/runner-roku)
(BrightScript, compiled in CI and never run on a Roku -- see [platforms](platforms.md)).

And two front doors:
[`fleet/`](https://github.com/taylab-studio/fleet-runner/tree/main/fleet), the CLI
behind `fleet up`, and
[`desktop/`](https://github.com/taylab-studio/fleet-runner/tree/main/desktop), a
menu-bar app around it that CI compiles on macOS and launches on Linux, and
that has never run on a Mac.

[The history section](history/index.md) keeps the original architecture plan and
the design journals as they were written. They are not maintained, and they are
kept because the reasoning in them is why the thing is shaped as it is.
