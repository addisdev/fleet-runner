# Host workloads

Claimed by an executor process on a Mac, with `"executor": "host"`, and driving
a device from *outside* over adb or `simctl`. Installing an APK or tapping
through a UI test is not something an app can do to itself.

The executor runs wherever the devices are physically attached. See
[Deploy](../deploy/index.md) for where it lives and what it needs on `PATH`.

## `enrol`

Tell every attached device which collector to talk to, without anybody typing
an address.

```json
{ "workload": "enrol", "executor": "host",
  "params": { "url": "http://fleet-host.local:8788" } }
```

The enrolment screen has always said the hard part is typing an address on a
touch keyboard without a typo. A QR code answers that for a phone, because a
phone has a camera. It answers nothing for a television, which has neither a
camera nor a keyboard worth using, and a Roku remote has no text entry beyond an
on-screen grid.

There are two ways out: the device finds the brain, or the brain reaches the
device. [Discovery](../deploy/index.md) is the first. This is the second, and it
is the one that still works when multicast is blocked — which is guest wifi,
most offices, and every Docker bridge network.

Each driver knows its own mechanism:

| Driver | How |
|---|---|
| `adb` | `am start -S --es base_url <url>` — the Android runner has read this since the shelf was built |
| `simctl` | `simctl launch` with `SIMCTL_CHILD_FLEET_URL` |
| `devicectl` | `devicectl device process launch --payload-url fleetrunner://join?url=…` |
| `roku` | `POST /launch/dev?fleet_url=<url>` over ECP |

### It verifies, because all four fail silently

This is the whole reason the workload is more than a shell script. Every one of
those mechanisms reports success for a device that did not enrol: `am start`
exits 0 and prints `Error type 3` when the package is not installed; a `simctl
launch` succeeds against an app that ignores its environment; an ECP launch
returns 200 for a channel that then cannot reach the address it was handed.

So a device's result row is **"it registered with that collector within the
window"**, or the reason it did not — and the reason names which half failed,
the launch or the registration after it. Ninety seconds by default,
`params.wait_s` to change it.

Registration is detected by watching for a device id that was not in the
registry before. Not by name: the runner chooses its own id and nothing outside
the device can predict it — a Roku's is `GetChannelClientId()`, a per-publisher
value ECP does not expose. The cost is that an unrelated device registering
during the window would be credited to this enrolment, which on a shelf being
deliberately enrolled is a fair trade for a check that works at all.

!!! warning "A loopback address is refused"

    Omitting `params.url` uses the collector this executor claims from, which is
    usually right. If that is `127.0.0.1`, the job fails immediately rather than
    enrolling a shelf onto an address no other device can reach — a failure that
    otherwise looks like a network problem for days. Pass the LAN or tailnet
    address explicitly.

**Status: the launch path has never been run against a device.** No Android
device was attached and no simulator was booted on the machine this was written
on. What is tested is every path that decides *not* to enrol: the loopback
refusal, no targets, a driver with no mechanism, and one device's failure not
stopping the others.

The Apple half is closer than that suggests: the runner reads `FLEET_URL` from
its launch environment and handles `fleetrunner://join`, and both the iOS and
tvOS apps were built and their `Info.plist` confirmed to register the scheme.
What has not happened is a device being launched with either.

## `install`

One artifact onto every attached device — `adb install` on Android,
`simctl`/`devicectl` on iOS.

```json
{ "schema": 1, "job_id": "install-903", "workload": "install", "executor": "host",
  "app": { "name": "your-app-android", "build": "903", "sha256": "latest" } }
```

`"sha256": "latest"` resolves to the newest build published for that app name.
That is the mechanism that stops a nightly testing a build older than the code
it guards — see [Publish on merge](../integration/publish-on-merge.md).

With nothing attached, the job is claimed and fails cleanly with
`no android targets attached`, which is the correct answer rather than a hang.

## `explore`

A vision model uses tonight's build the way a person would, and leaves a short
list of reproduced bugs for the morning: crashes, hangs, blank screens, controls
that do nothing, accessibility gaps, visual defects and goals that did not hold.
Every candidate is replayed on a clean install before it is filed, and your
verdicts on the [Findings page](../explore/findings.md) decide which checks keep
running.

```json
{ "schema": 1, "workload": "explore", "executor": "host",
  "app": { "name": "greenfolio-android", "build": "nightly", "sha256": "latest" },
  "targets": { "executor": "ultra", "match": "os ~ 'android'", "exclusive": true },
  "params": { "app_id": "com.taylab.greenfolio.debug", "app_key": "greenfolio",
              "minutes": 100, "conditions": ["baseline", "dark", "locale:es"] } }
```

It drives Android phones and TVs over adb, iOS and tvOS through the FleetDriver
UI-test bundle, and a Roku through tvloop. It has a
[section of its own](../explore/index.md): a
[laptop quickstart](../explore/quickstart.md),
[how a night works](../explore/how-it-works.md),
[mission cards](../explore/missions.md), and the full
[job spec](../explore/job.md).

## `upgrade-test`

Does the version users already have survive becoming this one? Almost no app
project automates this, and it is the failure that actually loses people. A
clean install passes every suite in the fleet; the path nobody runs is a real
user with two years of data taking an update and the migration dropping a table.

