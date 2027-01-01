# Operating the collector has moved

The reference manual now lives on the documentation site, split into pages
rather than one 900-line file:

**<https://fleet.taylab.tech/>**

| Was | Now |
|---|---|
| The workloads in detail | [Workloads](https://fleet.taylab.tech/workloads/) |
| Capabilities, targeting, constraints, leases, chains, fan-out, preemption | [Concepts](https://fleet.taylab.tech/concepts/) |
| Endpoints, the read API, mutations, the guard | [HTTP API](https://fleet.taylab.tech/api/) |
| Where it runs, launchd, the host executor, schedules, energy | [Deploy](https://fleet.taylab.tech/deploy/) |
| The SSH tunnel, network shaping | [Networking](https://fleet.taylab.tech/deploy/networking/) |
| The iOS executor on the workstation | [The iOS executor](https://fleet.taylab.tech/deploy/ios-executor/) |
| Alerts and the regression rules | [Alerts](https://fleet.taylab.tech/deploy/alerts/) |
| Dashboard, naming devices, adding a device | [The dashboard](https://fleet.taylab.tech/dashboard/) |
| CI integration | [Wire in your app](https://fleet.taylab.tech/integration/) |

The agent-facing contract, which had no page of its own before, is now
[The protocol](https://fleet.taylab.tech/protocol/).

The source is in [`docs/`](../../docs) at the repository root, which is what the
site is built from.

## What was dropped rather than moved

The "Phase 0 scope notes" at the end of the old file, which said there was no
scheduler and that `targets.match` was not enforced. Both had been untrue for
months — the scheduler runs the nightlies and `targets.match` is what the
schedules target with.
