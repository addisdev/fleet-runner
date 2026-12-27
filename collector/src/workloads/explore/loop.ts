/**
 * One mission: look, decide, check, act, until the budget runs out.
 *
 * The order inside a step is the design, so it is worth stating:
 *
 *   1. observe       screenshot, tree, what is in front, where focus is
 *   2. place it      which screen this is in the map, and whether it is new
 *   3. check it      checks that need no model: blank screen, left the app,
 *                    accessibility (once per screen), and the visual judge
 *                    (once per screen, if one is configured)
 *   4. ask           the model gets the screenshot plus a line or two from
 *                    the harness (step count, novelty, notices)
 *   5. leash         every action is snapped onto the element under it and
 *                    refused if that element is a dangerous control
 *   6. act           then wait for the screen to settle
 *   7. crash check   the platform's crash and ANR logs since step 1
 *
 * The checks never stop a mission. A crash is a candidate and the app is
 * relaunched; leaving the app is noted and undone; a frozen screen is noted
 * and the model told. A run that stopped at its first problem could only
 * ever report one.
 *
 * Nothing found here is a finding yet. Candidates go to `confirm`, which
 * replays each one on a clean install and asks the same question again. That
 * is the step that keeps the morning list short and true.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { a11yFindings, withoutDecorativeImages, type A11yGeometry, type A11yNode } from "../../a11y-tree.js";
import { resolveFlow, runFlow } from "../flows.js";
import type { Target } from "../types.js";
import { a11yGroup, a11yKey, conditionKey, normalizeMessage, type Group } from "./identity.js";
import { dhash, hamming, isBlank } from "./image.js";
import { judgeClaim, judgeGoal, judgeVisual, type VisualIssue } from "./judge.js";
import { leash, leftApp, ownNodes, snap } from "./leash.js";
import { Conversation, NO_TOOL_CALL, convertCall, missionPrompt, systemPrompt, type ModelConfig } from "./model.js";
import { appsOwn, deadTapExcuse, ownLook, usesStubClips } from "./noise.js";
import { replayThrough, type Executed } from "./replay.js";
import { describeAction } from "./report.js";
import { appNodes, screenName, type ScreenEntry, type ScreenMap } from "./screenmap.js";
import type { Action, Actuator, CheckName, CrashReport, Mission, Observation, TrajectoryStep } from "./types.js";
import { BROUGHT_BACK, RESTARTED, screenLines, visibleTexts, walkText, type WalkStep } from "./walk.js";

/** The keys an identity is built from moved to identity.ts; these names are still part of the loop. */
export { a11yKey, fingerprint, normalizeMessage } from "./identity.js";

export type LoopDeps = {
  /** Between looks at a blank first screen. Only tests set it. */
  blankWaitMs?: number;
  actuator: Actuator;
  appId: string;
  /** The app's name as the model should call it. */
  appName: string;
  /** An installable build, reinstalled on every reset; null keeps what is installed. */
  appFile: string | null;
  model: ModelConfig;
  judge: ModelConfig | null;
  map: ScreenMap;
  /** Where this mission's screenshots and trajectory are written. */
  runDir: string;
  /** The night this belongs to (the job id), for the screen map. */
  night: string;
  log(msg: string): void;
  /** Called after every step; the workload beacons here so the lease never lapses. */
  onStep?(step: TrajectoryStep, obs: Observation): Promise<void>;
  /** Visual classes the owner's verdicts have switched off. */
  disabledVisual?: string[];
  /** Whole checks the owner's verdicts have switched off (never crash or anr). */
  disabledChecks?: string[];
  /** Language the app should be in tonight, for the untranslated check. */
  language?: string | null;
  /** The condition in force, by name ("large-text+dark"): part of what a visual or goal finding is. */
  condition?: string;
  /** Lines added to the mission prompt: today's changes, the condition in force. */
  hints?: string[];
  /** Maestro env for the setup flow (credentials resolved on the host). */
  setupEnv?: Record<string, string>;
  /** Run the setup flow; null where Maestro cannot reach the device. */
  canRunFlows: boolean;
  /** Epoch ms when the night ends; the mission stops early when it comes. */
  deadline: number;
  /** Send the app to the background once, at this share of the step budget (the "background" condition). */
  backgroundAt?: number | null;
  /**
   * Load the model again after the server said it has none by that name. On
   * ultra the model shelf unloads an on-demand model it sees idle under memory
   * pressure, and between two missions (an app reinstall) the driver is idle.
   * Resolves true when the model is back.
   */
  rewarm?(why: string): Promise<boolean>;
  /**
   * Called once the app is up after its reset and setup flow, before the model
   * starts or a replay runs: throws when the app is not under the mission's
   * condition (the app running at font scale 1.0 on a large-text mission).
   */
  verifyCondition?(): Promise<void>;
};

/** A candidate finding: something a check saw, not yet replayed. */
export type Candidate = {
  check: CheckName;
  severity: "high" | "medium" | "low";
  title: string;
  detail: string;
  step: number;
  screen: ScreenEntry;
  /** How many executed entries lead up to it: the replay prefix. */
  upTo: number;
  /** What makes two of these the same: crash signature, visual class, element. */
  key: string;
  /** What it is grouped by instead, for the checks whose message moves (identity.ts). */
  group?: Group;
  /** For a dead control: where it is, so the replay can tap it again. */
  point?: { x: number; y: number };
  /** For visual: which class the judge named. */
  visualClass?: string;
  /** For goal: what the mission wanted, so the replay can ask the judge the same question. */
  goal?: { goal: string; success: string; claim?: string; said?: string | null };
  /** Where it came from: an oracle, the judge, or the agent's own report. */
  source: "oracle" | "judge" | "agent";
  shot: string;
  logExcerpt?: string;
};

