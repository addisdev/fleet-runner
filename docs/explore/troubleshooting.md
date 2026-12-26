# Troubleshooting

Most of this was found the hard way, on the first real runs.

## The model sees nothing

**"returns blank screenshots while its UI tree has text"** at step one. The
device cannot capture its screen. Android ATD images (`aosp_atd`, like the
fleet's `fleet-atd-1`) do exactly this: `screencap` returns a blank frame even
with software rendering. Use a `google_apis` image; see the
[quickstart](quickstart.md#2-an-emulator-that-can-take-screenshots).

## Every step is slow, and slower as the mission goes on

Look at `explore_cached_tokens_mean` against `explore_prompt_tokens_mean`, or
run [step time](measuring.md#step-time-b2). If almost nothing is cached, the
server is processing the whole conversation on every step.

- Check that the server has prefix caching for this model at all. The vendor's
  docs say llama.cpp on Apple silicon lacks it for Holo4's architecture; try
  LM Studio's MLX build.
- Keep `-np 1` (or the server's equivalent): several parallel slots can each
  hold a different prefix and evict each other.
- Do not set `keep_shots` very low. Trimming is batched so the prefix stays
  stable between trims; with one kept screenshot it changes every step anyway.

## The model answers in prose, or every step is "the reply had no tool call"

The server is not doing tool calls. For llama.cpp, start it with `--jinja`.
Calls written into the text as `<tool_call>…</tool_call>` or as a JSON object
are accepted, so if those are absent too, the model is not following the tool
format at all. Small models do better with `tree_hints: true`.

## An unlabelled control that is labelled

Six causes, all fixed. The first four were found on the first bug-garden night:

- **Compose puts labels on children.** A list row's text and an icon button's
  `contentDescription` live on child nodes of the clickable one. The
  accessibility checker now counts anything inside a control as its label.
  This also fixed the `a11y-audit` workload, which had the same blind spot.
- **A tree read mid-animation** lacks text that is about to appear.
  Accessibility is now judged only once a screen has settled (the same screen
  on two consecutive looks), and the replay waits two seconds before reading.
- **A row cut off by the screen's edge** has no text in the tree yet. Controls
  not wholly on screen are skipped.
- **A deterministic check reproduces deterministically.** Replay does not catch
  a check that is simply wrong. Your verdicts do: a class under 30% is
  switched off.
- **The screen was not the app's.** Android's Health Connect permission screen
  has unlabelled switches, and they were filed as the app's. Only nodes from the
  app's own package are judged now. Where a tree names no package (Apple), the
  whole tree is skipped unless the app is in front.
- **XCUITest lists the picture inside a card**, also when the app hides it from
  VoiceOver, and every Image counts as tappable by its type. A picture with no
  label is skipped when a labelled control holds it.

## A screen is called "24%", or the keyboard is a bug

Found on the GreenFolio nights to 2026-12-20, and fixed:

- **iOS puts the scroll bar in the app's tree**, and its value is how far the
  page is scrolled. Screens were named "0%", "24%", "94%". Scroll bars, the
  status bar and bare readings no longer name a screen. A name already in the
  map is replaced the next time the screen is seen; its id, which findings are
  keyed by, does not change.
- **iOS puts the keyboard there too**, which made one form two screens and
  filed each of its bugs twice. The keyboard is left out of a screen's identity
  and of the accessibility check.
- **The judge called an open keyboard a broken layout**, also on screens with
  no keyboard. It is now told whether one is open, and a layout report about the
  keyboard is dropped.

## The explorer keeps refusing a permission the app asks for

Anything in front of the app that is not in `TRANSIENT_FOREGROUND` (`leash.ts`)
counts as having left it, and the harness presses Back. On a permission screen
Back is a refusal. Health Connect's was missing from the list. If an app asks
through another system package, add it there.

## The wrong app is reported in front

`dumpsys window` prints a snapshot from the last ANR before the current state,
and reading the first match reported an app that was long gone. The parser now
skips that snapshot. If an Android build misreports again, compare
`adb shell dumpsys window | grep -E 'mFocusedApp|mCurrentFocus'` with the screen.

## On a TV, the explorer keeps losing what it opened

Some TV apps hide their overlay a few seconds after the last key (Dozehound's
channel bar hides after six). A look that takes longer than that loses it. The
Android actuator takes the screenshot and the tree at the same time for this
reason. On a heavily loaded host, a look can still take several seconds, and
model time adds to it; a card's goal should not depend on an overlay staying
up between steps.

## A mission is skipped: "its setup flow needs …"

The card's Maestro setup flow reads a variable, usually a password, that the
job did not supply. Add `params.credentials`, and put the password in the
executor host's Keychain under service `fleet-ui-test`. A flow that carries its
own test account needs nothing.

## Load Warden says the emulator is "in use by another session"

For a freshly created AVD, `warden emu acquire` has refused with this when no
session held it. Ask for room with `warden wait --for emulator-boot`, then boot
it directly with `emulator -avd …`; Load Warden still tracks it.

## Typing fails on Android with "only printable ASCII"

`adb shell input text` sends key events from the device's key map and cannot
type "Café". The actuator refuses rather than typing "Caf", which the explorer
would then report as the app's bug. Write cards whose typed values are ASCII,
or test non-ASCII input through a language condition and the app's own
keyboard.

## A night is "skipped: no … build for tonight"

The night ran with `--fresh-build` and the brain's newest build of the app was
published before noon of the night's date. The reason says which: `did not
run, or could not fetch develop` (the app's checkout under `~/explore/builds`
was not fetched tonight), `fetched develop but uploaded no build` (look at
`fleet-explore-builds` in `~/night/log/<date>/`: usually a compile error), or
`did not run or did not upload it` when there is no checkout to look at. Most
often the night queue skipped `fleet-explore-builds` because a CI job held the
machine; its line in `~/night/night.log` says so. Nothing is wrong with the
explore job itself, which is why it exits 0.

## A night is "skipped: the model would not load, no room on this host"

The shelf refused to load the model for memory, and kept refusing for
`--warm-wait` minutes (default 10). The night queue admits a job on free
memory as `vm_stat` counts it (`needs_gb` in the manifest); the shelf decides
on `memory_pressure`'s free percentage (65% for an on-demand model by
default; explore's warm-up asks for 45% with `WARM_MIN_FREE_PCT`). They can
disagree by a point, which is how 10-14's Apple night died, and on 10-15 the
resident models alone held ultra at 56% free, under the old 65%. Check what else
was loaded with `~/.lmstudio/bin/lms ps`. Any other warm-up failure is a
failure, not a skip, and its last line is the job's error.

## A night says "short night: ran 3 of 7 cards"

The night had less time left than the spec asked for, so `minutes` was cut to
fit and the highest-priority cards ran in that time. It is `ok: true`. The
explore-night log in `~/night/log/<date>/` has a line saying what ended the
night (`the 07:30 stop` or `the job's 150-minute max_minutes`) and how the
minutes were shared. A night that would get under 15 minutes is skipped
instead (`--min-minutes`).

## A tvOS job skips with "no device matches this job"

Before the fix in this release, the executor described a tvOS simulator as
`os: ios`, so a spec matching `os ~ 'tvos'` found nothing and the job was a
skip that read as `done`. If it happens on an executor that has the fix, check
the simulator's runtime with `xcrun simctl list devices` and that its name
starts with `fleet-`.

## FleetDriver never answers `/health`

- The first start of a runner on a simulator can take a minute; the actuator
  waits five.
- An iOS 27.0 simulator runtime aborted XCUITest runners. 27.2 with Xcode 27.2 does not.
- If two processes build the driver at once into the same derived-data folder,
  one of them fails. Builds are deduplicated within one executor process, not
  across processes.
- On a physical device the runner must be
  [signed](../deploy/ios-executor.md#a-driver-for-a-real-iphone). A locked phone, a driver
  whose signature has run out and one signed for other phones each end the job at once, in
  those words.

## The Roku actuator says tvloop is missing

It loads tvloop from a built checkout. Build one:

```bash
git clone https://github.com/addisdev/tvloop ~/tvloop
cd ~/tvloop && npx pnpm@10 install && npx pnpm@10 build
```

Set `FLEET_TVLOOP_DIR` if it is elsewhere. A real Roku also needs the developer
password in the Keychain (`fleet-roku-dev` / `rokudev`).

## A finding I marked "not a bug" came back

It cannot come back as a new finding: repeats merge on the fingerprint and the
verdict is never touched. If a near-identical one appears as new, its
fingerprint differs: a different screen, check, condition or control
([what counts as the same](findings.md#one-finding-per-defect)). Mark it **Duplicate** of the first; once ten verdicts in its
class are mostly misses, the class switches itself off.
