// build-check: is this tester build fit to hand to a person?
//
// The questions a person answers in the first two minutes with a new build on
// their own phone, asked by a phone on the shelf before anybody has to:
//
//   1. does it install OVER the build before it
//   2. does it open, and still hold what was there
//   3. does each main tab open
//   4. does all of that hold at the largest text size
//
// No model and no flow file. A flow has to be written per app and breaks when a
// label changes, and a model's opinion of a screen is what `explore` is for.
// Everything here is decided from the crash log, the app in front, the picture
// and the tree, so the same build gets the same answer twice.
//
// ## Three ways in
//
// A build in the artifact store is installed over adb, or with simctl on a
// simulator. A build in TestFlight is taken from TestFlight on the phone (see
// apple.ts, which has everything about iPhones). A build on a Google Play
// testing track is taken from Play, on the phone, the way a tester takes it:
// open the app's page, press Update, wait for the version to change. That is
// not only truer. Play's automatic protection makes an app refuse to open
// unless Play installed it, so for a protected app it is the only way in, and
// this workload does not look for another one.
//
// ## The app stays on the phone
//
// Nothing is uninstalled or cleared at the end. The copy left behind IS the
// previous build for the next check, with whatever account and records it holds,
// which is what makes step 2 a test of real data rather than of an empty app.
//
// ## What "still hold what was there" can mean here
//
// A store build is not debuggable, so its files cannot be read. What can be
// seen is the screen: an app that showed its tabs before the update and shows
// none after it has gone back to its welcome or sign-in screen, which is how a
// lost session or a failed migration looks from outside. An app that had no
// tabs before proves nothing, and the row says that instead of claiming it.
//
// ## Skipped is not passed
//
// A locked phone, an app too new for its Android, a phone with no room: none of
// those is an answer about the build. They are posted as `skipped: ...`, the
// convention every reader of these rows already treats as "did not run".
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { exec, NoTargetsError } from "../../fleet-client.js";
import type { A11yNode } from "../../a11y-tree.js";
import { ADB, ensureAwake, labLaunchArgs } from "../device.js";
import { AndroidActuator } from "../explore/actuators/android.js";
import { DriverGoneError, HostNotReadyError } from "../explore/actuators/apple.js";
import { conditionFor } from "../explore/conditions.js";
import { isBlank, toJpeg } from "../explore/image.js";
import type { Actuator, Observation } from "../explore/types.js";
import type { Job, Target, WorkloadCtx } from "../types.js";
import { applePhone } from "./apple.js";
import { Skip, installAnswer, type InstallAnswer, type Phone, type StoreWait, type Tab, type Version } from "./phone.js";

export { installAnswer };

export type Stage = "install-previous" | "before" | "install" | "open" | "tabs" | "large-text" | "done";
export type Problem = { stage: Stage; screen: string; kind: "crash" | "blank" | "left_app" | "tab_missing" | "data_lost" | "install"; detail: string };

/** Main tabs a bar can hold; more than this in a row is a keyboard or a grid. */
const MAX_TABS = 6;
/** How long an app may show its opening picture when nobody knows whether it has tabs. */
const SPLASH_MS = 8000;
const PLAY = "com.android.vending";
const PROTECTED = "this app only opens when Google Play installed it; check it with install_from \"play\"";

const center = (b: NonNullable<A11yNode["bounds"]>) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

/** A control's own words, or those of the nodes nested in it (Compose puts them there). */
export function labelOf(nodes: A11yNode[], i: number): string {
  const own = (nodes[i].label || nodes[i].text).trim();
  if (own) return own;
  const parts: string[] = [];
  for (let j = i + 1; j < nodes.length && nodes[j].depth > nodes[i].depth; j++) {
    const t = (nodes[j].text || nodes[j].label).trim();
    if (t && !parts.includes(t)) parts.push(t);
  }
  return parts.join(" ").slice(0, 60);
}