```json
{ "schema": 1, "job_id": "upg-1", "workload": "upgrade-test", "executor": "host",
  "app": { "name": "app-android", "build": "latest", "sha256": "latest" },
  "params": { "from_sha256": "<the build users have>",
              "seed_flow": "seed-account", "verify_flow": "account-survived",
              "app_id": "com.example.app" } }
```

Five steps: install the old build, seed it with a flow, install the new build
**over** it, launch, verify. Step three is the one that has to be right —
`adb install -r` and simctl both upgrade in place and keep the sandbox, and an
uninstall between the two would make this an install test with extra steps that
passes forever.

**The stage is on every row and is the point of the row.** A failure at
`install-old` or `seed` is the old build's problem and says nothing about the
upgrade; at `upgrade` it is packaging, a signature mismatch or a downgraded
versionCode; at `launch` it is a migration that crashes on start; at `verify` it
upgraded, it launched, and the data is wrong. "upgrade-test failed" without the
stage sends somebody to read the wrong logs.

`from_build` must already be resolved to a hash. The executor deliberately does
not resolve build names — the collector owns publish ordering, and a workload
guessing which artifact "1.4.0" meant could pick a different one than the
dashboard shows.

## `build-check`

Is this tester build fit to hand to a person? The first two minutes a person
would spend with it on their own phone, spent by a phone on the shelf instead:
does it install over the build before it, does it open, does each main tab open,
and does all of that hold at the largest text size.

```json
{ "schema": 1, "job_id": "check-1", "workload": "build-check", "executor": "host",
  "app": { "name": "app-android", "platform": "android", "build": "1.4.0-52", "sha256": "<the build>" },
  "params": { "app_id": "com.example.app", "previous_sha256": "<the build before it>" },
  "targets": { "device_id": "<a phone>", "exclusive": true } }
```

**From Google Play.** A build on a Play testing track is taken from Play, on the
phone, the way a tester takes it: the app's page, Update, and a wait for the
version to change. Name the build instead of an artifact:

```json
{ "schema": 1, "job_id": "check-2", "workload": "build-check", "executor": "host",
  "params": { "app_id": "com.example.app", "app_name": "Example", "install_from": "play", "version_code": 52 },
  "targets": { "device_id": "<a phone>", "exclusive": true } }
```

`app_name` is how the app's title starts there; Install and Update are pressed only
under it, because a Play page also sells other apps. `store_wait_s` is how long to
wait for the build before the job is skipped (15 minutes unless it says otherwise;
`play_wait_s` is its older name).

The phone's Google account has to be among the app's testers. For an app with
Play's automatic protection this is the only way in: such an app refuses to open
unless Play installed it, and a job that sideloads one is skipped and says so.

There is no flow to write and no model to ask. The tabs are read from the bar
along the bottom of the screen (or named with `params.tabs`), and every answer
comes from the crash log, the app in front, the picture and the tree. The row's
error is a sentence: `failed at Journal: it crashed (...)`.

**The app stays installed.** The copy left on the phone is the build the next
check updates from, with whatever account and records it holds. Sign it in once
and every later check is made over real data. `previous_sha256` is only for a
phone that does not have the app yet.

**Read the notes with the pass.** `build_check.notes` says what a passing row
does not cover: a clean install because there was nothing to update from, or an
app that was signed out, where nothing could be seen to survive. A locked phone,
an Android too old for the app and a full disk are `skipped`, never a pass.

An app that refuses screenshots (`FLAG_SECURE`) is checked from the phone's own
description of the screen instead, and the notes say there are no pictures.

### On an iPhone

