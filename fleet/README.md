# fleet

*Part of [Fleet Runner](../README.md). The collector is
[`../collector`](../collector), the desktop agent is
[`../runner-machine`](../runner-machine).*

The front door: one command that runs a brain, a runner, or both.

Before this, standing up a fleet meant cloning the repository, `npm install` in two
directories, building the dashboard, running a shell script that filled a launchd plist in
from a template, and knowing that the plist invokes `node_modules/tsx/dist/cli.mjs` directly
because launchd does not read a login PATH. That is a fine way to run software you wrote. It
is not a way to hand it to somebody.

**It wraps the three programs, it does not reimplement them.** The collector, the machine
agent and the host executor each still read their own `FLEET_*` variables, still have their
own entry points, and still run perfectly well started by hand. `fleet` puts a face on them,
supervises them, and keeps them alive.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/taylab-studio/fleet-runner/main/install.sh | sh
```

Windows is [`install.ps1`](../install.ps1) via `irm ... | iex`. Both need **Node 22.13 or
newer** on PATH — that is the release where `node:sqlite` lost its flag, and the collector's
database is `node:sqlite`. Neither installer carries a runtime, neither needs sudo or
administrator rights, and both verify the download against the release's `SHASUMS256.txt`
and refuse to install if it does not match.

From a checkout instead:

```bash
cd fleet && npm install
npm start -- doctor        # or: node build.mjs && node dist/bin/fleet.mjs doctor
```

`fleet` detects which of the two it is, because a flag for it is a flag somebody gets wrong
once and then cannot start the fleet.

## The commands

| | |
|---|---|
| `fleet up [--role brain,agent,executor] [--join <url>] [--port N]` | This machine's components, supervised. Roles are a list because the first machine this exists for is a brain and a runner at once |
| `fleet collector` / `fleet agent` / `fleet executor` | Just the one component, in this process |
| `fleet join <url>` / `fleet join --discover` | Run a runner pointed at a brain elsewhere, and write that down. `--discover` looks for a brain advertising over mDNS instead (off on the brain by default: `collector.discovery`) |
| `fleet status` | What this fleet looks like right now: devices online, jobs by state, per collector |
| `fleet doctor` | What this machine can and cannot run, **and why not** — adb, full Xcode against the Command Line Tools, Playwright, Maestro, and the capability list the agent would actually declare |
| `fleet dash` | Open the dashboard |
| `fleet mcp [--url U] [--token T]` | The lab as MCP tools over stdio, for a coding agent on this machine. See below |
| `fleet mcp --http --issuer <idp> --audience <id>` | The same tools as a remote MCP server behind your identity provider's OAuth |
| `fleet service install\|uninstall\|start\|stop\|status\|logs` | Start at login and stay up: launchd, systemd or a scheduled task, whichever this machine has |
| `fleet config` / `config get <path>` / `config set <path> <value>` | Read and write `~/.fleet/config.json` |
| `fleet version` | |

`fleet doctor` exits 0 whether or not it found problems. A machine that cannot build for iOS
is not a broken machine, and a doctor that exited non-zero for it would fail every CI job
somebody put it in.

### Work commands

Running jobs rather than running the fleet. Each calls `/api/v1` through the generated
client in `collector/src/client/`, takes `--url`, `--token` and `--json` (except that
`token` reads the tokens file, `--tokens-file`, rather than calling a collector, and
`skill` and `logout` ignore `--token`), and exits with the verdict: **0** passed, **1**
failed, **2** usage or invalid spec, **3** still running, **4** skipped (nothing ran),
**5** refused or unreachable.

| | |
|---|---|
| `fleet devices` / `fleet workloads [NAME]` | What is on the shelf; what it can run, with an example spec |
| `fleet run WORKLOAD [--device\|--pool\|--match] [--app NAME] [--param k=v] [--target k=v] [--fanout] [--spec FILE\|-] [--timeout S]` | Validate, queue, wait (default 1800 s), print the verdict. `--validate` checks only; `--no-wait` prints the id. The full flag list is in [AI agents and automation](../docs/agents.md#the-cli) |
| `fleet job ID` / `fleet wait ID` | A verdict now, or when it finishes |
| `fleet cancel ID` / `fleet retry ID` | |
| `fleet results` / `fleet flaky` / `fleet artifact SHA [--out FILE\|DIR\|-]` | What ran, what flips, and the files it left. `fleet results --json --payload` includes the whole row each runner posted. `--out` is a directory only if it already exists |
| `fleet login` / `logout` / `whoami` | Save a token for a collector (`~/.fleet/credentials.json`, 0600) |
| `fleet token create\|list\|revoke` | On the brain's host: the collector's tokens, for `FLEET_AUTH=tokens` |
| `fleet skill show\|install` | The agent skill, into Cursor, Claude Code and Codex |

`fleetr` is the same program under a name no other tool uses; the skill uses it.

## For coding agents: `fleet mcp`

`fleet mcp` serves the lab as MCP tools over stdio, so a coding session can ask
for a run on real hardware and get the answer -- screenshots included -- back in
the session:

| Tool | For |
|---|---|
| `fleet_devices` | What is attached right now, and what each device can run |
| `fleet_workloads` | What the lab can run, and a spec for each that validates |
| `fleet_validate` | Check a spec and see where it would land, without queueing |
| `fleet_run` | Run a job spec on real devices and wait for the verdict |
| `fleet_job` | Follow a job started without waiting |
| `fleet_cancel` / `fleet_retry` | Stop a job you started, or run one again |
| `fleet_artifact` | Open a screenshot, a visual diff, a JUnit report or a log by sha256 |
| `fleet_results` / `fleet_flaky` | Recent results by device or workload, and tests that flip |
| `fleet_whoami` | Which collector, and what this session may do there |

Register it with Claude Code once, for every project, and install the skill that says how
to use it:

```bash
claude mcp add --scope user fleet -- ~/.fleet/bin/fleet mcp
fleet skill install
```

It finds the brain the way the agent does -- `--url`, then `FLEET_RUNNER_URL` or
`FLEET_URL`, then the config -- and its token the way every work command does: `--token`,
then `FLEET_RUNNER_TOKEN`, then `FLEET_TOKEN`, then what `fleet login` saved for that URL.
`FLEET_SOURCE` overrides the `source` label jobs are recorded with. It adds nothing the
HTTP API does not already do: one scheduler, one set of device locks, and nothing an agent
can do that curl could not.

`fleet mcp --http` is the same tools as a remote MCP server behind your identity
provider's OAuth, for chat clients and people without `fleet` installed. See
[Authentication and the remote MCP gateway](../docs/deploy/auth.md).

Why it exists: nobody opened the dashboard in a week while the fleet ran fifty
jobs, and most of the code in the repositories it tests is written with coding
agents. An agent does not open a dashboard. It calls a tool.

**A result whose error starts with `skipped:` means nothing ran** -- no matching
device, or a host that refused heavy work because it was under pressure. That is
not a pass, and the tool descriptions say so.

### A workstation that runs an executor

An executor on a shared Mac can refuse heavy work while that Mac is under
pressure, and say so instead of joining the pile-up:

```bash
fleet config set env.FLEET_MAX_LOAD 50
fleet config set env.FLEET_MIN_FREE_SWAP_MB 2048
```

Unset by default, so a dedicated lab machine is never second-guessed. A refusal
is a `skipped:` result with the numbers in it, returned at once, rather than a
job that runs an hour later into a session that has moved on.

## Where things live

Everything is under `~/.fleet` — config, database, artifacts, logs, and the installed binary
in `bin/`. One directory on every platform rather than the three the platforms each ask for,
because a project whose deployment story is "copy this somewhere and run it" is better
served by one path a person can type. `FLEET_HOME` moves it.

Precedence is the same for every value and is stated once, in `src/config.ts`:

```
command-line flag  >  FLEET_* environment  >  config.json  >  default
```

Nothing already deployed changes behaviour: a plist that sets `FLEET_URL` keeps deciding,
and `fleet` only fills in what nobody has said. `fleet config set` warns when the variable it
just wrote is also set in the environment, because "I edited the config and nothing happened"
is almost always that.

### The settings this file has no key for

The three programs read many more `FLEET_*` variables than the config has keys for. The rest
are per-deployment facts with no good home — where this host's Maestro flows live, where its
Playwright specs live, which Xcode project the generic iOS bundle builds from, whether web
workloads are enabled here, where alerts go. `env` carries them:

```bash
fleet config set env.FLEET_FLOWS_DIR ~/fleet-runner/collector/flows
fleet config set env.FLEET_WEB_SPECS_DIR ~/fleet-runner/collector/web-specs
fleet config set env.FLEET_ALERT_WEBHOOK http://127.0.0.1:8790/alert
```

It exists because of what migrating to `fleet service install` does without it. The old
deployment set those variables in a hand-written plist per component; the new one writes
**one** unit and gives it only a `PATH`, so every one of them is dropped — and a `ui-test`
whose flows directory has silently defaulted elsewhere fails with "no such flow", which names
neither the cause nor the file that caused it.

Entries go through the same precedence as everything else, so a variable already in the
environment still wins and an entry here still beats a computed default. That last part is
deliberate: pointing a fresh install at a database that predates it — `env.FLEET_DATA_DIR` —
is how an existing collector is adopted rather than re-created.

Names are validated as `A-Z`, `0-9` and `_` when set and again when read, because a key the
loader would drop leaves a config file that says one thing and a fleet that does another.
`PATH` itself is not the business of this file: it belongs to the service unit, which is
written from the environment of the shell that ran `fleet service install` — so install the
service from a shell that can see `adb`, or the executor that unit starts will not find it
either.

`fleet service install` writes **one** unit running `fleet up`, not one per component. The
old deployment had a plist each for the collector, the executor, the iOS executor, the tunnel
and the agent. One unit is the difference between switching the brain off being a config edit
and being a `launchctl` invocation somebody has to look up — and it means the crash-loop
detection in `src/supervisor.ts` applies, which launchd's `KeepAlive` has no equivalent for
and which will otherwise restart a broken collector every ten seconds forever.

## Status

What has actually been watched to work on **macOS/arm64**. The one other machine with
mileage is an Intel Mac on macOS 12 running a real brain under `fleet service` (below);
Windows and Linux have CI coverage only:

- `fleet up` starting a supervised brain and agent, and a synthetic benchmark running end to
  end through them — from a checkout, and from the bundled release.
- The bundle running with no `node_modules` anywhere near it. That is the property a release
  is for, and it is the one that would have broken silently.
- `fleet doctor` and `fleet status`.
- Clean `SIGTERM` shutdown. The components install their own signal handling guarded on
  `import.meta.url === argv[1]`, which is false inside a bundle, so the bundled path installs
  it explicitly — without that, `SIGTERM` takes the default action and the process dies with
  sockets open and the database mid-write.

Since v0.5.0, CI also runs this package's whole suite -- the supervisor, the config, the
supervised `fleet up` end to end and the two-brain race -- on **Windows, Linux and macOS**,
and builds the bundle and runs `fleet doctor` from it on each. That is coverage, not use:
nobody has stood a fleet up on a Windows or Linux machine and worked with it.

The first three runs on those platforms failed, and everything they found is fixed: a
supervisor backoff timer that was `unref`'d and so could skip a restart when nothing else
held the event loop open, an absolute path imported as an ESM specifier (`Received protocol
'd:'`), a database Windows would not unlink while a killed child still held it, `spawn("npm")`
being ENOENT there and `spawn("npm.cmd")` being EINVAL, and a `node_modules/.bin` shim with
no Windows equivalent.

Since 0.6.1, **`fleet service install` runs the brain of the fleet this project was built
for**: one launchd unit, three components, on an Intel Mac under macOS 12, adopting a
collector database that predated it. It has survived a supervisor restart and a `kill -9` of
the collector under it. Two things cost an outage each on the way and are fixed —
`launchctl bootstrap` losing a race with the `bootout` before it, and the unit taking its
`PATH` from the shell that ran the install, which is how an executor ends up unable to find
`adb`.

Since 0.8.0, CI smoke jobs in `fleet.yml` run what had only been built. Each
runs on every pull request that touches `fleet/`, `collector/` or
`runner-machine/`:

- **systemd.** `systemd smoke` installs the built bundle as a systemd user unit on Ubuntu,
  checks it with `systemd-analyze verify`, waits for its collector to answer, and uninstalls
  it.
- **launchd.** `launchd smoke` does the same on `macos-latest`: `fleet service install`
  writes the LaunchAgent and bootstraps it into the runner's `gui/<uid>` domain (GitHub's
  macOS runners have a logged-in GUI session, and the job prints it first). It waits for the
  collector to answer and the agent to register, runs `fleet service status`, reinstalls once
  so the bootout/bootstrap race is hit and retried rather than trusted -- the first run printed
  "launchd is still letting go of the old job; waiting" and recovered -- then uninstalls and
  checks nothing answers, the plist is gone and launchd no longer has the label.
- **The Windows scheduled task.** `windows task smoke` runs the same lifecycle on
  `windows-latest`. Its first run found that the task had never worked: the command it
  stored kept the backslashes from a `\"` escaping meant for a `cmd` prompt, so the task
  ran `\"C:\...\node.exe\"` and failed with "file not found". Fixed, and `fleet service
  uninstall` (and `stop`) now kill `fleet up`'s process tree by the supervisor's pid before
  ending the task, because deleting a task does not stop it and Windows does not take a
  parent's children down with it. With that, a Windows machine agent registered against a
  real collector for the first time.
- **A container, on both architectures.** `container smoke` builds `fleet/Dockerfile`,
  starts `fleet up` in it, and waits for its machine agent to register. Its first run found
  the image could not start on a fresh volume. `container smoke (arm64)` builds it natively
  on GitHub's arm64 runner and checks the container reports `aarch64` before doing the same.

What has still not been run:

- **A service surviving a reboot**, on any of the three. CI installs and starts each unit;
  nobody has watched one come back at boot or at logon on a real machine.
- **Windows stopping gracefully.** The task is stopped by killing the process tree, so the
  collector does not drain; there is no signal Windows lets one process send another that
  Node turns into SIGTERM.
- **`install.ps1`.** No PowerShell was available to parse it, let alone run it. `install.sh`
  *has* been run against the real v0.5.0 release on macOS/arm64: checksum verified, binary
  installed and reporting its version.

MIT — see [LICENSE](../LICENSE).