/**
 * The bar of main tabs, left to right, or [] when this screen has none.
 *
 * A tab bar is three to six tappable things in one row along the bottom, each
 * well short of the screen's width. Two is a pair of buttons (Skip / Next is on
 * every onboarding), and only the app's own nodes count: the phone's own back,
 * home and recents are a row of three along the bottom of every screen.
 */
export function bottomTabs(nodes: A11yNode[] | null, size: { width: number; height: number }, appId: string): Tab[] {
  if (!nodes) return [];
  const found: (Tab & { w: number; h: number })[] = [];
  nodes.forEach((n, i) => {
    if (!n.tappable || !n.bounds || (n.pkg && n.pkg !== appId)) return;
    const c = center(n.bounds);
    if (c.y < size.height * 0.8 || n.bounds.w > size.width * 0.45 || n.bounds.w < 24) return;
    // A tappable inside a tappable (an icon button in its tab) is the same tab.
    if (found.some((f) => Math.abs(f.x - c.x) < Math.min(f.w, n.bounds!.w) / 2)) return;
    found.push({ label: labelOf(nodes, i), x: c.x, y: c.y, w: n.bounds.w, h: n.bounds.h });
  });
  if (found.length === 0) return [];
  // The lowest row: a card's buttons can sit just above the bar.
  const low = Math.max(...found.map((f) => f.y));
  const row = found.filter((f) => low - f.y < size.height * 0.035).sort((a, b) => a.x - b.x);
  // The tab that is open is often the one that cannot be tapped (Compose turns
  // a selected tab's click off), so it is found by its size and its row.
  const like = row[0];
  nodes.forEach((n, i) => {
    if (n.tappable || !n.bounds || (n.pkg && n.pkg !== appId)) return;
    const c = center(n.bounds);
    const same = Math.abs(c.y - like.y) < like.h * 0.1 && Math.abs(n.bounds.h - like.h) < like.h * 0.1
      && Math.abs(n.bounds.w - like.w) < like.w * 0.35;
    const free = row.every((f) => Math.abs(f.x - c.x) > (f.w + n.bounds!.w) / 2 * 0.8);
    const label = labelOf(nodes, i);
    if (same && free && label) row.push({ label, x: c.x, y: c.y, w: n.bounds.w, h: n.bounds.h });
  });
  row.sort((a, b) => a.x - b.x);
  if (row.length < 3 || row.length > MAX_TABS) return [];
  return row.map((t, i) => ({ label: t.label || `tab ${i + 1}`, x: t.x, y: t.y }));
}

/** The tabs a job named, found on this screen by their words. A missing one has no place to tap. */
export function namedTabs(nodes: A11yNode[] | null, names: string[]): { label: string; at: { x: number; y: number } | null }[] {
  return names.map((name) => {
    const want = name.trim().toLowerCase();
    let at: { x: number; y: number } | null = null;
    (nodes ?? []).forEach((n, i) => {
      if (!n.tappable || !n.bounds || labelOf(nodes!, i).toLowerCase() !== want) return;
      const c = center(n.bounds);
      if (!at || c.y > at.y) at = c;    // the same word higher up is a heading or a link
    });
    return { label: name, at };
  });
}

export type StorePage =
  | { kind: "press"; button: "Update" | "Install"; x: number; y: number }
  | { kind: "current" }     // nothing to press: the page offers Open, or says it is working
  | { kind: "absent" }      // Play does not offer this app to this phone's account
  | { kind: "unread" };

/** Headings that start the part of a Play page that is about other apps. */
const OTHER_APPS = /^(sponsored|suggested for you|more apps to try|you might also like|similar apps|more by )/i;

/**
 * What the app's own page on Google Play offers.
 *
 * The page also sells other apps, each with its own Install button, and
 * pressing one of those would put a stranger's app on the phone. So a button
 * counts only when it is under this app's own title and above the first heading
 * about other apps. Not by height: Play draws the page full-screen or as a half
 * sheet, and the button moves by half a screen between the two.
 */