The same check, the same row and the same sentences, driven through FleetDriver
([how it works](../explore/surfaces.md#apple-devices-fleetdriver)). A simulator takes a build from the
artifact store: the `.app`, zipped with `ditto -c -k --keepParent`.

```json
{ "schema": 1, "job_id": "check-3", "workload": "build-check", "executor": "host",
  "app": { "name": "app-ios", "platform": "ios", "build": "1.4.0-52", "sha256": "<the zipped .app>" },
  "params": { "app_id": "com.example.app" },
  "targets": { "device_id": "<a simulator>", "exclusive": true } }
```

A build signed for the App Store cannot be put on a real iPhone from a Mac, so there
it comes from TestFlight:

```json
{ "schema": 1, "job_id": "check-4", "workload": "build-check", "executor": "host",
  "params": { "app_id": "com.example.app", "app_name": "Example", "install_from": "testflight",
              "version": "1.4.0", "build": "52" },
  "targets": { "device_id": "<an iPhone>", "exclusive": true } }
```

It opens TestFlight, finds the app's own row by `app_name`, presses Update or Install
in that row and nowhere else, and waits until the phone reports that version and
build. `app_name` is the whole name as TestFlight shows it; a subtitle after a colon or a
dash can be left off. A later build than the one asked for is a skip, not a pass.

**What it leaves to a person.** An invitation, TestFlight's terms, a sign-in and a
password each end the job as `skipped`, with the reason. So does a screen it cannot
read, with a picture of it.

**A permission question** from the app under test ("Example" Would Like to Send You
Notifications) is answered Don't Allow, and the row's notes say so. Any other question
the phone asks is left alone and the job is skipped.

**What is different from Android:**

- The tabs come from the app's tab bar. An app that draws its own bar needs `params.tabs`.
- On a simulator a crash is read from the log. On a real iPhone the log is not read, so
  the row says `the app closed`.
- The largest text is the phone's own setting on a simulator. Nothing on a Mac can change
  it on a real iPhone, so the app is launched with
  `-UIPreferredContentSizeCategoryName UICTContentSizeCategoryAccessibilityXXXL`, which
  holds for that launch and leaves the phone as it was. If the text on the first screen did
  not change size, the notes say so.

**The phone** needs its passcode off (a locked phone is `skipped: the phone is locked`,
in seconds), Auto-Lock on Never, Developer Mode and UI Automation on, and TestFlight
signed in with an account among the app's testers. The Mac needs a FleetDriver signed for
that phone; see [a driver for a real iPhone](../deploy/ios-executor.md#a-driver-for-a-real-iphone).

!!! warning "Not proven yet"
    Everything up to TestFlight has been run on an iOS 27.2 simulator, and the locked
    answer on a real iPhone. No lab phone is signed in to TestFlight yet. The TestFlight
    steps have been run only against a stand-in app, drawn from what TestFlight looks like,
    so the first real run may well be a skip with a picture. Also unproven on a real phone: FleetDriver answering this
    workload over the cable, starting with the screen dark, and how long TestFlight takes to
    offer a new build.

## `size-report`

The cheapest workload here. No device, no install, no toolchain: it fetches an
artifact a `build` job published and reads its zip central directory. So it can
run on every push forever, and the value is the trend — a graph of download size
per build answers "when did this get big" months later, which nobody can answer
retrospectively without having measured all along.

```json
{ "schema": 1, "job_id": "size-1", "workload": "size-report", "executor": "host",
  "app": { "name": "app-android", "build": "latest", "sha256": "latest" } }
```

Three numbers, because one misleads:

| Metric | What it is |
|---|---|
| `artifact_bytes` | the archive: what CI publishes and the store holds |
| `download_bytes` | the sum of compressed entries: roughly what a user waits for |
| `installed_bytes` | everything unpacked: roughly what it occupies on the device |

They differ by a lot — native libraries compress well and resources do not — and
quoting one when somebody meant another is the usual way a size report misleads.

Native libraries group **per ABI** rather than as one `lib/`. `lib/` being huge
tells you nothing you did not know; `lib/arm64-v8a` being 18 MB of it tells you
what to split.

## `atlas`

The Screen Atlas: every screen of an app on one version, captured **once**, kept
as one browsable set, and diffed against the version before. One capture then
serves the jobs that otherwise capture the same screens on their own: a PR's
proof, store screenshots, promo frames, the visual diff between versions, and
the largest-text overflow check.

The lab does not learn each app's screens. An app already has a walk that
visits them (a UI test in screenshot mode, run by a script in its repo), and its
**recipe** (`atlas.json`, anywhere in its repo) says how to run it and how its
file names read:

```json
{ "schema": 1, "app": "homelake",
  "platforms": { "ios": {
    "command": ["lab/atlas/ios-walk.sh", "{udid}", "{work}/e2e-ios"],
    "shots_env": "SHOTS",
    "pattern": "^(?<screen>.+)-(?<state>dayone|full)-(?<variant>light|dark|lightAX5|darkAX5)-atlas\\.png$",
    "screen": "{screen}.{state}",
    "variants": { "light": "light", "dark": "dark", "lightAX5": "light-ax5", "darkAX5": "dark-ax5" } } } }
```

The workload runs the command from the checkout with `$SHOTS` set to an empty
folder, then files every PNG the pattern names as
`<root>/<app>/<version>/<platform>/<screen>__<variant>.png`, beside an
`index.json` (each shot's sha256, size and pixels; the first fields are the
launch kit's `captures.json` fields) and an `index.html` (one row per screen,
one column per variant). A file the pattern does not name (a failure shot) is
left out and counted. iOS and Android may be captured on different hosts; the
index merges them.

```json
{ "schema": 1, "job_id": "atlas-homelake-0.9.76-ios", "workload": "atlas", "executor": "host",
  "params": { "checkout": "~/src/homelake", "recipe": "lab/atlas/homelake.json", "version": "0.9.76",
              "baseline": "0.9.75", "store": "ultra:mnt/photos/atlas", "catalog": "ultra:screen-atlas" },
  "targets": { "match": "os ~ 'ios'", "exclusive": true }, "lease": { "ttl_s": 900 } }
```

**Metrics:** `shots`, `screens`, `capture_s` and, with a `baseline`, `changed`
(changed, resized, new or gone). The artifacts are the index, the sheet and the
diff.

- **`baseline`** diffs the new version against an earlier one in the same root,
  screen by screen: pixelmatch at its 0.1 colour threshold with antialiasing
  ignored; a shot is `changed` above `threshold_pct` (0.1%) of its pixels,
  `resized` when its size changed, `new` or `gone` when only one side has it.
  The report is `<version>/diff-from-<baseline>/report.html`, changes first.
- **`store`** copies the version folder (rsync over ssh) and then compares every
  shot's sha256 on the far side with the index, ignoring macOS's `._*` files.
  On this lab the NAS is mounted only on ultra (`~/mnt/photos`), so the store is
  `ultra:mnt/photos/atlas`.
- **`catalog`** puts `index.json` and each diff (`diff-from-<v>.json`) on a
  local disk as well. Lake collectors run under launchd, and launchd cannot read
  the NFS share; never point a symlink from a scanned tree into the NAS.

The same work runs outside the queue as a command, for a person or a session:
`npm run atlas -- capture|import|diff|store|ls` in `collector/` (usage at the top
of `collector/scripts/atlas.ts`).

One device per platform, on purpose: the atlas is a record of the app, not a
device matrix (that is `locale-shots` and `a11y-audit`).

### Once per build, on its own

Nothing queues an atlas job by itself: the workload waits for somebody to ask
for a version. `collector/scripts/atlas-night.ts` asks. A host's night queue
runs it every night, and for each app in `collector/deploy/atlas/apps.json` it
looks for a build it has not photographed yet. With none it ends in seconds.
Several builds since last night are one capture, of the newest.

| `trigger.kind` | The build | How the screens are taken |
|---|---|---|
| `tester-build` | The newest successful run of a release workflow that was started by hand (`repo`, `workflow`; read with `gh`) | `walk`: the app's own atlas recipe, from a checkout of that build's commit |
| `night-build` | The simulator build `nightly-builds.sh` left in `dir` tonight | `launches`: the build started once per screen with a debug launch argument. Nothing is built, which is what makes a TV app cheap |

```text
~/atlas/captures/<YYYY-MM-DD>/<folder>/<screen>__<variant>.png
~/atlas/captures/<YYYY-MM-DD>/<folder>/status.json
~/atlas/state.json                        the last build of each folder, and whether it is done
~/atlas/repos/<folder>                    its own checkout; build products are removed after each walk
```

`status.json` holds `app`, `platform`, `household`, `build`, `commit`, `built`,
`device`, `started`, `finished`, `minutes`, `pictures`, `complete` and `error`.
A set is filled aside and renamed into place, so a folder with a `finished`
time is whole. `complete: false` means the walk stopped early: a screen missing
from that set is not a screen the app lost.

- **Whose data it is has to be said.** An app with no `household` line is
  refused. Every simulator is made for the run and deleted after it, so no
  signed-in account can be on it, and a walk does not start while another
  process holds one of its `ports`.
- **`minutes` is a hard limit**, the build included. A walk past it is stopped
  with everything it started, and the pictures it had are kept.
- **A set shows one day.** A walk that could still be running at midnight lets
  the other apps go first, then starts just after midnight. Until then the job
  sleeps, so the queue's `max_minutes` has to cover that wait too.
- **`until` ends a walk early, as finished**, at the first line of its output
  that matches: a walk's later parts can cost more than they show every build.
  `give_up` ends it as failed.
- **`min_pictures`**: a smaller set is a walk that broke, so it is not
  published and the build is tried on one more night.
- **A TV's Home Screen is not a screen of the app.** Each launch is compared
  with the Home Screen before it, tried once more, then left out and named in
  `error`.
- **A failed build is left after its second night**, until the next one.
- **`keep`** (3) captures per folder stay; below `min_free_gb` (25) nothing runs.

`npx tsx scripts/atlas-night.ts --dry-run` says what tonight would do. To
schedule it, copy `deploy/atlas/night/screen-atlas.json` to
`~/night/recurring/`. Its place in the queue is after `fleet-explore-builds`,
which makes the TV build.

## `tvloop`

Runs [tvloop](../explore/surfaces.md#roku-through-tvloop)'s hardware suite
against a Roku on the executor host's network. tvloop is the Roku development
CLI and already has a hardware nightly, aimed at a self-hosted Actions runner
nobody carries; this workload runs the same steps on the fleet instead.
**tvloop drives, the fleet lends**: tvloop knows how to talk to a Roku, and the
fleet's part is the device lock, the address, the password and filing what came
back.

```json
{ "schema": 1, "job_id": "tvloop-1", "workload": "tvloop", "executor": "host",
  "targets": { "match": "os ~ 'roku'", "exclusive": true },
  "params": { "steps": ["doctor", "install", "hardware", "replay"] } }
```

| Step | What runs | |
|---|---|---|
| `doctor` | `tvloop doctor --json` | A failure stops the run |
| `install` | `tvloop install --force` | Sideloads the checkout's channel into the Roku's one dev slot, **replacing whatever is there**. A failure stops the run |
| `spike` | `tools/m0-spike.mjs --full` | Opt-in, not in the default: ten sideloads, slow |
| `hardware` | tvloop's vitest suite with `--testNamePattern hardware` | |
| `replay` | `tvloop replay --reporter junit` | The JUnit counts become the row's test counts |

The default is doctor, install, hardware, replay. `params.flows` picks which
flows to replay (default: all of the checkout's `tests/flows`), and
`params.dir` the checkout, which must be built: `FLEET_TVLOOP_DIR`, then
`~/tvloop`. A host with no built checkout **fails** the job and says how to
build one, because that is misconfiguration.

**`exclusive` matters more here than anywhere.** A Roku holds exactly one dev
channel, so two jobs sideloading onto it at once is a corrupted run, and the
lock is held around the whole suite.

**The developer password is a Keychain item on the executor host**: service
`fleet-roku-dev` (`FLEET_ROKU_KEYCHAIN_SERVICE` to change), account `rokudev`.

```bash
security add-generic-password -s fleet-roku-dev -a rokudev -w
```

Without it a job of only Rokus is **skipped, not failed**: its row reads
"skipped: no Roku developer password on this host" with that command, because
it is a setup step nobody has done yet rather than a broken build. A Keychain
that refuses access fails the job. The password is passed to tvloop in its
environment and scrubbed from every log and report before upload, since the
artifact store is readable by anyone who can open the dashboard.

Only one executor should report the Rokus as its own devices: the host started
with `FLEET_ROKU=1`.

### Fire TV and Android TV

With `params.androidtv: { "package": "com.example.app.debug" }`, adb devices
that declare leanback run alongside the Rokus, each through a generated
`tvloop.toml`. Only `doctor` and `replay` run on them (install, spike and
hardware are the Roku adapter's), and they need no Roku password.
`params.androidtv.flows` replays a different set on the TVs.

A green TV row says less than a Roku row. tvloop's Android TV adapter reads no
logcat, so `assert noErrors` cannot fail there; its launch is `monkey` with
one random event, so a replay can start with a stray key; and a flow that
asserts focus or visibility always fails, because it has no Android UI tree.

### What is not proven

The fleet's Roku has never run this suite: its developer password is not in
the host's Keychain, so no run from the fleet has got past the skip. The step
sequencing, the skip, the scrubbing and the Android TV path are covered by
unit tests that fake each step's exit code; the Android TV adapter's caveats
above were seen driving an Android TV emulator through tvloop, not from this
workload on a real TV.

## `ui-test`

Maestro flows or an XCUITest bundle, per device, with the JUnit report parsed
back into results and uploaded as an artifact.

```json
{ "workload": "ui-test", "executor": "host",
  "app": { "name": "your-app-android", "build": "903", "sha256": "latest" },
  "suite": { "kind": "maestro", "flows": "your-app/smoke.yaml" },
  "targets": { "exclusive": true },
  "lease": { "ttl_s": 1200 } }
```

Flows resolve relative to `examples/flows/` in the executor's working
directory (`FLEET_FLOWS_DIR` to change). `exclusive`
takes a device lock for the run, because two suites tapping the same phone is
not a test.

**A failing Maestro run says which step broke.** The device row's `error` is
the first failing flow and its assertion, read from the JUnit report
(`smoke: Assertion is false: "Fleet Runner" is visible`), `test.failing_flow`
names the flow, and the report itself is the row's artifact
(`GET /api/v1/artifacts/<sha>/content`). When Maestro produced no report at
all, the error is its exit code and the last line it printed to stderr, never
its command line, which carries the test account's password. Until 0.9 the
reason was in the uploaded report and nowhere else.

### A flow that stops on purpose

Maestro cannot end a flow early with a pass. A flow that finds nothing to do
(already following, a dry run, no recent post) can only say so by failing an
assertion on a marker string, and stored as failures those drowned the real
ones. A Maestro `ui-test` opts in to reading them as skips with
`suite.skip_marker`, a regular expression (JavaScript syntax, no flags):

```json
"suite": { "kind": "maestro", "flows": "social-phone/run/x/04-follow.yaml",
           "skip_marker": "(?:IG|PT|FB|TH|TT)SKIP:[^\"]*" }
```

A failing flow whose failure text matches is a **deliberate skip**, not a
failure:

- `test.failed` leaves it out and `test.skipped` counts it.
- When nothing else on the device passed or failed, the device row is
  `ok: true` with `skip_marker` set to the matched text
  (`IGSKIP:already-following`). Write the pattern to cover the whole marker:
  the match is the reason, so a bare `IGSKIP` would say only that.
- The row's `error` and the uploaded JUnit report stay exactly as Maestro
  wrote them, so a reader that parses either for the marker sees what it
  always did.
- A job whose every device skipped this way closes as **`skipped`**, with
  `last_error` `skipped: <marker>`, and its summary verdict is `skipped`:
  never a pass and never a failure. The summary's device row keeps
  `skipped: false` (something ran) and carries `skip_marker`; that field is
  how a reader tells "the flow chose to stop" from "nothing ran".
- A real failure beside a skip still fails the device, and is its reason.
- Failures-only result queries (`fleet_results failures_only`, `?ok=false`)
  and the flaky detector leave a marker skip out.

Jobs without the field behave exactly as before. The brain refuses a pattern
that does not compile, matches the empty string (`.*` would turn every
failure into a skip), is longer than 200 characters, or sits on anything but
a Maestro `ui-test`.

### A sleeping phone

Before it drives an Android device's screen, `ui-test` (and `locale-shots`)
wakes it and asks the lock screen to go away. A phone on the shelf sleeps
between jobs and Maestro does not wake it, so a flow used to run against a dark
lock screen and fail on its first assertion, which read as the app being
broken. A lock screen with a PIN, pattern or password cannot be dismissed from
here: that device's row is `skipped` with the reason, and the fix is to set the
test device's screen lock to None or Swipe. Emulators have no lock screen.

### Regression tests from fixed findings

`params.regressions` adds the app's fixed night-QA findings to the run. Set it
to the app key the findings are filed under (what `fleetr findings` shows in
the APP column), or `true` to use `app.name`:

```json
{ "workload": "ui-test", "executor": "host",
  "app": { "name": "greenfolio-android", "build": "nightly", "sha256": "latest" },
  "suite": { "kind": "maestro", "flows": "greenfolio/smoke.yaml", "app_id": "com.taylab.greenfolio.smoke" },
  "params": { "regressions": "greenfolio" },
  "targets": { "match": "os ~ 'android'", "exclusive": true } }
```

At run time the executor asks the collector for the app's **active**
regression flows (`GET /findings/regressions`), and after the suite's own flow
runs each one whose finding was on the same platform as the device. A finding
joins by being marked Real and then Fixed; nobody edits the schedule. `flows`
may be left out to run only the regression flows; a device with none to run is
then skipped, not passed. The lab's `nightly-bug-garden-regressions` is a
working example: the garden's defects are planted, so a bug-garden finding
marked fixed comes back on every run and reopens, which is the mechanism
proving itself rather than a bug.

Each stored flow is adapted before it runs: its `appId` becomes the job's
`suite.app_id` when the job sets one (night QA often explores `.debug`; the
nightly may test `.smoke`), and a relative `runFlow` (the mission's sign-in
flow) is resolved under the flows directory. The suite's sign-in variables
reach the flow as they reach the suite's.

What a run asserts depends on the finding's check:

| Finding | On Android | Elsewhere |
|---|---|---|
| `crash`, `anr` | No new crash or ANR of the package in `logcat -b crash` / `am_anr` during the flow. A new one is `reproduced` and **reopens the finding** | Replays without error; the crash is not checked, and the detail says so |
| Any other check | Replays without error | Replays without error |

"Replays without error" is all a replay can claim for a check whose oracle was
a model or a heuristic: the flow repeats the steps, not the judgement. A flow
that fails is `failed` and fails the row, without reopening the finding,
because a step that no longer replays may be a redesigned screen. tvloop flows
are skipped (ui-test drives Maestro). Each regression counts as one test in
the row's `passed`/`failed`, is listed in `test.regressions` with its outcome,
and a failing one is named in the row's `error`. The regressions run outside
`params.network` shaping. Not yet run on the lab; see [Regression
tests](../explore/findings.md#regression-tests).

**iOS UI tests need a Mac with full Xcode.** `simctl` and `devicectl` ship with
Xcode, not the Command Line Tools, so they run on a different executor from the
Android work. [The iOS executor](../deploy/ios-executor.md) covers standing one
up.

## `cold-start`

Launch the installed build from cold, warm and hot; p50 and p95 per state, per
device.

**Metrics:** `launch_ms`, `launch_state`.

Cold-start on iOS is not offered: `simctl` returns at process spawn rather than
at first frame, so the number would measure the wrong thing.

## `app-soak`

Memory, jank and crashes over hours.

**Metrics:** `pss_mb`, `jank_pct`, `crashes`, `app_state`.

No PSS on an iOS simulator — only host RSS is available there, which counts
shared pages Android's PSS does not, so the two are not the same quantity and
the workload says so rather than reporting one as the other.

## `a11y-audit`

The accessibility tree diffed against a baseline, at the largest dynamic type.

Bold text below Android 12 is refused: the setting writes and nothing reads it,
so a pass would prove nothing.

## `locale-shots`

A screenshot flow under every locale, including RTL, bundled as a store-ready
contact sheet.

**Metrics:** `locales`, `shots`.

!!! tip "The check that catches a green run that measured nothing"

    It **fails a device when two locales produce byte-identical screenshots.**
    An app whose locale setting never reached it is otherwise indistinguishable
    from a correct run: the setting reads back fine, every folder exists, and
    every folder is in English.

Locale is not settable on a physical iPhone, and the workload refuses rather
than pretending.

## `web-test`

Playwright suites from `web-specs/` against `targets.url`, one result row per
config project. Needs an executor started with `FLEET_WEB=1`.

`params.browser` picks the projects: one name, an array run in sequence, or
`"all"` for everything in `playwright.config.ts`. The executor beacons between
projects, so the lease budgets one project rather than the whole matrix.

## `web-shots`

The capture half of visual regression. Reads `web-specs/<site>/shots.json` —
pages with optional `waitFor`, `mask` selectors, `fullPage` and `settle_ms`,
plus the profiles to capture under — screenshots every page × profile, and
uploads the PNGs.

![The Visual screen: two pages across two browser profiles, every cell diverged from its accepted baseline by around one to two percent after a theme colour changed](../img/visual.png)

Each capture is diffed with pixelmatch **on the executor**, because baselines
are only comparable to pixels rendered by the same host. A page over its
`threshold_pct` (default 0.1%) fails with `diff_pct` and a diff-image artifact.
A page with no baseline **passes** with a "new: no baseline" note until somebody
accepts a shot.

### Signed-in pages

A page behind a sign-in is captured by naming the account in the job and the
form in the manifest:

```json
"suite": { "kind": "playwright", "flows": "jerv",
           "credentials": { "account": "showcase@example.com" } }
```

```json
"signin": { "path": "/", "email": "#email", "password": "#password",
            "submit": "#signin-submit", "waitFor": "#dash:not([hidden])" }
```

The executor reads the password from its own login Keychain (service
`fleet-ui-test`, added with
`security add-generic-password -s fleet-ui-test -a <account> -w`, which
prompts). It never travels in the spec. Each page signs in through the form
before its capture, unless it sets `"signedIn": false`, which is how the
signed-out view of the same link is shot. A job and a manifest that disagree
(an account with no `signin` block, or the reverse) fail before a browser
launches. Device profiles cannot sign in and fail their slot. After a
signed-in run, traces and videos stay on the executor, because they hold the
typed password.

### Real phone screens

Two profile names expand to real hardware attached to the claiming executor, one
profile and one baseline per device, because two phones have two screens:

| Meta-name | Becomes | How |
|---|---|---|
| `android-device` | `android:<serial>` per Android device | Real Chrome driven via Playwright over adb |
| `ios-sim-safari` | `ios-sim:<name>` per booted simulator | Safari via `simctl openurl`, status bar pinned to 9:41 |

A meta-name that finds no hardware **fails its slot rather than quietly
shrinking the matrix**. Pin device captures to the executor whose shelf holds
the devices.

Real-iPhone Safari has no capture path; a `WKWebView` inside the runner app
covers it instead, and the profile is named `webkit` rather than `safari`
because a `WKWebView` has no reader mode and no content blockers, and somebody
reading "safari" in a baseline matrix would believe a stronger claim than the
capture supports.

## `web-audit`

Crawls `targets.url` with a real browser and audits every rendered page: titles,
descriptions, canonicals and their site-wide duplicates, h1s, JSON-LD validity,
Open Graph tags and their picture, image alt text, redirect chains, broken
internal links with who links them, and bounded external-link checks. It reads
the sitemaps robots.txt names, crawls their pages too, and compares them with
what it found; reads robots.txt as a crawler would; and checks that every
address in `llms.txt` answers. Then it re-renders each page under a phone profile
for viewport meta, content overflow, tiny text and tap targets.

A real browser rather than `fetch`, because these are single-page apps and
`fetch` would bless a blank body.

**The rules are one file**,
[`collector/src/web/site-rules.json`](https://github.com/taylab-studio/fleet-runner/blob/develop/collector/src/web/site-rules.json):
every limit (a title is 30 to 65 characters, a description 70 to 165), every
check, and whether it is a `must`, which fails the run, or a `should`, which is
recorded and does not. No site can loosen them for itself.

**What a site can say** is in `web-specs/<site>/audit.json`, named by
`suite.flows`. All of it is optional:

| Field | |
|---|---|
| `url` | the site this spec is for; a job aimed at another is refused |
| `indexable` | `false` for a site kept out of search on purpose: the checks marked `index_only` go quiet, and an open robots.txt becomes the surprise |
| `user_agent` | the name every request gives; the browser's own when unset |
| `delay_ms` | the least time between two requests the crawl starts; 0 |
| `ai_crawlers` | `true` to require the rule in `site-rules.json`'s crawler lists: search and AI search in, AI training out |
| `exclude` | regexes on the path; a match is never requested |
| `max_pages` | 200. Stopping early is a finding |
| `external_links` | `skip` to leave links to other sites alone. `max_external` (50) bounds them |
| `allow_external` | regexes on a hostname; a match is never requested |
| `mobile` | `false` to leave out the phone pass |

A spec per public site is in `web-specs/sites/`, and `npm run seed:schedules`
gives each a weekly crawl, switched off until somebody turns it on.

```json
{ "schema": 1, "job_id": "audit-1", "workload": "web-audit", "executor": "host",
  "suite": { "kind": "playwright", "flows": "sites/example.com" },
  "targets": { "url": "https://example.com/" } }
```

**Metrics:** `pages_crawled`, `issues_error`, `issues_warn`.

**Artifacts:** `<job_id>-audit-report.json`, page by page for a person, and
`<job_id>-site-audit.json`, the findings as rows for a table. The second one's
shape is
[`site-audit.schema.json`](https://github.com/taylab-studio/fleet-runner/blob/develop/collector/schemas/site-audit.schema.json)
and does not change under a program that loads it:

```json
{
  "schema": 1, "site": "example.com", "date": "2026-01-31",
  "started_at": "2026-01-31T08:00:04.512Z", "job_id": "audit-1",
  "start_url": "https://example.com/", "rules_version": 1, "pages_crawled": 42,
  "rows": [
    { "site": "example.com", "date": "2026-01-31", "page": "https://example.com/about",
      "check": "title-length", "level": "should", "detail": "title is 71 characters; 30 to 65 is the rule" }
  ]
}
```

`date` is in UTC. `page` is `null` when the finding is about the whole site. One
page can have several rows for one check, so those are not a key together. A
site with nothing wrong has no rows: the fields around them say it was crawled.
A run that broke before the end uploads neither file.

**What it does not do.** It never signs in. It judges the rendered page, so a
tag a script adds counts; [`web-unfurl`](#web-unfurl) reads what a preview bot
sees. It does not measure speed. In `llms.txt` an address on another site is
asked for only if that site's robots.txt allows it, and only a 404, a 410 or no
answer at all counts against it; the report's `not_checked` lists the ones left
alone. A page redirected to another page of the site is audited once, where it
lands.

## `web-unfurl`

Fetches the **raw HTML** the way link-preview bots do — no JavaScript — under
several bot user-agents, and validates og and twitter tags plus the og:image
itself.

This exists because Open Graph tags injected client-side unfurl as nothing on
every platform, and **a browser-based check can never see that bug.** It needs
the raw HTML, which is the opposite of what the rest of the web auditing does.

## `web-read`

Read a public page that builds itself with scripts, for a reader that follows
robots.txt. A plain fetch of such a page returns an empty shell; this loads one
URL in a headless browser, waits, and returns what a person would see as text,
plus the built HTML.

```json
{ "schema": 1, "job_id": "read-1", "workload": "web-read", "executor": "host",
  "targets": { "url": "https://example.com/" },
  "params": { "user_agent": "ExampleReader/1.0 (+https://example.com/reader)" } }
```

| Param | |
|---|---|
| `user_agent` | required: the caller's own honest name, sent exactly as given |
| `wait_ms` | how long the page gets to build itself after it loads; 3000, at most 15000 |
| `max_bytes` | where the HTML, and the text, are cut; 2,000,000 |

The answer is the `web_read` object on the `web:read` result row, which
`fleetr results read-1 --device web:read --json --payload` prints under
`items[0].payload`:

| `outcome` | Job closes as | Means |
|---|---|---|
| `ok` | passed | the page was read. Check `status` too: a 404 page is also a page |
| `refused` | **skipped** | the site said no: HTTP 401, 403, 429 or 503, or a human check |
| `left-site` | **skipped** | the page's script went to another site, which was not opened |
| `error` | failed | nothing readable; `reason` says why |

Every outcome carries `status`, `final_url`, `redirects` and `ms`. Only `ok`
carries content: `title`, `text` (up to 100,000 characters, with `text_cut`
saying whether there is more), `bytes`, `truncated`, and `text_sha256` and
`html_sha256` for the full text and the HTML in the artifact store. A skipped
job read nothing, so never count it as a pass.

**What it refuses.**

- **It does not read robots.txt.** Whether the page may be read is decided by
  the caller, before the job is queued.
- **A human check is an answer, not an obstacle.** The job stops there and
  returns no content. There is no stealth plugin and no borrowed browser name.
- **It does nothing on the page.** No clicks, typing, sign-in, downloads or
  permissions; a page that submits a form by itself ends the job. Each job
  starts with an empty profile, thrown away afterwards.
- **Public addresses only**, for the page, its redirects and everything its
  scripts ask for. The browser runs behind a proxy inside the executor that
  resolves each name and connects only to the public address it checked.
- **At most five redirects**, which may lead to another host. A site here is one
  host, with or without `www.`, because that is what a robots.txt covers.

Needs an executor started with `FLEET_WEB=1`, like the other browser workloads.
On a host that drives an installed Chrome (`FLEET_CHROMIUM_CHANNEL=chrome`), a
site with no https ends as `error` with `ERR_BLOCKED_BY_CLIENT`: recent Chrome
refuses such a page by itself, and the job leaves that protection on.

## `drain`

Battery curve under a replayed GPX track.

**Metrics:** `drain_pct_per_h`, plus the per-sample curve.

Long-running, so the lease TTL defaults to 14400 s. Pairs with the smart-plug
[energy](../deploy/index.md#energy) support to unplug a pool before a run.

## `soak`

Whether a runner is still alive hours later — the per-check process-alive
timeline per device.

## `archive`

Pulls data the vendor will eventually delete, into the artifact store, where it
is kept forever.

- `source: "gsc"` — one finalized day of Search Console data. Google keeps 16
  months.
- `source: "asc"` — App Store Connect reviews, via an ES256 API key.
- `source: "play"` — Play Console reviews.

**Play returns roughly the last seven days of reviews and nothing older, so the
review pulls must run daily.** A lazy cadence loses data permanently.

Credentials are Keychain items on the executor host. The job spec names the
account only, never the secret: a spec is stored and shown to anyone who can
read jobs, and the collector has no authentication by default (see
[Authentication](../deploy/auth.md)), so a spec is not a place a credential
could safely live. Enqueue refuses a spec carrying a `password`, `token` or
similar key as `secret_in_spec`. Until the Keychain item exists the
job fails with instructions rather than silently producing nothing.

## `digest`

The weekly payoff, and the fleet eating its own cooking.

The executor gathers the week's archived reviews, dedupes by review id against
the previous digest's watermark, and **farms the LLM work to the shelf as
ordinary `batch` jobs**: one pass classifying every review against a fixed topic
taxonomy, deterministic clustering in code between the passes, one pass
summarising each cluster. Then it assembles a markdown digest with real quotes
**chosen in code, never generated**.

Devices are matched with `ram_mb >= 4000` and `require_charging`, and the job's
`model` names the GGUF the shelf runs.