export type MissionResult = {
  mission: Mission;
  steps: TrajectoryStep[];
  executed: Executed[];
  candidates: Candidate[];
  answer: string | null;
  goal: { met: boolean | null; reason: string } | null;
  /** What the phone listed on the screen the goal was judged on (`screenLines`). */
  endScreen?: string[];
  /** For bench missions: did the final screen satisfy `mission.check`? */
  bench: { passed: boolean; detail: string } | null;
  /**
   * Why the mission was cut off by something that is not the app or the
   * model's driving: the model endpoint stopped answering, or the device
   * stopped being observable. Such a mission is neither judged nor scored.
   */
  cutOff?: string;
  screen: { w: number; h: number };
  /** What was done and what appeared, step by step, for the goal judge. */
  walk: WalkStep[];
  stats: {
    steps: number; actions: number; misses: number; refused: number; refusedByClass: Record<string, number>;
    newScreensEver: number; screensThisRun: number; modelMs: number[]; promptTokens: number[];
    cachedTokens: number[]; errors: number; leftApp: number; crashes: number; endedBy: string;
  };
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How often, and how far apart, a first screen that is blank is looked at again. */
const BLANK_LOOKS = 4;
const BLANK_WAIT_MS = 3000;

/**
 * The model server answering that it has no model by that name: LM Studio
 * through LiteLLM says `Invalid model identifier`, an OpenAI-style server
 * `model_not_found`, LiteLLM itself `NotFoundError`, and a request caught
 * mid-unload `Model is unloaded.`. A turn that failed this
 * way was not the model's mistake, and loading the model again fixes it.
 */
export function modelGone(error: string): boolean {
  return /invalid model identifier|model is unloaded|model_not_found|NotFoundError|no models? loaded|model .* (is )?not (found|loaded)/i.test(error);
}

/** The answer in a reply that never called `answer`, or null. The instruction said back ("WORKS: if it is as they say") is none. */
export function answerInWords(text: string): string | null {
  const said = /(?:^|\n|answer:)[\s*"`]*((?:WORKS|FAILS|NEEDS):[^\n]+)/i.exec(text)?.[1].trim();
  return said && !/^\w+:\W*(?:if|when)\b/i.test(said) ? said : null;
}

/** What is taken off the table once a page has been read to its end. */
const SCROLLS = ["mobile_scroll", "mobile_swipe"];

/** A turn that failed in transport or at the server, rather than a reply that broke the rules. */
export function endpointFailure(error: string | undefined): boolean {
  return !!error && error !== NO_TOOL_CALL;
}

/**
 * What the tree says the screen's state is: every element's text, value and
 * on/off state. Two looks with the same picture hash and the same state are
 * "nothing happened"; a switch that toggled changes the state even when it is
 * too small to move the hash.
 */
export function stateSig(nodes: A11yNode[] | null): string {
  if (!nodes) return "";
  return createHash("sha1").update(nodes.map((n) => `${n.cls}|${n.text}|${n.label}|${n.value}|${n.checked ? 1 : 0}|${n.focused ? 1 : 0}|${n.enabled ? 1 : 0}`).join("\n")).digest("hex");
}

/** Nodes wholly inside the screen: a control clipped by an edge is half-loaded, not unlabelled. */
export function onScreen(nodes: A11yNode[], w: number, h: number): A11yNode[] {
  return nodes.filter((n) => !n.bounds || (n.bounds.x >= 0 && n.bounds.y >= 0 && n.bounds.x + n.bounds.w <= w - 1 && n.bounds.y + n.bounds.h <= h - 1));
}

/**
 * What a tree's bounds are in. Android trees are pixels, judged in dp once the
 * density is known; without it sizes are not judged at all rather than guessed.
 * Everything else reaches the loop already scaled to screenshot pixels with no
 * density, so it is "unknown" too.
 */
export function geometryOf(o: Observation): A11yGeometry {
  return o.densityDpi ? { unit: "pixels", densityDpi: o.densityDpi } : { unit: "unknown" };
}

/**
 * The accessibility problems the app has on this screen, for the night's check
 * and its replay alike. Only the app's own nodes are judged. Pictures inside
 * labelled controls go before the screen's edge cuts the tree, because the
 * control may hang over the edge when its picture does not.
 */
export function screenA11y(o: Observation, appId: string, step: string, cap: number) {
  if (!o.nodes) return [];
  const own = withoutDecorativeImages(appNodes(ownNodes(o.nodes, o.foreground, appId)));
  return a11yFindings(onScreen(own, o.width, o.height), geometryOf(o), { step, cap, withNode: true })
    .flatMap((f) => (f.node && (f.check === "a11y-label" || f.check === "a11y-target-size")
      ? [{ ...f, group: a11yGroup(f.check, f.node, f.detail) }] : []));
}

/** Two a11y problems with one control: the same kind, the same element. */
const sameGroup = (a: Group, b: Group) => a.parts.join("|") === b.parts.join("|");

/**
 * The judge's issues as one candidate per class: a second clipped label on one
 * screen is the same finding, and what the judge quoted from each is its detail.
 */
export function visualGroups(issues: VisualIssue[]): { cls: VisualIssue["cls"]; detail: string; formerKeys: string[] }[] {
  const out = new Map<string, { cls: VisualIssue["cls"]; said: string[]; formerKeys: string[] }>();
  for (const i of issues) {
    const g = out.get(i.cls) ?? { cls: i.cls, said: [], formerKeys: [] };
    g.said.push(`${i.description}${i.where ? ` (${i.where})` : ""}`);
    g.formerKeys.push(`${i.cls}:${i.where}`);
    out.set(i.cls, g);
  }
  return [...out.values()].map(({ cls, said, formerKeys }) => ({ cls, detail: said.join(" Also: "), formerKeys }));
}

const visualGroup = (cls: string, condition: string, formerKeys: string[]): Group => ({ parts: [cls, condition], perScreen: true, formerKeys });

/** Did what the last step did leave the app on the page it was on? A tap may open anything; a scroll does not. */
export function staysOnPage(actions: Action[]): boolean {
  return actions.length > 0 && actions.every((a) => a.kind === "wait" || a.kind === "hide_keyboard"
    || (a.kind === "type" && !a.enter)
    || (a.kind === "scroll" && (a.direction === "up" || a.direction === "down"))
    || (a.kind === "swipe" && Math.abs(a.y2 - a.y1) > 2 * Math.abs(a.x2 - a.x1)));
}

/** What a person would call a control: its label, its text, or its id. */
const nodeName = (n: A11yNode | null | undefined): string | undefined =>
  (n && (n.label || n.text || n.id.split("/").pop() || "").trim().slice(0, 60)) || undefined;

/** Nothing happened between two looks. */
export function unchanged(h1: string, s1: string, h2: string, s2: string): boolean {
  return hamming(h1, h2) <= 2 && s1 === s2;
}

/** Bench check (B4): is the mission's end state on the final screen? */
export function benchCheck(check: Mission["check"], nodes: A11yNode[] | null, screenName: string): { passed: boolean; detail: string } {
  if (!check) return { passed: false, detail: "no check" };
  const visible = (nodes ?? []).flatMap((n) => [n.text, n.label, n.value]).filter(Boolean).map((s) => s.toLowerCase());
  const missing = (check.text ?? []).filter((t) => !visible.some((v) => v.includes(t.toLowerCase())));
  if (missing.length) return { passed: false, detail: `not on the final screen: ${missing.map((m) => JSON.stringify(m)).join(", ")}` };
  const present = (check.absent_text ?? []).filter((t) => visible.some((v) => v.includes(t.toLowerCase())));
  if (present.length) return { passed: false, detail: `still on the final screen: ${present.map((m) => JSON.stringify(m)).join(", ")}` };
  if (check.focused_label) {
    const f = (nodes ?? []).find((n) => n.focused);
    const label = (f?.label || f?.text || "").toLowerCase();
    if (!label.includes(check.focused_label.toLowerCase())) return { passed: false, detail: `focus is on ${JSON.stringify(label || "nothing")}, not ${JSON.stringify(check.focused_label)}` };
  }
  if (check.screen && !screenName.toLowerCase().includes(check.screen.toLowerCase())) {
    return { passed: false, detail: `ended on "${screenName}", not "${check.screen}"` };
  }
  return { passed: true, detail: "end state reached" };
}

const ISSUE_TO_CHECK: Record<string, { check: CheckName; cls?: string }> = {
  visual: { check: "visual" },
  dead_control: { check: "dead_control" },
  wrong_result: { check: "goal" },
  error_message: { check: "visual", cls: "raw_error" },
  language: { check: "visual", cls: "untranslated" },
  other: { check: "visual" },
};

export async function runMission(m: Mission, d: LoopDeps): Promise<MissionResult> {
  const { actuator, appId } = d;
  const caps = actuator.caps;
  const shotsDir = path.join(d.runDir, "shots");
  mkdirSync(shotsDir, { recursive: true });
  const maxSteps = m.budget?.steps ?? 40;
  const missionDeadline = Math.min(d.deadline, Date.now() + (m.budget?.minutes ?? 30) * 60_000);

  const stats: MissionResult["stats"] = {
    steps: 0, actions: 0, misses: 0, refused: 0, refusedByClass: {}, newScreensEver: 0, screensThisRun: 0,
    modelMs: [], promptTokens: [], cachedTokens: [], errors: 0, leftApp: 0, crashes: 0, endedBy: "budget",
  };
  const steps: TrajectoryStep[] = [];
  const executed: Executed[] = [];
  const candidates: Candidate[] = [];
  let answer: string | null = null;
  let screen = { w: 0, h: 0 };

  // --- a clean start ---------------------------------------------------
  await actuator.reset(appId, { file: d.appFile ?? undefined, launchArgs: m.launch_args });
  if (m.setup_flow) {
    if (!d.canRunFlows) throw new Error(`mission ${m.id} needs setup flow ${m.setup_flow}, and Maestro cannot reach ${actuator.target.id}`);
    const err = await runFlow(actuator.target, resolveFlow(m.setup_flow), path.join(d.runDir, "maestro"), { APP_ID: appId, ...d.setupEnv }, 180_000);
    if (err) throw new Error(`setup flow ${m.setup_flow} failed: ${err.slice(-200)}`);
  }
  if (d.verifyCondition) await d.verifyCondition();
  await actuator.crashes(appId);

  const conv = new Conversation(
    d.model,
    systemPrompt({ platform: actuator.target.platform, caps, appName: d.appName }),
    missionPrompt(m, d.hints ?? []),
    caps,
  );

  const condition = conditionKey(d.condition);
  const stub = usesStubClips(m.launch_args);
  const a11yDone = new Set<string>();
  /** What each screen said when the mission first came to it, before anything was done there. */
  const firstTexts = new Map<string, Set<string>>();
  const deadTaps = new Map<string, number>();
  let results: string[] = [];
  let lastNewStep = 0;
  let consecutiveErrors = 0;
  let sameScreenRun = 0;
  let prevHash: string | null = null;
  let pending: { tapKey: string; hashBefore: string; sigBefore: string; point: { x: number; y: number }; label: string; look: Observation } | null = null;
  let prevSig = "";
  let lastObs: Observation | null = null;
  /** The last look at the app itself, not at a permission dialog or the home screen. */
  let lastOwn: Observation | null = null;
  let lastScreenId: string | null = null;
  let lastLook: string | null = null;
  let lastTurnError: string | undefined;
  let rewarms = 0;
  let scrollsInARow = 0;
  // Did anything touch the device after the last look? When not, that look
  // is the end state the model answered from.
  let actedSinceLook = false;
  const walk: WalkStep[] = [];
  let textsBefore = new Set<string>();

  for (let i = 1; i <= maxSteps; i++) {
    if (Date.now() > missionDeadline) { stats.endedBy = "time"; break; }

    let obs: Observation;
    try {
      obs = await actuator.observe();
    } catch (e) {
      stats.errors++;
      d.log(`observe failed at step ${i}: ${(e as Error).message.slice(0, 160)}`);
      if (++consecutiveErrors > 3) { stats.endedBy = "device"; break; }
      await sleep(2000);
      continue;
    }
    lastObs = obs;
    actedSinceLook = false;
    screen = { w: obs.width, h: obs.height };
    // A device whose screenshots are blank while its tree is full of text is
    // not showing a blank app: it cannot capture its screen (an Android ATD
    // image does exactly this). A model driving it would see nothing all night.
    // An old phone that has just installed the app has its words in the tree
    // seconds before it draws them, so look again before believing it.
    const unseen = (o: Observation) => isBlank(o.png).blank && (o.nodes ?? []).filter((n) => (n.text || n.label).trim()).length >= 3;
    for (let look = 0; i === 1 && look < BLANK_LOOKS && unseen(obs); look++) {
      await sleep(d.blankWaitMs ?? BLANK_WAIT_MS);
      obs = await actuator.observe();
      lastObs = obs;
    }
    if (i === 1 && unseen(obs)) {
      throw new Error(`${actuator.target.id} returns blank screenshots while its UI tree has text; it cannot be explored by sight (an ATD emulator image? use google_apis)`);
    }
    const shotName = `${String(i).padStart(3, "0")}.png`;
    writeFileSync(path.join(shotsDir, shotName), obs.png);
    // The tree beside the picture: the pointing bench (B1) harvests its
    // targets from these, so every night's run grows the benchmark.
    if (obs.nodes) writeFileSync(path.join(shotsDir, shotName.replace(/\.png$/, ".nodes.json")), JSON.stringify(obs.nodes));
    const hash = dhash(obs.png);
    const sig = stateSig(obs.nodes);
    const place = d.map.identify(obs.nodes, hash, obs.height, d.night, staysOnPage(executed.flatMap((e) => (e.step === i - 1 ? [e.kind === "action" ? e.action : { kind: "key", key: "home" } as Action] : []))));
    if (place.newEver) stats.newScreensEver++;
    if (place.newThisRun) stats.screensThisRun++;
    if (place.newThisRun || place.newPart) lastNewStep = i;
    const own = ownLook(obs, appId);
    if (own) lastOwn = obs;

    const prevLook = lastLook;
    lastLook = place.look;
    lastScreenId = place.entry.id;
    const stepChecks: TrajectoryStep["checks"] = [];
    const notices: string[] = [];
    const flag = (c: Omit<Candidate, "step" | "screen" | "upTo" | "shot">) => {
      // Not the app's screen, so nothing on it is the app's bug. A crash does not come this way.
      if (!own) return;
      if (d.disabledChecks?.includes(c.check)) return;
      if (c.check === "visual" && c.visualClass && d.disabledVisual?.includes(c.visualClass)) return;
      candidates.push({ ...c, step: i, screen: place.entry, upTo: executed.length, shot: shotName });
      stepChecks.push({ check: c.check, detail: c.detail });
    };

    // A dead control: the previous step tapped something tappable and the
    // screen did not change at all. Twice on the same control is a candidate.
    // Unless the app has already said what is wrong, or the tap hit the keyboard.
    const ownNow = appsOwn(obs, appId);
    if (!firstTexts.has(place.entry.id)) firstTexts.set(place.entry.id, new Set(visibleTexts(ownNow)));
    if (pending && unchanged(pending.hashBefore, pending.sigBefore, hash, sig)
      && !deadTapExcuse(pending.look, ownNow, pending.point, firstTexts.get(place.entry.id))) {
      const n = (deadTaps.get(pending.tapKey) ?? 0) + 1;
      deadTaps.set(pending.tapKey, n);
      if (n === 2) {
        flag({
          check: "dead_control", severity: "medium", source: "oracle", key: pending.tapKey, point: pending.point,
          title: `"${pending.label}" does nothing when tapped`,
          detail: `Tapping "${pending.label}" on ${place.entry.name} left the screen unchanged, twice.`,
        });
      }
    }
    pending = null;

    // Frozen: nothing has changed for four steps in which something was done.
    sameScreenRun = prevHash && unchanged(prevHash, prevSig, hash, sig) ? sameScreenRun + 1 : 0;
    prevHash = hash;
    prevSig = sig;
    const blank = own && (i > 1 || sameScreenRun === 4) ? isBlank(obs.png) : null;
    // A player with only stub clips is black, and stays black whatever is pressed.
    const stubPlayer = stub && blank?.black === true;
    if (sameScreenRun === 4 && !stubPlayer) {
      flag({
        check: "frozen", severity: "high", source: "oracle", key: place.entry.id,
        title: `${place.entry.name} stops responding`,
        detail: `The screen stayed identical for four steps of input on ${place.entry.name}.`,
      });
      notices.push("The screen has not changed for several steps. Try going back, or a different control.");
    }

    if (i > 1 && obs.foreground === appId && blank && !stubPlayer) {
      if (blank.blank) {
        flag({
          check: "blank", severity: "high", source: "oracle", key: place.entry.id,
          title: `Blank screen after reaching ${place.entry.name}`,
          detail: `The app is in front and the screen is one flat colour (luminance spread ${blank.stddev}).`,
        });
      }
    }

    if (leftApp(obs.foreground, appId)) {
      stats.leftApp++;
      walk[walk.length - 1]?.did.push(BROUGHT_BACK);
      stepChecks.push({ check: "left_app", detail: `${obs.foreground} is in front` });
      // Back once, then relaunch if that did not do it. Leaving is the
      // agent's doing far more often than the app's, so it is noted on the
      // step, not made a candidate; a link that throws the user out of the
      // app shows up as a reproducible exit in the replay of whatever led there.
      await actuator.act({ kind: "key", key: "back" }).catch(() => {});
      await sleep(800);
      const again = await actuator.observe().catch(() => null);
      if (!again || leftApp(again.foreground, appId)) {
        await actuator.launch(appId, m.launch_args);
        executed.push({ step: i, kind: "relaunch" });
      }
      notices.push(`You left the app (${obs.foreground} came to the front). The harness brought ${d.appName} back. Stay inside the app.`);
      results = results.map(() => "ok");
      continue;
    }

    const texts = visibleTexts(obs.nodes);
    const walked: WalkStep = { step: i, screen: place.entry.name, appeared: texts.filter((t) => !textsBefore.has(t)), did: [], refused: 0 };
    textsBefore = new Set(texts);
    walk.push(walked);

    // Accessibility is judged once per screen, and only once the screen has
    // settled: the same screen on two consecutive looks. A tree read while a
    // screen animates in can lack the text a control will have a moment later
    // (the bug garden's first night filed its Add button that way, and the
    // replay "reproduced" it because the replay read the tree at the same
    // moment). Controls cut off by the screen's edge are left out too: the
    // text of a half-visible row is not in the tree yet.
    if (obs.nodes && prevLook === place.look && !a11yDone.has(place.look)) {
      a11yDone.add(place.look);
      for (const f of screenA11y(obs, appId, place.entry.name, 5)) {
        const size = f.check === "a11y-target-size";
        flag({
          check: "a11y", severity: "low", source: "oracle", key: a11yKey(f.detail), group: f.group,
          title: size ? `Touch target too small on ${place.entry.name}` : `Unlabelled control on ${place.entry.name}`,
          detail: f.detail,
        });
      }
    }

    // Once a night per screen, and once more for an iOS form with the keyboard
    // up: its tree carries the keyboard, it is the same screen, and what the
    // form looks like above the keyboard is still worth one look.
    const withKeyboard = !!obs.nodes && obs.keyboard === true && appNodes(obs.nodes).length < obs.nodes.length;
    if (d.judge && own && !d.disabledChecks?.includes("visual") && d.map.firstLook(`${place.look}${withKeyboard ? ":keyboard" : ""}`)) {
      const v = await judgeVisual(d.judge, obs.png, judgeOptions(d, obs, stub));
      if (v.error) d.log(`visual judge: ${v.error.slice(0, 160)}`);
      for (const { cls, detail, formerKeys } of visualGroups(v.issues)) {
        flag({
          check: "visual", severity: cls === "raw_error" ? "high" : "medium", source: "judge",
          key: formerKeys[0], group: visualGroup(cls, condition, formerKeys), visualClass: cls,
          title: `${cls.replace("_", " ")} on ${place.entry.name}`, detail,
        });
      }
    }

    if (d.backgroundAt && i === Math.max(2, Math.round(maxSteps * d.backgroundAt))) {
      await actuator.act({ kind: "key", key: "home" }).catch(() => {});
      await sleep(3000);
      await actuator.launch(appId, m.launch_args);
      executed.push({ step: i, kind: "home" });
      notices.push("The harness sent the app to the background and brought it back. Check that nothing you entered was lost.");
    }

    // --- ask --------------------------------------------------------------
    const extra = [`Step ${i} of ${maxSteps}.`];
    extra.push(place.newEver ? `This screen ("${place.entry.name}") is new: no run has seen it before.`
      : place.newThisRun ? `This screen ("${place.entry.name}") is new this run.`
      : `You have been on "${place.entry.name}" before.`);
    if (m.claim && i - lastNewStep >= 2) {
      // "Go somewhere you have not been" drove the tester off the very page
      // that answered the claim, twice (2026-12-27).
      extra.push("<harness>No new screen since your last steps. If this is the screen where it should be, you are done: finish now with `answer`, WORKS: if it is as they say, FAILS: if it is missing or different. If it is another screen, go to the right one.</harness>");
    } else if (!m.claim && i - lastNewStep >= 10) {
      const un = d.map.unvisited(5).map((s) => `"${s.name}"`);
      extra.push(`<harness>No new screen for ${i - lastNewStep} steps. Go somewhere you have not been${un.length ? `, for example ${un.join(", ")}` : ""}.</harness>`);
    }
    for (const n of notices) extra.push(`<harness>${n}</harness>`);
    if (i === maxSteps - 2) extra.push("<harness>Two steps left. Finish with `answer` soon.</harness>");

    // The end of the page has been reached. Told twenty times to answer, the
    // explorer scrolled a page that does not scroll until its steps were gone.
    const readWhole = !!m.claim && sameScreenRun >= 3 && scrollsInARow >= 3;
    if (readWhole) extra.push("<harness>You have read all of this screen: it does not scroll any further. Finish with `answer`, or go to another screen.</harness>");
    const without = readWhole ? SCROLLS : [];
    const turn = await conv.next(obs, results, extra, without);
    results = [];
    stats.modelMs.push(turn.ms);
    if (turn.usage.promptTokens !== null) stats.promptTokens.push(turn.usage.promptTokens);
    if (turn.usage.cachedTokens !== null) stats.cachedTokens.push(turn.usage.cachedTokens);

    const step: TrajectoryStep = {
      i, at: new Date().toISOString(), screen: place.entry.id, newScreen: place.newThisRun,
      note: turn.text.slice(0, 600), thought: turn.thought.slice(0, 1200),
      calls: turn.calls.map((c) => ({ name: c.name, args: c.args })),
      actions: [], refused: [], misses: 0,
      model: { ms: turn.ms, promptTokens: turn.usage.promptTokens, completionTokens: turn.usage.completionTokens, cachedTokens: turn.usage.cachedTokens },
      checks: stepChecks, shot: `shots/${shotName}`,
      ...(turn.error ? { error: turn.error } : {}),
    };

    lastTurnError = turn.error;
    // A claim answered in plain words is answered, also when the words come with
    // a tap: on the right page the model wrote "WORKS: Units is set to Miles" and
    // tapped on, twenty times over, until it was stuck.
    const inWords = m.claim && (!turn.error || turn.error === NO_TOOL_CALL) && !turn.calls.some((c) => c.name === "answer") ? answerInWords(turn.text) : null;
    if (inWords) {
      answer = inWords;
      stats.steps = i;
      stats.endedBy = "answer";
      steps.push(step);
      break;
    }
    if (turn.calls.length === 0) {
      stats.errors++;
      // The model was unloaded under us: load it again and take the step
      // again, twice a mission at most, without spending the step's budget or
      // counting it against the model.
      if (turn.error && modelGone(turn.error) && d.rewarm && rewarms < 2) {
        rewarms++;
        d.log(`the model server lost the model at step ${i} (${turn.error.slice(0, 120)}); loading it again`);
        if (await d.rewarm(turn.error)) { i--; continue; }
      }
      steps.push(step);
      if (++consecutiveErrors > 3) { stats.endedBy = "model"; break; }
      continue;
    }
    consecutiveErrors = 0;

    // --- leash and act ----------------------------------------------------
    let done = false;
    for (const call of turn.calls) {
      if (without.includes(call.name)) { results.push("error: this screen does not scroll any further"); continue; }
      const converted = convertCall(call, obs.width, obs.height, caps);
      const answers: string[] = [];
      for (const c of converted) {
        if (c.kind === "invalid") { answers.push(`error: ${c.reason}`); continue; }
        if (c.kind === "note") { answers.push("Note recorded"); continue; }
        if (c.kind === "plan") { answers.push(c.text || "Plan updated"); continue; }
        if (c.kind === "answer") { answer = c.text; done = true; answers.push("Mission finished"); continue; }
        if (c.kind === "issue") {
          const map = ISSUE_TO_CHECK[c.issue.kind] ?? ISSUE_TO_CHECK.other;
          // The agent's own report is a lead, never a finding: visual ones
          // go to the judge on replay, the rest to the replay itself.
          flag({
            check: map.check, severity: "medium", source: "agent", visualClass: map.cls,
            key: `${c.issue.kind}:${c.issue.element ?? c.issue.description}`,
            title: `${c.issue.description.slice(0, 80)}`, detail: c.issue.description,
          });
          answers.push("Reported. Keep exploring.");
          continue;
        }
        if (c.kind === "home") {
          await actuator.act({ kind: "key", key: "home" }).catch(() => {});
          await sleep(1500);
          await actuator.launch(appId, m.launch_args);
          executed.push({ step: i, kind: "home" });
          answers.push("The app went to the background and was brought back.");
          continue;
        }
        if (caps.surface === "dpad" && c.action.kind !== "key" && c.action.kind !== "type" && c.action.kind !== "wait") {
          answers.push("error: this device has no touch input; use tv_press");
          continue;
        }
        const snapped = snap(c.action, obs.nodes, { w: obs.width, h: obs.height });
        if (snapped.miss) { step.misses++; stats.misses++; }
        const focusedNode = caps.surface === "dpad" && c.action.kind === "key" && c.action.key === "select"
          ? obs.nodes?.find((n) => n.focused) ?? null : null;
        const verdict = leash(snapped.action, snapped.node ?? focusedNode, obs.nodes, m.allow ?? [], m.block ?? []);
        if (!verdict.ok) {
          stats.refused++;
          stats.refusedByClass[verdict.danger] = (stats.refusedByClass[verdict.danger] ?? 0) + 1;
          step.refused.push({ call: call.name, reason: verdict.reason });
          walked.refused++;
          answers.push(`refused by the harness: ${verdict.reason}`);
          continue;
        }
        try {
          const before = hash;
          await actuator.act(snapped.action);
          const settleMs = settleFor(snapped.action, caps.surface);
          await sleep(settleMs);
          executed.push({ step: i, kind: "action", action: snapped.action, settleMs });
          step.actions.push(snapped.action);
          walked.did.push(describeAction(snapped.action, nodeName(snapped.node) ?? (typeof call.args.element === "string" ? call.args.element : undefined)));
          stats.actions++;
          actedSinceLook = true;
          answers.push(snapped.miss ? "ok (nothing tappable at that point)" : "ok");
          if ((snapped.action.kind === "tap") && snapped.node && !snapped.miss && own && ownNow.includes(snapped.node)) {
            const label = (snapped.node.label || snapped.node.text || snapped.node.id.split("/").pop() || snapped.node.cls).trim();
            pending = { tapKey: `${place.entry.id}:${label}:${snapped.node.id}`, hashBefore: before, sigBefore: sig, point: { x: snapped.action.x, y: snapped.action.y }, label, look: obs };
          }
        } catch (e) {
          answers.push(`error: ${(e as Error).message.slice(0, 200)}`);
          step.error = (e as Error).message.slice(0, 300);
        }
      }
      results.push(answers.join("; ") || "ok");
    }
    if (step.actions.length) scrollsInARow = step.actions.every((a) => a.kind === "scroll" || a.kind === "swipe") ? scrollsInARow + 1 : 0;

    // --- crashes ------------------------------------------------------------
    const cr: CrashReport = await actuator.crashes(appId).catch((e) => ({ count: 0, signatures: [], excerpt: "", problems: [(e as Error).message] }));
    if (cr.count > 0) {
      stats.crashes += cr.count;
      for (const sig of cr.signatures) {
        const anr = sig.startsWith("ANR");
        candidates.push({
          check: anr ? "anr" : "crash", severity: "high", source: "oracle", key: sig, step: i, screen: place.entry,
          upTo: executed.length, shot: shotName, logExcerpt: cr.excerpt,
          title: anr ? `App not responding after an action on ${place.entry.name}` : `Crash: ${sig.slice(0, 100)}`,
          detail: `${sig} (after step ${i} on ${place.entry.name})${anr && cr.around ? `. ${cr.around}` : ""}`,
        });
        step.checks.push({ check: anr ? "anr" : "crash", detail: sig });
      }
      await sleep(1000);
      await actuator.launch(appId, m.launch_args).catch(() => {});
      executed.push({ step: i, kind: "relaunch" });
      walked.did.push(RESTARTED);
      conv.say("The app crashed and the harness restarted it. Carry on exploring.");
      pending = null;
    }

    steps.push(step);
    stats.steps = i;
    await d.onStep?.(step, obs);
    if (done) { stats.endedBy = "answer"; break; }
    if (i - lastNewStep >= 18) { stats.endedBy = "stuck"; break; }
  }

  // --- the end state --------------------------------------------------------
  let goal: MissionResult["goal"] = null;
  let endScreen: string[] | undefined;
  let bench: MissionResult["bench"] = null;
  // Cut off by the model server or the device, the end state is wherever the
  // mission was left, not where the app took it: judging it would file the
  // app for the harness's outage (10-16: two goal findings from missions that
  // never took a step), and failing a bench card it had not finished would
  // mark the model down for the same. A card it had already finished counts.
  const cutOff = stats.endedBy === "device"
    ? "the device stopped answering"
    : stats.endedBy === "model" && endpointFailure(lastTurnError)
      ? `the model endpoint stopped answering: ${lastTurnError!.slice(0, 200)}`
      : undefined;
  let final = await actuator.observe().catch(() => lastObs);
  // The last step can end outside the app: Back on a first screen goes to the
  // launcher, and the judge was shown the phone's home screen and asked about
  // HomeLake (finding 397). The last look inside the app is the end state.
  if (final && lastObs && leftApp(final.foreground, appId)) final = lastObs;
  if (final) {
    writeFileSync(path.join(shotsDir, "final.png"), final.png);
    const finalScreen = d.map.identify(final.nodes, dhash(final.png), final.height, d.night).entry;
    if (m.check) {
      bench = benchCheck(m.check, final.nodes, finalScreen.name);
      // An end state the app takes away by itself: Dozehound hides its
      // channel bar six seconds after the last press, and the model's answer
      // takes about four, so the final look found focus on the hidden bar's
      // "Show channels" catcher while the model had answered, rightly, from a
      // screen with All channels focused. If nothing touched the device after
      // the model's last look, that look counts too.
      if (!bench.passed && lastObs && lastObs !== final && !actedSinceLook) {
        const seen = (lastScreenId && d.map.byId(lastScreenId)?.name) || finalScreen.name;
        const atAnswer = benchCheck(m.check, lastObs.nodes, seen);
        if (atAnswer.passed) bench = { passed: true, detail: `end state reached when the model last looked; gone by the final look (${bench.detail})` };
      }
      // A cut-off card that had not got there yet says nothing either way.
      if (cutOff && !bench.passed) bench = null;
    }
    // Nor is a mission the model gave up on (four replies in a row with no
    // tool call; Holo4 on 10-17 wrote "Scroll up to explore more" over and
    // over from step 1): where it stopped is the agent's failure, and the judge
    // would file it as the app's, then "reproduce" it by looking again.
    const judgeable = !cutOff && stats.endedBy !== "model";
    // The end state is the app's own last screen: a permission dialog or the
    // home screen on top of it says nothing about the goal.
    const end = ownLook(final, appId) ? final : lastOwn;
    if (judgeable && end && d.judge && m.success && !m.check && !d.disabledChecks?.includes("goal")) {
      endScreen = screenLines(end.nodes);
      const g = m.claim
        ? await judgeClaim(d.judge, end.png, { goal: m.goal, success: m.success, claim: m.claim }, end.nodes, walkText(walk), answer, { stubClips: stub })
        : await judgeGoal(d.judge, end.png, m.goal, m.success, end.nodes, walkText(walk), { stubClips: stub });
      goal = { met: g.met, reason: g.reason };
      if (g.met === false) {
        candidates.push({
          check: "goal", severity: "medium", source: "judge", key: m.id, group: { parts: [m.id, condition], perScreen: false, formerKeys: [m.id] }, step: stats.steps, screen: finalScreen,
          upTo: executed.length, shot: "final.png", goal: { goal: m.goal, success: m.success, ...(m.claim ? { claim: m.claim, said: answer } : {}) },
          title: `"${m.title}" did not hold`, detail: `${m.success} — but: ${g.reason}`,
        });
      }
    }
  }
  d.map.save();
  return { mission: m, steps, executed, candidates, answer, goal, bench, screen, stats, walk, ...(endScreen ? { endScreen } : {}), ...(cutOff ? { cutOff } : {}) };
}

/** How long to let the screen settle after an action before looking again. */
function settleFor(a: Action, surface: "touch" | "dpad"): number {
  if (a.kind === "wait") return 0;
  if (surface === "dpad") return 450;
  if (a.kind === "type") return 500;
  if (a.kind === "scroll" || a.kind === "swipe") return 700;
  return 900;
}

// ---------------------------------------------------------------------------
// Confirmation: replay each candidate on a clean install (T1)
// ---------------------------------------------------------------------------

export type Confirmed = Candidate & { attempts: number; reproduced: number; replayNotes: string[] };

/**
 * Replay one candidate `attempts` times and count how often its check fires
 * again. The caller decides what to file: a crash is evidence by itself; any
 * other check that never reproduces is dropped.
 */
export async function confirm(
  c: Candidate, r: MissionResult, d: LoopDeps, attempts = 2,
): Promise<Confirmed> {
  const notes: string[] = [];
  let reproduced = 0;
  let named: { cls: VisualIssue["cls"]; detail: string } | null = null;
  const m = r.mission;
  for (let k = 0; k < attempts; k++) {
    try {
      await d.actuator.reset(d.appId, { file: d.appFile ?? undefined, launchArgs: m.launch_args });
      if (m.setup_flow && d.canRunFlows) {
        const err = await runFlow(d.actuator.target, resolveFlow(m.setup_flow), path.join(d.runDir, "maestro"), { APP_ID: d.appId, ...d.setupEnv }, 180_000);
        if (err) { notes.push(`attempt ${k + 1}: setup failed`); continue; }
      }
      if (d.verifyCondition) await d.verifyCondition();
      await d.actuator.crashes(d.appId);
      const seen = c.check === "goal" && c.goal ? await replayWalk(c, r, d) : null;
      if (!seen) await replayThrough(d.actuator, d.appId, r.executed, c.upTo, m.launch_args);
      const hit = await checkAgain(c, d, seen, usesStubClips(m.launch_args));
      notes.push(`attempt ${k + 1}: ${hit.hit ? "reproduced" : "not reproduced"}${hit.note ? ` (${hit.note})` : ""}`);
      if (hit.hit) { reproduced++; named ??= hit.named ?? null; }
    } catch (e) {
      notes.push(`attempt ${k + 1}: replay failed: ${(e as Error).message.slice(0, 160)}`);
    }
  }
  const done = { ...c, attempts, reproduced, replayNotes: notes };
  // An agent's lead names no class. Once the judge has, it is that finding,
  // whatever words the agent reported it in.
  if (!named || c.check !== "visual" || c.visualClass) return done;
  return {
    ...done, visualClass: named.cls, detail: `${c.detail} The judge: ${named.detail}`,
    group: visualGroup(named.cls, conditionKey(d.condition), [c.key]),
  };
}

/**
 * Replay a goal candidate and write down its walk again, from what the replay
 * itself showed: the judge needs the same kind of evidence the second time, and
 * the first run's screens would make it agree with itself.
 */
async function replayWalk(c: Candidate, r: MissionResult, d: LoopDeps): Promise<{ walk: WalkStep[]; last: Observation | null }> {
  const walk: WalkStep[] = [];
  let before = new Set<string>();
  let last: Observation | null = null;
  const look = async (step: number, did: string[]) => {
    const o = await d.actuator.observe().catch(() => null);
    if (!o) return;
    if (ownLook(o, d.appId)) last = o;
    const texts = visibleTexts(o.nodes);
    if (walk.length) walk[walk.length - 1].did = did;
    walk.push({ step, screen: screenName(o.nodes, o.height, "a screen"), appeared: texts.filter((t) => !before.has(t)), did: [], refused: 0 });
    before = new Set(texts);
  };
  await look(0, []);
  await replayThrough(d.actuator, d.appId, r.executed, c.upTo, r.mission.launch_args, async (e) => {
    await look(e.step, e.kind === "action" ? r.walk.find((w) => w.step === e.step)?.did ?? [describeAction(e.action)] : [RESTARTED]);
  });
  return { walk, last };
}

/** What the judge is told about a look, the same on the night and on the replay. */
function judgeOptions(d: LoopDeps, o: Observation, stub: boolean) {
  return {
    language: d.language, disabled: d.disabledVisual, facts: { keyboard: o.keyboard, stubClips: stub, largeText: conditionKey(d.condition).split("+").includes("large-text") },
    seen: { nodes: o.nodes, width: o.width, height: o.height },
  };
}

async function checkAgain(
  c: Candidate, d: LoopDeps, seen: { walk: WalkStep[]; last: Observation | null } | null = null, stub = false,
): Promise<{ hit: boolean; note?: string; named?: { cls: VisualIssue["cls"]; detail: string } }> {
  const a = d.actuator;
  switch (c.check) {
    case "crash":
    case "anr": {
      await sleep(1500);
      const cr = await a.crashes(d.appId);
      const same = cr.signatures.some((s) => normalizeMessage(s) === normalizeMessage(c.key));
      return { hit: cr.count > 0 && (same || c.check === "anr"), note: [cr.signatures[0], cr.around].filter(Boolean).join(". ") || undefined };
    }
    case "blank": {
      await sleep(1500);
      const o = await a.observe();
      return { hit: o.foreground === d.appId && isBlank(o.png).blank };
    }
    case "frozen": {
      const o1 = await a.observe();
      await a.act({ kind: "key", key: a.caps.keys.includes("back") ? "back" : "home" }).catch(() => {});
      await sleep(1500);
      const o2 = await a.observe();
      return { hit: o2.foreground === d.appId && unchanged(dhash(o1.png), stateSig(o1.nodes), dhash(o2.png), stateSig(o2.nodes)) };
    }
    case "dead_control": {
      if (!c.point) return { hit: false, note: "no point recorded" };
      const o1 = await a.observe();
      await a.act({ kind: "tap", ...c.point });
      await sleep(1200);
      const o2 = await a.observe();
      const excuse = ownLook(o1, d.appId) ? deadTapExcuse(o1, appsOwn(o1, d.appId), c.point) : "another app is in front";
      if (excuse) return { hit: false, note: excuse };
      return { hit: unchanged(dhash(o1.png), stateSig(o1.nodes), dhash(o2.png), stateSig(o2.nodes)) };
    }
    case "a11y": {
      // Settled, like the night's own check: a tree read mid-animation is the
      // false positive this replay exists to catch.
      await sleep(2000);
      const o = await a.observe();
      if (!o.nodes) return { hit: false, note: "no tree on replay" };
      const again = screenA11y(o, d.appId, c.screen.name, 25).some((f) => (c.group ? sameGroup(f.group, c.group) : a11yKey(f.detail) === c.key));
      return { hit: again };
    }
    case "visual": {
      if (!d.judge) return { hit: false, note: "no judge configured" };
      await sleep(800);
      const o = await a.observe();
      if (!ownLook(o, d.appId)) return { hit: false, note: "another app is in front" };
      const v = await judgeVisual(d.judge, o.png, judgeOptions(d, o, stub));
      const hit = c.visualClass ? v.issues.some((i) => i.cls === c.visualClass) : v.issues.length > 0;
      const first = visualGroups(v.issues)[0];
      return { hit, ...(hit && first ? { named: first } : {}), note: v.issues.map((i) => i.cls).join(", ") || "judge saw nothing" };
    }
    case "goal": {
      // The agent's own "wrong result" reports have no success criterion to
      // re-ask about, so only the judge's goal verdicts can be replayed.
      if (!d.judge || !c.goal) return { hit: false, note: c.goal ? "no judge configured" : "no success criterion to check" };
      await sleep(800);
      const now = await a.observe();
      const o = seen?.last && !ownLook(now, d.appId) ? seen.last : now;
      const walk = seen ? walkText(seen.walk) : "";
      const { claim } = c.goal;
      const g = claim
        ? await judgeClaim(d.judge, o.png, { ...c.goal, claim }, o.nodes, walk, c.goal.said ?? null, { stubClips: stub })
        : await judgeGoal(d.judge, o.png, c.goal.goal, c.goal.success, o.nodes, walk, { stubClips: stub });
      return { hit: g.met === false, note: g.reason };
    }
    default:
      return { hit: false, note: `no replay check for ${c.check}` };
  }
}

export type { Target };