export function storePage(nodes: A11yNode[] | null, appName: string): StorePage {
  if (!nodes) return { kind: "unread" };
  const words = nodes.flatMap((n) => n.bounds ? [{ t: (n.text || n.label).trim(), ...center(n.bounds) }] : []).filter((w) => w.t);
  if (words.some((w) => /^item not found/i.test(w.t))) return { kind: "absent" };
  const title = words.find((w) => w.t.toLowerCase().startsWith(appName.toLowerCase()));
  if (!title) return { kind: "unread" };
  const end = Math.min(Infinity, ...words.filter((w) => w.y > title.y && OTHER_APPS.test(w.t)).map((w) => w.y));
  const own = words.filter((w) => w.y > title.y && w.y < end);
  const b = own.find((w) => w.t === "Update") ?? own.find((w) => w.t === "Install");
  if (b) return { kind: "press", button: b.t as "Update" | "Install", x: b.x, y: b.y };
  if (own.some((w) => /^(open|play|uninstall|cancel|pending)/i.test(w.t))) return { kind: "current" };
  return { kind: "unread" };
}

/** versionName and versionCode from `dumpsys package`, or null when it is not installed. */
export function parseVersion(dumpsys: string): { name: string; code: number } | null {
  const code = /versionCode=(\d+)/.exec(dumpsys)?.[1];
  if (!code) return null;
  return { code: Number(code), name: /versionName=(\S+)/.exec(dumpsys)?.[1] ?? "" };
}

/** The line a person reads: "failed at Journal: it crashed". Undefined when nothing was wrong. */
export function failureLine(problems: Problem[]): string | undefined {
  if (problems.length === 0) return undefined;
  const p = problems[0];
  const more = problems.length > 1 ? ` (and ${problems.length - 1} more)` : "";
  return `failed at ${p.screen}: ${p.detail}${more}`.slice(0, 400);
}

/** "it crashed (NullPointerException)". A simulator's log often says only that it did. */
export function crashLine(signature: string | undefined): string {
  if (signature && /^(service has )?crashed\.?$/i.test(signature)) return "it crashed";
  return `it crashed (${(signature ?? "no message").slice(0, 160)})`;
}

const NO_PICTURES = "no pictures: this app does not allow screenshots, so its screens were read from the phone's description of them";

/**
 * Did this screen draw nothing? Null when nothing here can say.
 *
 * The picture answers when there is one. An app that refuses screenshots is
 * judged by its tree instead: no words of its own anywhere is an empty screen.
 * Neither (a refused picture and a tree dump that timed out on an animation) is
 * not evidence against the build.
 */
export function emptyScreen(o: Pick<Observation, "png" | "nodes">, appId: string): boolean | null {
  if (o.png.length > 0) return isBlank(o.png).blank;
  if (!o.nodes) return null;
  return !o.nodes.some((n) => (!n.pkg || n.pkg === appId) && (n.text || n.label).trim() !== "");
}

/**
 * Are the words on these two screens the same size?
 *
 * Asked of the first screen at the usual and at the largest text. An app that
 * draws them alike does not follow the phone's text size, or was never told
 * about it, and a pass "at the largest text" would claim what nobody saw.
 */
