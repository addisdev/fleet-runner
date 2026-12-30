// The iPhone half of build-check: a real phone fed by TestFlight, or a simulator fed by a build.
//
// Everything on the screen goes through FleetDriver (../explore/actuators/apple.ts).
// What is decided here is what the screen says, and those decisions are plain
// functions over a tree, tested without a phone in build-check.test.ts.
//
// ## TestFlight
//
// A build signed for the App Store cannot be installed from a Mac, so a real
// iPhone gets it the way a tester does. TestFlight has no way to be asked for
// one app, so its list is read, and the rules for touching it are narrow:
//
//   - a button is pressed only inside this app's own row, or on a page that is
//     about this app and nothing else;
//   - only Update and Install are ever pressed. An invitation, terms, a sign-in
//     and a password are a person's to answer, and end the job as skipped;
//   - a screen that cannot be read is skipped with its picture, never guessed at.
//
// UNPROVEN: nobody has signed in to TestFlight on a lab phone, so the reading
// below is written from how TestFlight looks, not from a tree it gave. It is
// built to fail closed: a wrong guess is a skip with a picture.
import path from "node:path";
import type { A11yNode } from "../../a11y-tree.js";
import { devicectlJson } from "../../drivers/devicectl.js";
import { exec } from "../../fleet-client.js";
import { labLaunchArgs } from "../device.js";
import { AppleActuator, DriverGoneError, HostNotReadyError, isSimulator, unpackApp } from "../explore/actuators/apple.js";
import { conditionFor } from "../explore/conditions.js";
import type { Observation } from "../explore/types.js";
import type { Target } from "../types.js";
import { Skip, type InstallAnswer, type Phone, type StoreWait, type Tab, type Version } from "./phone.js";

const TESTFLIGHT = "com.apple.TestFlight";
const HOME = "com.apple.springboard";

/**
 * The largest text for one launch of one app.
 *
 * Nothing on a Mac can set a real iPhone's text size. UIKit reads this default
 * before the phone's own setting, and a launch argument is a default for that
 * process only, so the phone is left as it was.
 */
export const LARGEST_TEXT_ARGS = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"];

const words = (n: A11yNode): string => (n.label || n.text || n.value).trim();
const mid = (b: NonNullable<A11yNode["bounds"]>) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
const shown = (n: A11yNode): n is A11yNode & { bounds: NonNullable<A11yNode["bounds"]> } => n.bounds !== null && n.bounds.w > 0 && n.bounds.h > 0;

/** The nodes nested in nodes[i]. */
function under(nodes: A11yNode[], i: number): A11yNode[] {
  let j = i + 1;
  while (j < nodes.length && nodes[j].depth > nodes[i].depth) j++;
  return nodes.slice(i + 1, j);
}

/** The buttons of the app's own tab bar, left to right, or [] when it draws its bar some other way. */
export function tabBarTabs(nodes: A11yNode[] | null): Tab[] {
  if (!nodes) return [];
  const at = nodes.findIndex((n) => n.cls === "TabBar" && shown(n));
  if (at < 0) return [];
  const tabs: Tab[] = [];
  for (const n of under(nodes, at)) {
    if (!/^(Button|Tab|RadioButton)$/.test(n.cls) || !shown(n)) continue;
    const c = mid(n.bounds);
    if (tabs.some((t) => Math.abs(t.x - c.x) < 8)) continue;    // a button nested in its own tab
    tabs.push({ label: words(n) || `tab ${tabs.length + 1}`, ...c });
  }
  return tabs.length < 2 ? [] : tabs.sort((a, b) => a.x - b.x);
}