export function sameWords(a: A11yNode[] | null, b: A11yNode[] | null, appId: string): boolean {
  const boxes = (nodes: A11yNode[]) => nodes
    .filter((n) => n.bounds && n.bounds.h > 0 && (!n.pkg || n.pkg === appId) && (n.text || n.label).trim())
    .map((n) => `${n.bounds!.w}x${n.bounds!.h}`).join();
  return a !== null && b !== null && boxes(a) !== "" && boxes(a) === boxes(b);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Shots = Record<string, string>;

/** The build a store has to deliver, from the job's params. */
export function wantedBuild(params: Record<string, unknown>, store: "play" | "testflight"): Version {
  const text = (k: string) => typeof params[k] === "string" ? (params[k] as string).trim() : "";
  if (store === "play") {
    if (typeof params.version_code !== "number") throw new Error("build-check from Play needs params.version_code: the build to wait for");
    if (!text("app_name")) throw new Error("build-check from Play needs params.app_name: how the app's title starts on Google Play");
    return { name: "", code: params.version_code };
  }
  if (!text("version") || !text("build")) throw new Error("build-check from TestFlight needs params.version and params.build: the build to wait for");
  if (!text("app_name")) throw new Error("build-check from TestFlight needs params.app_name: the app's name as TestFlight shows it");
  return { name: text("version"), code: text("build") };
}

export async function run(job: Job, ctx: WorkloadCtx): Promise<void> {
  const app = job.app;
  const params = job.params ?? {};
  const platform = app?.platform ?? (params.install_from === "testflight" ? "ios" : "android");
  if (platform !== "android" && platform !== "ios") throw new Error(`build-check drives Android and iPhone, not ${platform}`);
  const appId = typeof params.app_id === "string" ? params.app_id : "";
  if (!appId) throw new Error("build-check needs params.app_id");
  const store = platform === "ios" ? "testflight" : "play";
  if (params.install_from === (store === "play" ? "testflight" : "play")) throw new Error(`build-check cannot take an ${platform} build from ${params.install_from}`);
  const fromStore = params.install_from === store || (params.install_from === undefined && !app?.sha256);
  const wanted = fromStore ? wantedBuild(params, store) : null;
  if (!fromStore && !app?.sha256) throw new Error("build-check needs an app ref: the build to check");
  const label = `${app?.name ?? appId} ${app?.build ?? (store === "play" ? wanted!.code : `${wanted!.name}-${wanted!.code}`)}`;
  const previous = !fromStore && typeof params.previous_sha256 === "string" ? params.previous_sha256 : null;

  const targets = await ctx.selectTargets(job, (await ctx.listTargets()).filter((t) => t.platform === platform));
  if (targets.length === 0) throw new NoTargetsError(`no ${platform} targets matched this job`);
  const granted = job.targets?.exclusive ? await ctx.locks.acquire(job.job_id, targets.map((t) => t.id)) : null;

  const dir = mkdtempSync(path.join(os.tmpdir(), "fleet-build-check-"));
  let allOk = true;
  try {
    const ext = platform === "ios" ? "zip" : "apk";
    const file = fromStore ? null : path.join(dir, `new.${ext}`);
    if (file) await ctx.fetchArtifact(app!.sha256, file);
    const before = previous ? path.join(dir, `previous.${ext}`) : null;
    if (before) await ctx.fetchArtifact(previous!, before);

    for (const target of targets) {
      if (granted && !granted.has(target.id)) {
        await ctx.postResult({ job_id: job.job_id, device_id: target.id, iter: 0, ok: true, error: "skipped: the phone is held by another job" });
        continue;
      }
      const phone = platform === "ios"
        ? applePhone(target, { appId, appName: String(params.app_name ?? ""), wanted, log: (m) => ctx.log(`[${target.id}] ${m}`) })
        : androidPhone(target, { appId, appName: String(params.app_name ?? ""), wanted, log: (m) => ctx.log(m) });
      const row = await checkOne(job, ctx, target, phone, { appId, file, before, dir, label });
      if (!row.ok) allOk = false;
      await ctx.postResult({ job_id: job.job_id, device_id: target.id, iter: 0, ...row });
      ctx.log(`build-check ${label} on ${target.id}: ${row.error ?? "passed"}`);
    }
  } finally {
    if (granted) await ctx.locks.release(job.job_id);
    rmSync(dir, { recursive: true, force: true });
  }
  await ctx.postResult({ job_id: job.job_id, device_id: `host:${ctx.host}`, iter: 0, final: true, ok: allOk });
}

/** The Android half: adb, and Google Play on the phone's own screen. */
function androidPhone(target: Target, o: { appId: string; appName: string; wanted: Version | null; log(m: string): void }): Phone {
  const adb = (args: string[], timeout = 20_000) => exec(ADB, ["-s", target.id, ...args], { timeout, maxBuffer: 16 * 1024 * 1024 });
  const hands: Actuator = new AndroidActuator(target, { surface: "touch", pictureOptional: true, log: o.log });
  const version = async () => parseVersion((await adb(["shell", "dumpsys", "package", o.appId])).stdout);

  const open = async (launchArgs: string[]): Promise<void> => {
    await adb(["shell", "am", "force-stop", o.appId]).catch(() => {});
    await hands.launch(o.appId, [...labLaunchArgs(target.platform), ...launchArgs]);
  };

  /**
   * Take the build from Google Play. Returns when the phone holds it.
   *
   * The page is opened afresh each time round, because Play keeps the page it
   * has: a build minutes old shows no Update until it is asked again.
   */
  const fromStore = async ({ until, beat, keep }: StoreWait): Promise<void> => {
    const code = Number(o.wanted!.code);
    let page: StorePage = { kind: "unread" };
    let last: Observation | null = null;
    while (Date.now() < until) {
      await beat();
      await adb(["shell", "am", "force-stop", PLAY]).catch(() => {});
      await adb(["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", `market://details?id=${o.appId}`, PLAY]);
      for (let i = 0; i < 4; i++) {
        await sleep(4000);
        last = await hands.observe();
        page = last.foreground === PLAY ? storePage(last.nodes, o.appName) : { kind: "unread" };
        if (page.kind !== "unread") break;
      }
      if (page.kind === "absent") break;
      if (page.kind === "press") await hands.act({ kind: "tap", x: page.x, y: page.y });
      // Pressed, or already downloading by itself: give it a few minutes.
      const round = Math.min(until, Date.now() + (page.kind === "press" ? 300_000 : 45_000));
      while (Date.now() < round) {
        const v = await version();
        if (v && v.code >= code) return;
        await beat();
        await sleep(5000);
      }
    }
    if (last) await keep("google play", last);
    throw new Skip(page.kind === "absent"
      ? "Google Play does not offer this app to the phone's account: add it to the app's internal testers"
      : page.kind === "press" ? `Google Play did not finish installing build ${code}`
      : `Google Play has not offered build ${code} to the phone yet`);
  };

  return {
    hands, version, open, fromStore,
    ready: async () => (await ensureAwake(target))?.replace(/^skipped: /, "") ?? null,
    newer: (a, b) => Number(a.code) > Number(b.code),
    /** -g grants what the manifest asks for, so a permission dialog is not mistaken for the app being left. */
    async install(apk) {
      try {
        const { stdout } = await adb(["install", "-r", "-g", apk], 300_000);
        return installAnswer(/\bSuccess\b/.test(stdout) ? null : stdout);
      } catch (e) {
        const x = e as Error & { stdout?: string; stderr?: string };
        return installAnswer(`${x.stdout ?? ""}\n${x.stderr ?? ""}\n${x.message}`);
      }
    },
    uninstall: async () => { await adb(["uninstall", o.appId], 60_000); },
    tabs: (nodes, size) => bottomTabs(nodes, size, o.appId),
    putAway: () => hands.act({ kind: "key", key: "back" }),
    answerPhone: async () => null,
    gone: async (inFront) => `the app was no longer in front (${inFront} was)`,
    largest: async (fn) => (await conditionFor("large-text", target)).around(() => fn([])),
    async leave() {
      await adb(["shell", "am", "force-stop", o.appId]).catch(() => {});
      await adb(["shell", "input", "keyevent", "3"]).catch(() => {});
    },
  };
}

/**
 * Whether Play's page over the app is Play's doing. Seconds after an update it
 * can come back over an app that had already opened (2026-12-27: the first
 * screen was fine, the first tab was Play). Once a check, and only for a build
 * Play itself installed: an app that sends people to Play does it every time.
 */
export function playCameOver(foreground: string | null, fromStore: boolean, seenBefore: boolean): boolean {
  return fromStore && !seenBefore && foreground === PLAY;
}

type Files = { appId: string; /** null: from the store */ file: string | null; before: string | null; dir: string; label: string };

async function checkOne(job: Job, ctx: WorkloadCtx, target: Target, phone: Phone, f: Files) {
  const params = job.params ?? {};
  const settleMs = (typeof params.settle_s === "number" ? params.settle_s : 20) * 1000;
  const named = Array.isArray(params.tabs) ? params.tabs.map(String) : null;
  const problems: Problem[] = [];
  const notes: string[] = [];
  const shots: Shots = {};
  const seen: string[] = [];
  let stage: Stage = "install-previous";
  let from: Version | null = null;
  let to: Version | null = null;
  let updated = false;
  let tabsNow = 0;
  /** The first screen at the usual text size, to hold the largest against. */
  let usual: Observation | null = null;
  /** Play came over the app once already: the second time it is the app's doing. */
  let playSeen = false;

  const { hands } = phone;
  const store = target.platform === "android" ? "Google Play" : "TestFlight";
  /** Renews the lease; a check of a slow app outlives a short one. */
  const beat = () => ctx.postBeacon(job.job_id, target.id, {}).catch(() => {});

  const keep = async (name: string, o: Observation) => {
    if (o.png.length === 0) {
      if (!notes.includes(NO_PICTURES)) notes.push(NO_PICTURES);
      return;
    }
    const jpg = await toJpeg(o.png, 70).catch(() => null);
    const out = path.join(f.dir, `${name}.${jpg ? "jpg" : "png"}`);
    writeFileSync(out, jpg ?? o.png);
    const slug = name.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
    shots[name] = await ctx.uploadArtifact(out, `build-check-${f.label.replace(/[^\w.]+/g, "-")}-${slug}${path.extname(out)}`);
  };

  /** Wait for a screen of the app's own that has something on it. */
  const settled = async (): Promise<Observation> => {
    const until = Date.now() + settleMs;
    for (;;) {
      const o = await hands.observe();
      const drawn = o.foreground === f.appId && emptyScreen(o, f.appId) !== true;
      if (drawn || Date.now() > until) return o;
      await sleep(1000);
    }
  };

  /** The same, with any question the phone asked over it answered first. */
  const look = async (): Promise<Observation> => {
    let o = await settled();
    for (let i = 0; i < 4 && o.foreground === f.appId; i++) {
      const said = await phone.answerPhone();
      if (said === null) break;
      if (!notes.includes(said)) notes.push(said);
      await sleep(1500);
      o = await settled();
    }
    return o;
  };

  /** Everything that can be wrong with the screen in front, as at most one problem. */
  const judge = async (screen: string, o: Observation): Promise<Problem | null> => {
    const c = await hands.crashes(f.appId);
    if (c.count > 0) {
      if (c.excerpt) {
        const log = path.join(f.dir, "crash.txt");
        writeFileSync(log, c.excerpt);
        shots.crash_log = await ctx.uploadArtifact(log, `build-check-${f.label.replace(/[^\w.]+/g, "-")}-crash.txt`);
      }
      return { stage, screen, kind: "crash", detail: crashLine(c.signatures[0]) };
    }
    if (o.foreground !== null && o.foreground !== f.appId) {
      return { stage, screen, kind: "left_app", detail: await phone.gone(o.foreground) };
    }
    if (emptyScreen(o, f.appId)) return { stage, screen, kind: "blank", detail: `the screen was still blank after ${settleMs / 1000} seconds` };
    return null;
  };

  const open = async (launchArgs: string[], tries = 3): Promise<Observation> => {
    await phone.open(launchArgs);
    const o = await look();
    // Play takes a few seconds after an install to know that it did it, and
    // until then its protection answers for the app. Seen on the first open
    // after an update, gone on the next.
    if (f.file === null && o.foreground === PLAY && tries > 1) {
      await sleep(10_000);
      return open(launchArgs, tries - 1);
    }
    return o;
  };

  const tabsOn = (o: Observation): { label: string; at: { x: number; y: number } | null }[] => named
    ? namedTabs(o.nodes, named)
    : phone.tabs(o.nodes, o).map((t) => ({ label: t.label, at: { x: t.x, y: t.y } }));
  const countOn = (o: Observation) => tabsOn(o).filter((t) => t.at).length;

  /**
   * Give the tabs time to come. An app's opening picture is a drawn screen with
   * no tabs on it, and reading that as "signed out" would be wrong twice: it
   * skips the tabs, and after an update it says the data was lost.
   */
  const pastSplash = async (first: Observation, ms: number): Promise<Observation> => {
    let o = first;
    for (const until = Date.now() + ms; o.foreground === f.appId && countOn(o) === 0 && Date.now() < until;) {
      await sleep(1000);
      o = await look();
    }
    return o;
  };

  /** Open the build before this one and count its tabs: what the update has to keep. */
  const lookBefore = async (): Promise<number> => {
    stage = "before";
    const o = await pastSplash(await open([]), SPLASH_MS);
    await keep("before", o);
    return countOn(o);
  };

  /** Open the app, then each tab. Returns the tabs it found, so "before" can be compared with "after". */
  const visit = async (suffix: string, expected: number | null, launchArgs: string[] = []): Promise<number> => {
    let first = await pastSplash(await open(launchArgs), expected ? settleMs : SPLASH_MS);
    await beat();
    await keep(`opening${suffix}`, first);
    const bad = await judge("opening", first);
    if (bad) { problems.push(bad); return 0; }
    if (!suffix) usual = first;
    else if (sameWords(usual?.nodes ?? null, first.nodes, f.appId)) {
      notes.push("the largest text changed nothing on the first screen, so this app may not follow the phone's text size");
    }
    // A "what's new" sheet over the tabs after an update is not a lost session:
    // put it away the way a person would, and look once more.
    if (expected && countOn(first) === 0) {
      await phone.putAway();
      await sleep(1500);
      const again = await look();
      first = again.foreground === f.appId ? again : await open(launchArgs);
      await keep(`after back${suffix}`, first);
    }
    if (expected && countOn(first) === 0) return 0;
    const tabs = tabsOn(first);
    if (stage !== "large-text") stage = "tabs";
    for (const t of tabs) {
      if (!t.at) {
        problems.push({ stage, screen: t.label, kind: "tab_missing", detail: "this tab is not on the screen" });
        continue;
      }
      const press = async (at: { x: number; y: number }): Promise<Observation> => {
        await hands.act({ kind: "tap", ...at });
        await sleep(1500);
        return look();
      };
      let o = await press(t.at);
      if (playCameOver(o.foreground, f.file === null, playSeen)) {
        playSeen = true;
        await keep("google play", o);
        await sleep(10_000);
        const at = tabsOn(await pastSplash(await open(launchArgs), SPLASH_MS)).find((x) => x.label === t.label)?.at;
        if (at) o = await press(at);
        notes.push(`${store}'s own page came over the app at ${t.label}, so the app was opened again and ${t.label} pressed once more`);
      }
      await beat();
      await keep(`${t.label}${suffix}`, o);
      if (!suffix) seen.push(t.label);
      const wrong = await judge(t.label, o);
      if (wrong) {
        problems.push(wrong);
        // The rest of the tabs still get their turn: one broken tab is a
        // different message from an app that is broken everywhere.
        await open(launchArgs);
        await hands.crashes(f.appId);
      }
    }
    return tabs.filter((t) => t.at).length;
  };

  const need = (a: InstallAnswer, which: string): void => {
    if (a.kind === "skip") throw new Skip(a.why);
    if (a.kind === "signer") throw new Skip(`${a.why}; remove it, or set replace_other_signer`);
    if (a.kind === "fail") problems.push({ stage, screen: which, kind: "install", detail: a.why });
  };

  let skipped: string | null = null;
  /** The phone can be asked for things. Asking one that never answered would start its driver again. */
  let driving = false;
  try {
    const notReady = await phone.ready();
    if (notReady) throw new Skip(notReady);
    driving = true;

    from = await phone.version();
    let tabsBefore: number | null = null;
    if (!from && f.before) {
      need(await phone.install(f.before), "the build before");
      from = await phone.version();
    }
    if (from) {
      tabsBefore = await lookBefore();
    }

    stage = "install";
    await hands.crashes(f.appId);     // the baseline: whatever the old build did is not this build's
    let answer: InstallAnswer = { kind: "ok" };
    if (f.file === null) {
      // play_wait_s is the older name, from when Play was the only store here.
      const wait = [params.store_wait_s, params.play_wait_s].find((v) => typeof v === "number") as number | undefined;
      await phone.fromStore({ until: Date.now() + (wait ?? 900) * 1000, beat, keep });
    } else {
      answer = await phone.install(f.file);
    }
    if (f.file !== null && answer.kind === "signer" && params.replace_other_signer === true) {
      notes.push("the phone's copy was signed with another key, so it was removed first");
      await phone.uninstall();
      from = null;
      tabsBefore = null;
      if (f.before) {
        need(await phone.install(f.before), "the build before");
        from = await phone.version();
        tabsBefore = await lookBefore();
        stage = "install";
        await hands.crashes(f.appId);
      }
      answer = await phone.install(f.file);
    }
    need(answer, "installing");
    to = await phone.version();
    if (!to && problems.length === 0) throw new Skip(`the build is on the phone, but it is not ${f.appId}`);
    updated = from !== null && to !== null && phone.newer(to, from);
    if (!from) notes.push("installed clean: there was no earlier build to update from");
    else if (!updated) {
      notes.push(f.file === null
        ? `${store} had already updated the phone to this build, so its data was not compared`
        : to && phone.newer(from, to) ? "the phone had a later build, so this one went over it and the update was not tested"
        : "the phone already had this build, so the update itself was not tested");
    }

    if (problems.length === 0) {
      stage = "open";
      const tabsAfter = await visit("", tabsBefore);
      tabsNow = tabsAfter;
      if (tabsBefore !== null && tabsBefore > 0 && tabsAfter === 0 && problems.length === 0) {
        problems.push({ stage: "open", screen: "opening", kind: "data_lost", detail: "the app went back to its start after the update" });
      } else if (tabsBefore === 0) {
        notes.push("the app was signed out before the update, so keeping its data was not tested");
      }
      if (tabsAfter === 0 && problems.length === 0) notes.push("no main tabs on the first screen, so only opening was checked");
    }

    // Play's "Get this app from Play" screen in front of a build adb installed
    // says how it was installed, not whether it works.
    if (f.file !== null && problems.some((p) => p.kind === "left_app" && p.detail.includes(PLAY))) {
      problems.length = 0;
      throw new Skip(PROTECTED);
    }

    if (params.large_text !== false && problems.length === 0) {
      stage = "large-text";
      await phone.largest((launchArgs) => visit(" (largest text)", tabsNow, launchArgs));
    }
    if (problems.length === 0) stage = "done";
  } catch (e) {
    const cannot = e instanceof DriverGoneError || e instanceof HostNotReadyError;
    if (!cannot && !(e instanceof Skip)) throw e;
    if (cannot) driving = false;
    const why = e instanceof DriverGoneError ? "the phone's driver stopped answering" : (e as Error).message;
    // A crash already seen is an answer, whatever stopped the check afterwards.
    if (problems.length === 0) skipped = why;
    else notes.push(`the check stopped early: ${why}`);
  } finally {
    if (driving) await phone.leave().catch(() => {});
    await hands.close().catch(() => {});
  }

  return {
    ok: problems.length === 0,
    error: skipped ? `skipped: ${skipped}`.slice(0, 400) : failureLine(problems),
    build_check: {
      stage, updated, tabs: seen, problems, notes, shots,
      ...(from ? { from_version: `${from.name} (${from.code})` } : {}),
      ...(to ? { to_version: `${to.name} (${to.code})` } : {}),
    },
    artifacts: [...new Set(Object.values(shots))],
  };
}