/** 1.10 after 1.9, and 1.2 the same as 1.2.0: build numbers are compared part by part. */
export function compareBuilds(a: string, b: string): number {
  const x = a.split("."), y = b.split(".");
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (Number(x[i] ?? 0) || 0) - (Number(y[i] ?? 0) || 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

/** By version, then by build: Apple starts build numbers again when it likes to. */
export const compareVersions = (a: Version, b: Version): number =>
  compareBuilds(a.name, b.name) || compareBuilds(String(a.code), String(b.code));

const say = (v: Version) => `${v.name} (${v.code})`;

export type TestFlightScreen =
  | { kind: "press"; button: "Update" | "Install"; x: number; y: number; offered: Version | null }
  | { kind: "current"; offered: Version | null }    // the app is there and there is nothing to press
  | { kind: "absent" }                              // the list is there and the app is not on this part of it
  | { kind: "stop"; why: string }                   // a person has to do something first
  | { kind: "unread" };

const versionIn = (texts: string[]): Version | null => {
  for (const t of texts) {
    const m = /(\d+(?:\.\d+)*)\s*\((\d+(?:\.\d+)*)\)/.exec(t);
    if (m) return { name: m[1], code: m[2] };
  }
  return null;
};

/** Is this text the app's name? The whole of it, or the name and then punctuation: "Meadow" is not "Meadow Dev". */
export function isNamed(text: string, name: string): boolean {
  const t = text.trim().toLowerCase(), n = name.trim().toLowerCase();
  return n !== "" && t.startsWith(n) && /^(\s*[,:;|([\n–—-]|\s*$)/.test(t.slice(n.length));
}

/**
 * What TestFlight's screen offers for one app.
 *
 * `list` rows are cells: the app's name, "Version 1.2 (34)", and a button.
 * The button counts when its center is inside the row, and it must be the
 * row's own; the row above and below belong to other apps.
 */
export function testFlightScreen(nodes: A11yNode[] | null, name: string): TestFlightScreen {
  if (!nodes || nodes.length === 0) return { kind: "unread" };
  const seen = nodes.filter(shown);
  const all = seen.map(words).filter(Boolean);
  const has = (re: RegExp) => all.some((t) => re.test(t));
  const button = (re: RegExp) => seen.some((n) => n.cls === "Button" && re.test(words(n)));

  if (seen.some((n) => n.cls === "SecureTextField") || has(/^enter (the |your )?password/i)) {
    return { kind: "stop", why: "TestFlight is asking for a password; a person has to type it" };
  }
  if (button(/^(accept|agree|i agree)$/i) && has(/terms|conditions|privacy/i)) {
    return { kind: "stop", why: "TestFlight is asking a person to accept its terms" };
  }
  if (button(/^sign in\b/i) || has(/^sign in (to|with) /i)) return { kind: "stop", why: "TestFlight is signed out on this phone" };
  if (has(/^welcome to testflight/i)) return { kind: "stop", why: "TestFlight has not been set up on this phone: open it once and press Continue" };

  /** What a stretch of the screen that is only about this app offers. */
  const offer = (part: (A11yNode & { bounds: NonNullable<A11yNode["bounds"]> })[]): TestFlightScreen => {
    const texts = part.map(words);
    const offered = versionIn(texts);
    const press = part.filter((n) => n.cls === "Button" && /^(update|install)$/i.test(words(n)));
    if (press.length > 1) return { kind: "unread" };
    if (press.length === 1) {
      return { kind: "press", button: /^update$/i.test(words(press[0])) ? "Update" : "Install", ...mid(press[0].bounds), offered };
    }
    if (part.some((n) => n.cls === "Button" && /^(accept|start testing|view)$/i.test(words(n)))) {
      return { kind: "stop", why: `the invitation to test ${name} has not been accepted on this phone` };
    }
    if (texts.some((t) => /\b(expired|no builds? available|not available)\b/i.test(t))) {
      return { kind: "stop", why: `TestFlight has no build of ${name} it can install` };
    }
    return { kind: "current", offered };
  };

  const cells = nodes.flatMap((n, i) => n.cls === "Cell" && shown(n) ? [{ bounds: n.bounds, inner: [n, ...under(nodes, i)].filter(shown) }] : []);
  const rows = cells.filter((c) => c.inner.some((n) => isNamed(words(n), name)));
  if (rows.length > 1) return { kind: "unread" };
  if (rows.length === 1) {
    const { bounds: b, inner } = rows[0];
    const beside = seen.filter((n) => n.cls === "Button" && !inner.includes(n) && within(mid(n.bounds), b));
    return offer([...inner, ...beside]);
  }
  // Other apps' rows are what makes this a list, and a list without the app is an answer.
  const others = cells.some((c) => versionIn(c.inner.map(words)) !== null || c.inner.some((n) => n.cls === "Button" && /^(open|update|install)$/i.test(words(n))));
  if (others || has(/^(no apps|you (don.t|do not) have any apps|nothing to test)/i)) return { kind: "absent" };
  // The app's own page: its name as a heading, and nothing on it about any other app.
  if (seen.some((n) => isNamed(words(n), name))) return offer(seen);
  return { kind: "unread" };
}

const within = (p: { x: number; y: number }, b: NonNullable<A11yNode["bounds"]>) =>
  p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;

/** What `simctl install` said. Null is success, which it says by printing nothing. */
export function simInstallAnswer(out: string | null): InstallAnswer {
  if (out === null) return { kind: "ok" };
  if (/requires a newer version of|lower than the minimum OS/i.test(out)) {
    return { kind: "skip", why: "this phone's iOS is older than the app needs" };
  }
  if (/no space left|not enough (disk |storage )?space/i.test(out)) return { kind: "skip", why: "the phone has no room for the app" };
  // Only the installer's own errors are about the build. A simulator that is
  // shut down answers from another domain, and never looked at it.
  if (!/domain=(IX|MI)\w*ErrorDomain/.test(out)) {
    return { kind: "skip", why: `the phone did not take the install: ${out.trim().split("\n").pop()!.slice(-160)}` };
  }
  const lines = out.split("\n").map((l) => l.trim());
  const said = lines.find((l) => /missing|invalid|not valid|corrupt|architecture/i.test(l)) ?? lines.find((l) => /^App installation failed/.test(l));
  return { kind: "fail", why: `the phone refused the build: ${(said ?? lines[0]).slice(0, 200)}` };
}

export type Installed = Version & { title: string };

/** One app out of `devicectl device info apps --bundle-id`. */
export function installedFromDevicectl(json: unknown, appId: string): Installed | null {
  const apps = (json as { result?: { apps?: { bundleIdentifier?: string; name?: string; version?: string; bundleVersion?: string }[] } })?.result?.apps ?? [];
  const a = apps.find((x) => x.bundleIdentifier === appId);
  return a ? { name: a.version ?? "", code: a.bundleVersion ?? "", title: a.name ?? "" } : null;
}

const DECLINE = /^(don[’']t allow|ask app not to track)$/i;

/** The button that says no to a permission this app asked for, or null when the question is anything else. */
export function declineButton(alert: { title: string; buttons: { label: string; x: number; y: number }[] }, appTitle: string): { label: string; x: number; y: number } | null {
  if (!appTitle || !alert.title.includes(appTitle)) return null;
  return alert.buttons.find((b) => DECLINE.test(b.label)) ?? null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type ApplePhoneOptions = { appId: string; appName: string; wanted: Version | null; log(m: string): void };

export function applePhone(target: Target, o: ApplePhoneOptions): Phone {
  const sim = isSimulator(target);
  // A phone with its passcode off starts the driver in well under a minute; three leave room for a busy Mac.
  const hands = new AppleActuator(target, o.log, sim ? {} : { startTimeoutMs: 180_000 });
  let title = "";

  const installed = async (): Promise<Installed | null> => {
    if (!sim) {
      // Without --include-all-apps devicectl lists only what a developer put
      // there, and an app from TestFlight looks as if it were not installed.
      const ask = async () => installedFromDevicectl(JSON.parse(await devicectlJson(["device", "info", "apps", "--device", target.id, "--include-all-apps", "--bundle-id", o.appId])), o.appId);
      return ask().catch(() => sleep(5000).then(ask)).catch(() => { throw new Skip("the phone did not answer over its cable"); });
    }
    let dir: string;
    try {
      dir = (await exec("xcrun", ["simctl", "get_app_container", target.id, o.appId], { timeout: 30_000 })).stdout.trim();
    } catch {
      return null;
    }
    const { stdout } = await exec("plutil", ["-convert", "json", "-o", "-", path.join(dir, "Info.plist")], { timeout: 30_000 });
    const p = JSON.parse(stdout) as Record<string, unknown>;
    return { name: String(p.CFBundleShortVersionString ?? ""), code: String(p.CFBundleVersion ?? ""), title: String(p.CFBundleDisplayName ?? p.CFBundleName ?? "") };
  };

  const version = async (): Promise<Version | null> => {
    const v = await installed();
    if (v) title = v.title;
    return v && { name: v.name, code: v.code };
  };

  /** Is the build here? A later one than asked for is not it, and cannot be undone. */
  const arrived = async (want: Version): Promise<boolean> => {
    const v = await version();
    if (!v) return false;
    const c = compareVersions(v, want);
    if (c > 0) throw new Skip(`the phone already has a newer build, ${say(v)}`);
    return c === 0;
  };

  /** Stop for anything over TestFlight that is a person's to answer. */
  const nothingAsked = async (): Promise<void> => {
    const a = await hands.systemAlert();
    if (a) throw new Skip(`the phone is asking something over TestFlight: ${a.title.slice(0, 160) || "a question with no title"}`);
  };

  const fromStore = async ({ until, beat, keep }: StoreWait): Promise<void> => {
    const want = o.wanted!;
    if (await arrived(want)) return;
    let last: Observation | null = null;
    let screen: TestFlightScreen = { kind: "unread" };
    let missing = 0;
    const look = async () => {
      last = await hands.observe();
      return last.foreground === TESTFLIGHT ? testFlightScreen(last.nodes, o.appName) : { kind: "unread" as const };
    };
    try {
      while (Date.now() < until) {
        await beat();
        await hands.launch(TESTFLIGHT);
        for (let i = 0; i < 5; i++) {
          await sleep(3000);
          screen = await look();
          if (screen.kind !== "unread") break;
        }
        await nothingAsked();
        // Further down the list. The rows there are not in the tree until they are on the screen.
        for (let i = 0; i < 6 && screen.kind === "absent"; i++) {
          const before = JSON.stringify(last!.nodes);
          await hands.act({ kind: "scroll", direction: "down", factor: 0.5 });
          await sleep(1500);
          screen = await look();
          if (JSON.stringify(last!.nodes) === before) break;
        }
        if (screen.kind === "stop") throw new Skip(screen.why);
        // Twice, because a list still loading looks like a list without the app.
        if (screen.kind === "absent" && ++missing >= 2) {
          throw new Skip(`TestFlight on this phone does not list ${o.appName}: add its Apple Account to the app's testers`);
        }
        let pressed = false;
        if (screen.kind === "press") {
          const next = screen.offered && compareVersions(screen.offered, want);
          if (next !== null && next > 0) throw new Skip(`TestFlight already offers a newer build, ${say(screen.offered!)}`);
          // An earlier build than the one asked for is not installed on the way: it would become the "before".
          if (next === null || next === 0) {
            o.log(`TestFlight: pressing ${screen.button} for ${o.appName}`);
            await hands.act({ kind: "tap", x: screen.x, y: screen.y });
            pressed = true;
            await sleep(4000);
            const after = await look();
            if (after.kind === "stop") throw new Skip(after.why);
            await nothingAsked();
          }
        }
        const round = Math.min(until, Date.now() + (pressed ? 300_000 : 45_000));
        while (Date.now() < round) {
          if (await arrived(want)) return;
          await beat();
          await sleep(5000);
        }
      }
    } catch (e) {
      if (e instanceof Skip && last) await keep("testflight", last);
      throw e;
    }
    if (last) await keep("testflight", last);
    throw new Skip(screen.kind === "press" ? `TestFlight did not finish installing ${say(want)}`
      : screen.kind === "unread" ? "TestFlight's screen could not be read; its picture is with this row"
      : `TestFlight has not offered ${say(want)} to the phone yet`);
  };

  return {
    hands, version, fromStore,
    async ready() {
      if (await hands.locked()) return "the phone is locked";
      await hands.start();
      return null;
    },
    newer: (a, b) => compareVersions(a, b) > 0,
    async install(file) {
      if (!sim) return { kind: "skip", why: "a real iPhone takes its builds from TestFlight; use install_from \"testflight\"" };
      const app = file.endsWith(".zip") ? await unpackApp(file) : file;
      try {
        await exec("xcrun", ["simctl", "install", target.id, app], { timeout: 300_000 });
        return simInstallAnswer(null);
      } catch (e) {
        const x = e as Error & { stdout?: string; stderr?: string };
        return simInstallAnswer(`${x.stdout ?? ""}\n${x.stderr ?? ""}\n${x.message}`);
      }
    },
    async uninstall() {
      throw new Skip("removing the app from an iPhone is a person's job");
    },
    async open(launchArgs) {
      try {
        await hands.launch(o.appId, [...labLaunchArgs(target.platform), ...launchArgs]);
      } catch (e) {
        // XCUITest calls it an error when an app dies while launching. That is
        // an answer about the build, and the screen gives it; a driver that is
        // gone or a phone that is locked is not.
        if (e instanceof DriverGoneError || e instanceof HostNotReadyError) throw e;
        if (await hands.locked()) throw new Skip("the phone is locked");
        o.log(`launch: ${(e as Error).message.slice(0, 300)}`);
      }
    },
    tabs: (nodes) => tabBarTabs(nodes),
    async putAway() {
      const size = await hands.observe();
      await hands.act({ kind: "swipe", x1: size.width / 2, y1: size.height * 0.2, x2: size.width / 2, y2: size.height * 0.85, ms: 250 });
    },
    async answerPhone() {
      const a = await hands.systemAlert();
      if (!a) return null;
      const no = declineButton(a, title);
      if (!no) throw new Skip(`the phone is asking something of its own: ${a.title.slice(0, 160) || "a question with no title"}`);
      await hands.act({ kind: "tap", x: no.x, y: no.y });
      return `the phone asked "${a.title.slice(0, 120)}" and was told ${no.label}`;
    },
    async gone(inFront) {
      if (await hands.locked()) throw new Skip("the phone locked itself during the check");
      return inFront === HOME ? "the app closed" : `the app was no longer in front (${inFront} was)`;
    },
    async largest(fn) {
      if (!sim) return fn(LARGEST_TEXT_ARGS);
      return (await conditionFor("large-text", target)).around(() => fn([]));
    },
    async leave() {
      await hands.terminate(o.appId);
      await hands.act({ kind: "key", key: "home" });
    },
  };
}
