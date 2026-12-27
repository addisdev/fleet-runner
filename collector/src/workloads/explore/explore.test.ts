/**
 * The explore workload's decisions, without a phone or a model.
 *
 * Two halves. The first pins the pure pieces: coordinate conversion from the
 * model's 0-1000 grid, escaping for `input text`, what counts as in front,
 * snapping and the leash, screen identity, fingerprints, the Maestro file.
 * The second runs a whole mission against a fake device and a fake model
 * server that answers with scripted tool calls, so the loop's own logic -- a
 * crash found and the app relaunched, a dead control noticed on its second
 * tap, a dangerous control refused, a candidate replayed and reproduced --
 * is exercised end to end with nothing plugged in.
 */
import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { a11yFindings, parseUiautomatorDump, type A11yNode } from "../../a11y-tree.js";
import { XCODE_FIRST_LAUNCH, unpackApp } from "./actuators/apple.js";
import { anrSurroundings, escapeInputText, focusLine, launchExtras, parseAnrEvents, parseForeground, parseImeShown, pngSize } from "./actuators/android.js";
import { conditionsFor, parseConditions, parseProcessFontScale } from "./conditions.js";
import { dhash, hamming, isBlank, shrinkForModel } from "./image.js";
import { fileable, gatewayKey, missingFlowVars, modelConfigs, paramsProblem, pickCandidates } from "./index.js";
import { aboutTheKeyboard, goalFrom, nameMissing, parseJsonLoose, visualIssuesFrom } from "./judge.js";
import { leash, leftApp, snap } from "./leash.js";
import { answerInWords, benchCheck, confirm, endpointFailure, fingerprint, modelGone, normalizeMessage, runMission, screenA11y, type LoopDeps } from "./loop.js";
import { changedWords, loadMissions, missionProblem, orderMissions } from "./missions.js";
import { convertCall, elementHints, otherModel, parseInlineCalls, parseToolCalls } from "./model.js";
import { toMaestro, type Executed } from "./replay.js";
import { asExtras, labLaunchArgs } from "../device.js";
import { ScreenMap, appNodes, isReading, jaccard, screenName, screenTokens } from "./screenmap.js";
import type { Action, Actuator, ActuatorCaps, CrashReport, Mission, Observation } from "./types.js";
import type { Target } from "../types.js";
import { RESTARTED, backSurprises, visibleTexts, walkText, type WalkStep } from "./walk.js";

type Check = (name: string, cond: boolean, detail?: string) => void;

const node = (o: Partial<A11yNode>): A11yNode => ({
  cls: "android.widget.Button", text: "", label: "", id: "", value: "", tappable: true, enabled: true,
  bounds: { x: 0, y: 0, w: 100, h: 50 }, depth: 2, ...o,
});

/** A solid PNG with an optional darker band, so screens hash differently. */
function png(w: number, h: number, shade: number, band = -1): Buffer {
  const p = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const inBand = band >= 0 && y >= band && y < band + h / 6;
      const v = inBand ? 30 : shade + ((x * 7 + y * 3) % 40);
      p.data[i] = v; p.data[i + 1] = v; p.data[i + 2] = v; p.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(p);
}

const TOUCH: ActuatorCaps = { surface: "touch", keys: ["back", "home", "enter"], tree: true, foreground: true };
const DPAD: ActuatorCaps = { surface: "dpad", keys: ["up", "down", "left", "right", "select", "back", "home"], tree: true, foreground: true };

export async function runExploreChecks(check: Check): Promise<void> {
  // --- apple builds arrive zipped -----------------------------------------
  if (process.platform === "darwin") {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "explore-zip-"));
    mkdirSync(path.join(tmp, "Products", "Dozehound.app"), { recursive: true });
    writeFileSync(path.join(tmp, "Products", "Dozehound.app", "Info.plist"), "<plist/>");
    execFileSync("ditto", ["-c", "-k", "--keepParent", path.join(tmp, "Products"), path.join(tmp, "build.zip")]);
    const app = await unpackApp(path.join(tmp, "build.zip"));
    check("explore(apple): a zipped build unpacks to its .app folder", app.endsWith(path.join("Products", "Dozehound.app")), app);
    check("explore(apple): a second unpack reuses the folder", (await unpackApp(path.join(tmp, "build.zip"))) === app);
    // A rebuild at the same path replaces the folder rather than reusing it.
    rmSync(path.join(tmp, "Products"), { recursive: true });
    mkdirSync(path.join(tmp, "Products", "Dozehound2.app"), { recursive: true });
    rmSync(path.join(tmp, "build.zip"));
    await new Promise((r) => setTimeout(r, 20));
    execFileSync("ditto", ["-c", "-k", "--keepParent", path.join(tmp, "Products"), path.join(tmp, "build.zip")]);
    const again = await unpackApp(path.join(tmp, "build.zip"));
    check("explore(apple): a zip rebuilt at the same path unpacks afresh", again.endsWith("Dozehound2.app"), again);
  }

  // --- android parsers ----------------------------------------------------
  const p1 = png(200, 400, 120);
  check("explore: pngSize reads IHDR", JSON.stringify(pngSize(p1)) === '{"width":200,"height":400}');
  const esc = escapeInputText("a b&c's");
  check("explore: input text escapes spaces and shell characters", esc.ok && esc.arg === "a%sb\\&c\\'s", JSON.stringify(esc));
  check("explore: input text refuses non-ASCII rather than dropping letters", !escapeInputText("Café").ok);
  check("explore: foreground from mFocusedApp",
    parseForeground("  mFocusedApp=ActivityRecord{1a2b u0 com.taylab.greenfolio.debug/com.taylab.MainActivity t12}\n") === "com.taylab.greenfolio.debug");
  check("explore: foreground falls back to mCurrentFocus",
    parseForeground("mCurrentFocus=Window{9f u0 com.android.settings/com.android.settings.Settings}") === "com.android.settings");
  check("explore: ime shown", parseImeShown("mInputShown=true") === true && parseImeShown("nothing") === null);
  check("explore: ANRs for the package only",
    parseAnrEvents("10-02 am_anr: [0,123,com.x,1,Input dispatching timed out]\n10-02 am_anr: [0,9,com.y,1,x]", "com.x").length === 1);
  // An emulator starved of processor time: the app's own ANR is one of several (finding 416's night).
  const anrLog = [
    "12-26 02:10:00.000   568   600 I am_anr  : [0,900,com.early,0,No response to onStartJob]",
    "12-26 02:19:34.180   568   600 I am_anr  : [0,2450,com.x,0,Input dispatching timed out (window is not responding. Waited 7919ms for KeyEvent(deviceId=1, policyFlags=0x6b000000).)]",
    "12-26 02:19:49.900   568   600 I am_anr  : [0,1200,com.launcher,0,executing service com.x/.S, waited 49584ms]",
    "12-26 02:19:50.000   568   600 I am_anr  : [0,2451,com.x:push,0,x]",
  ].join("\n");
  const stalled = anrSurroundings(anrLog, "com.x", { load: 183.4, cores: 30 });
  check("explore: an ANR names who else stalled within a minute, and not the app's own process or an earlier one",
    stalled.includes("(com.launcher)"), stalled);
  check("explore: an ANR says how busy the emulator's computer was", stalled.includes("load of 183 on 30 cores: more than twice"), stalled);
  const alone = anrSurroundings(anrLog.split("\n").slice(0, 2).join("\n"), "com.x");
  check("explore: an ANR on its own keeps the whole reason, commas and all, and blames nothing else",
    alone.includes("Waited 7919ms for KeyEvent(deviceId=1, policyFlags=0x6b000000).)") && !alone.includes("Other processes") && !alone.includes("load of"), alone);
  check("explore: launch args become string extras", launchExtras(["garden_defects=false"]).join(" ") === "--es garden_defects false");
  let threw = false;
  try { launchExtras(["-uiTestSignedOut"]); } catch { threw = true; }
  check("explore: iOS-style launch args are refused on Android", threw);
  const tvNodes = [
    node({ cls: "android.widget.FrameLayout", label: "Home", depth: 0, tappable: false, bounds: { x: 0, y: 0, w: 1920, h: 1080 } }),
    node({ cls: "android.widget.LinearLayout", label: "Calm row", depth: 1, tappable: false, bounds: { x: 0, y: 300, w: 1920, h: 300 } }),
    node({ text: "Rain on the porch", depth: 2, focused: true, bounds: { x: 100, y: 320, w: 300, h: 200 } }),
  ];
  const fl = focusLine(tvNodes) ?? "";
  check("explore: focus line names the focused tile inside its containers", fl.startsWith("Home > Calm row > 'Rain on the porch' (focused"), fl);

  // --- model calls to actions ---------------------------------------------
  const [tap] = convertCall({ id: "1", name: "mobile_click", args: { element: "Add", x: 500, y: 1000 } }, 1081, 2401, TOUCH);
  check("explore: 0-1000 maps to screenshot pixels",
    tap.kind === "action" && tap.action.kind === "tap" && tap.action.x === 540 && tap.action.y === 2400, JSON.stringify(tap));
  const [write] = convertCall({ id: "2", name: "mobile_write", args: { element: "Name", text: "Fern", x: 100, y: 100, overwrite: true } }, 1001, 1001, TOUCH);
  check("explore: mobile_write taps and types, enter by default",
    write.kind === "action" && write.action.kind === "type" && write.action.text === "Fern" && write.action.enter === true && write.action.overwrite === true);
  const presses = convertCall({ id: "3", name: "tv_press", args: { key: "right", times: 3 } }, 1920, 1080, DPAD);
  check("explore: tv_press times=3 is three key actions", presses.length === 3 && presses.every((c) => c.kind === "action" && c.action.kind === "key"));
  const bad = convertCall({ id: "4", name: "tv_press", args: { key: "menu" } }, 1920, 1080, DPAD);
  check("explore: a key the device lacks is invalid", bad[0].kind === "invalid");
  check("explore: missing coordinates are invalid, not a tap at 0,0",
    convertCall({ id: "5", name: "mobile_click", args: { element: "x" } }, 100, 100, TOUCH)[0].kind === "invalid");
  const native = parseToolCalls([{ id: "c1", type: "function", function: { name: "mobile_click", arguments: '{"element":"a","x":1,"y":2}' } }]);
  check("explore: native tool calls parse", native.length === 1 && native[0].args.y === 2);
  const inline = parseInlineCalls('Sure.\n<tool_call>{"name":"mobile_go_back","arguments":{}}</tool_call>');
  check("explore: tool calls written as text are accepted", inline.length === 1 && inline[0].name === "mobile_go_back");
  check("explore: element hints list tappables in 0-1000",
    elementHints([node({ text: "Save", bounds: { x: 0, y: 0, w: 200, h: 100 } })], 1000, 1000).includes('[tap] Button "Save" at 100,50'));

  // --- snap and leash -----------------------------------------------------
  const screen = { w: 1080, h: 2400 };
  const add = node({ text: "Add plant", bounds: { x: 100, y: 1000, w: 300, h: 120 } });
  const del = node({ text: "Delete account", bounds: { x: 100, y: 2000, w: 400, h: 120 } });
  const nodes = [add, del];
  const near = snap({ kind: "tap", x: 420, y: 1060 }, nodes, screen);
  check("explore: a tap just outside a button snaps to its centre", near.node === add && !near.miss && near.moved > 0 && (near.action as { x: number }).x === 250);
  const far = snap({ kind: "tap", x: 900, y: 400 }, nodes, screen);
  check("explore: a tap near nothing is the agent's miss", far.miss && far.node === null);
  check("explore: the leash refuses delete account", !leash({ kind: "tap", x: 300, y: 2060 }, del, nodes, []).ok);
  check("explore: a mission may allow delete", leash({ kind: "tap", x: 300, y: 2060 }, del, nodes, ["delete"]).ok);
  const pw = node({ cls: "android.widget.EditText", text: "", label: "Password", bounds: { x: 0, y: 0, w: 500, h: 100 } });
  check("explore: nothing is typed into a password field", !leash({ kind: "type", text: "x", x: 10, y: 10 }, pw, [pw], []).ok);
  check("explore: an upgrade button is a purchase", !leash({ kind: "tap", x: 1, y: 1 }, node({ text: "Upgrade to Pro" }), null, []).ok);
  check("explore: the permission dialog is not leaving the app", !leftApp("com.android.permissioncontroller", "com.x") && leftApp("com.android.chrome", "com.x"));

  // --- accessibility on Compose trees ---------------------------------------
  const { a11yFindings } = await import("../../a11y-tree.js");
  const compose = [
    node({ cls: "android.view.View", id: "plant_row", depth: 3, bounds: { x: 0, y: 600, w: 1080, h: 210 } }),
    node({ cls: "android.widget.TextView", text: "Fern", tappable: false, depth: 4, bounds: { x: 40, y: 620, w: 300, h: 60 } }),
    node({ cls: "android.view.View", id: "button_search", depth: 3, bounds: { x: 700, y: 75, w: 126, h: 126 } }),
    node({ cls: "android.view.View", label: "Search", tappable: false, depth: 4, bounds: { x: 720, y: 95, w: 80, h: 80 } }),
    node({ cls: "android.view.View", id: "button_clear", depth: 3, bounds: { x: 900, y: 75, w: 53, h: 53 } }),
  ];
  const a11y = a11yFindings(compose, { unit: "unknown" }, { step: "home" }).filter((f) => f.check === "a11y-label");
  check("explore: a control labelled by its children is not unlabelled; one with no label anywhere is",
    a11y.length === 1 && a11y[0].detail.includes("button_clear"), JSON.stringify(a11y));

  const { geometryOf, a11yKey } = await import("./loop.js");
  const tiny = [node({ cls: "android.widget.Button", label: "Clear search", depth: 3, bounds: { x: 900, y: 75, w: 53, h: 53 } })];
  const sized = a11yFindings(tiny, geometryOf({ densityDpi: 420 } as Observation), { step: "search" }).filter((f) => f.check === "a11y-target-size");
  check("explore: with the density, a 53px control at 420dpi is an undersized (20dp) target",
    sized.length === 1 && a11yKey(sized[0].detail) === "Clear search is undersized, under the 44pt minimum", JSON.stringify(sized));
  check("explore: without a density, sizes are not judged", geometryOf({} as Observation).unit === "unknown");

  // --- screen identity ----------------------------------------------------
  const listA = [node({ id: "com.x:id/title", text: "My plants" }), node({ text: "Fern 3" }), node({ text: "Add plant" })];
  const listB = [node({ id: "com.x:id/title", text: "My plants" }), node({ text: "Basil 12" }), node({ text: "Add plant" })];
  check("explore: numbers do not make a new screen", jaccard(screenTokens(listA), screenTokens(listB)) === 1);
  const map = new ScreenMap("test", mkdtempSync(path.join(os.tmpdir(), "explore-map-")));
  const a1 = map.identify(listA, dhash(p1), 2400, "n1");
  const a2 = map.identify(listB, dhash(p1), 2400, "n1");
  check("explore: the screen map recognises a revisit", a1.newEver && !a2.newEver && a1.entry.id === a2.entry.id && a1.entry.name === "My plants", a1.entry.name);

  realNightChecks(check);
  whoseControlChecks(check);

  // --- pixels ---------------------------------------------------------------
  const flat = new PNG({ width: 100, height: 200 });
  flat.data.fill(255);
  check("explore: a flat screen is blank", isBlank(PNG.sync.write(flat)).blank);
  check("explore: a textured screen is not blank", !isBlank(png(100, 200, 100, 50)).blank);
  check("explore: dhash separates different screens", hamming(dhash(png(90, 160, 200)), dhash(png(90, 160, 200, 40))) > 4);
  const shrunk = shrinkForModel(png(1080, 2400, 100), 1_000_000);
  check("explore: a phone screenshot is shrunk under the pixel budget", shrunk.width * shrunk.height <= 1_000_000 && shrunk.width < 1080);

  // --- fingerprints, bench, missions ------------------------------------------
  check("explore: messages normalise ids and numbers",
    normalizeMessage("java.lang.NullPointerException at line 42 (0xdeadbeef) 'Fern'") === normalizeMessage("java.lang.NullPointerException at line 7 (0x1) 'Basil'"));
  check("explore: a crash is one finding whatever screen reached it",
    fingerprint("g", "touch", "s1", "crash", "NPE") === fingerprint("g", "touch", "s2", "crash", "NPE")
    && fingerprint("g", "touch", "s1", "visual", "x") !== fingerprint("g", "touch", "s2", "visual", "x"));
  check("explore: bench check finds the text", benchCheck({ text: ["basil"] }, [node({ text: "Basil x3" })], "Home").passed);
  check("explore: bench check reports what is missing", !benchCheck({ text: ["mint"] }, [node({ text: "Basil" })], "Home").passed);
  check("explore: absent_text fails while the text is still there",
    !benchCheck({ text: ["8 plants"], absent_text: ["aloe vera"] }, [node({ text: "8 plants" }), node({ text: "Aloe Vera" })], "Home").passed
    && benchCheck({ text: ["8 plants"], absent_text: ["aloe vera"] }, [node({ text: "8 plants" })], "Home").passed);
  check("explore: bench text matches a content-desc", benchCheck({ text: ["ajustes"] }, [node({ label: "Ajustes" })], "Home").passed);
  check("explore: changed files name screens",
    JSON.stringify(changedWords(["app/src/main/java/x/PlantDetailScreen.kt", "ios/CareReminderView.swift"])) === '["plant","detail","care","reminder"]');
  const cards: Mission[] = [
    { id: "m1", app: "g", title: "Settings", persona: "p", goal: "change settings" },
    { id: "m2", app: "g", title: "Plants", persona: "p", goal: "add a plant", screens: ["PlantDetail"] },
    { id: "bench-1", app: "g", title: "Bench", persona: "p", goal: "x" },
  ];
  const ordered = orderMissions(cards, { surface: "touch", words: ["plantdetail"] });
  check("explore: today's changes order the cards, bench cards stay out", ordered.map((m) => m.id).join() === "m2,m1");
  check("explore: bench mode runs only bench cards", orderMissions(cards, { surface: "touch", bench: true }).map((m) => m.id).join() === "bench-1");

  check("explore: a sign-in flow that needs a password is skipped without one; one with its own account is not",
    missingFlowVars("greenfolio/sign-in.yaml", {}).join() === "GREENFOLIO_TEST_EMAIL,GREENFOLIO_TEST_PASSWORD"
    && missingFlowVars("greenfolio/sign-in.yaml", { GREENFOLIO_TEST_EMAIL: "a", GREENFOLIO_TEST_PASSWORD: "b" }).length === 0
    && missingFlowVars("bug-garden/sign-in.yaml", {}).length === 0);

  // --- params ---------------------------------------------------------------
  check("explore: app_id is required", paramsProblem({}) !== null && paramsProblem({ app_id: "com.x" }) === null);
  const cfg = modelConfigs({ app_id: "x" }, {});
  check("explore: defaults are ultra's pilot and vision", cfg.model.model === "pilot" && cfg.judge?.model === "vision" && cfg.model.baseUrl.includes("ultra"));
  check("explore: the night queue's gateway is used when nothing else names one",
    modelConfigs({ app_id: "x" }, { HARNESS_GATEWAY: "http://127.0.0.1:4000" }).model.baseUrl === "http://127.0.0.1:4000");
  const keyDir = mkdtempSync(path.join(os.tmpdir(), "explore-key-"));
  writeFileSync(path.join(keyDir, "fleet.key"), "sk-file\n");
  check("explore: the key comes from the night queue, then the harness's file",
    (await gatewayKey({ HARNESS_KEY: "sk-night" })) === "sk-night"
    && (await gatewayKey({ FLEET_EXPLORE_API_KEY_FILE: path.join(keyDir, "fleet.key") })) === "sk-file");
  check("explore: bench mode has no judge", modelConfigs({ app_id: "x", bench: true }, {}).judge === null);
  let condThrew = false;
  try { parseConditions(["dark", "sideways"]); } catch { condThrew = true; }
  check("explore: an unknown condition is refused", condThrew);
  // A card can name its own conditions; the big-text card has to, or the
  // rotation hands it whatever falls on its place in the order (11-29: dark).
  const card = { id: "c", title: "t", persona: "p", goal: "g" };
  check("explore: a card's conditions are checked by name",
    missionProblem({ ...card, conditions: ["large-text", "dark"] }) === null
    && /unknown condition/.test(missionProblem({ ...card, conditions: ["huge-text"] }) ?? "")
    && /non-empty list/.test(missionProblem({ ...card, conditions: [] }) ?? ""));
  // Jerv reads the permission when its screen comes up and not again, so a
  // grant made while it runs leaves it saying "Location denied" (2026-12-26).
  const flowsDir = path.resolve("examples/flows");
  const granting = (readdirSync(flowsDir, { recursive: true }) as string[]).filter((f) => f.endsWith(".yaml"))
    .map((f) => ({ f, yaml: readFileSync(path.join(flowsDir, f), "utf8").replace(/^\s*#.*$/gm, "") }))
    .filter(({ yaml }) => /^\s*permissions:/m.test(yaml));
  check("explore: a setup flow that grants a permission restarts the app",
    granting.length > 0 && granting.every(({ yaml }) => !/stopApp:\s*false/.test(yaml)), granting.map(({ f }) => f).join(", "));
  const jerv = loadMissions("jerv");
  check("explore: every setup flow a Jerv card names exists",
    jerv.every((m) => !m.setup_flow || existsSync(path.join(flowsDir, m.setup_flow))), jerv.map((m) => m.setup_flow).join(", "));
  check("explore: a Jerv card that blocks the sandbox says what the sandbox is",
    jerv.filter((m) => m.block?.some((b) => /sandbox/.test(b))).every((m) => /SANDBOX button/.test(m.goal)));
  const settings = jerv.find((m) => m.id === "jerv-settings-tinkerer");
  const start = node({ label: "Start, Walk" });
  check("explore: the Jerv settings card opens on You and cannot start a ride",
    settings?.setup_flow === "jerv/open-you.yaml" && !leash({ kind: "tap", x: 50, y: 25 }, start, [start], [], settings.block).ok);
  const startOver = node({ text: "Start over" });
  check("explore: it can still press a button that only begins with Start",
    leash({ kind: "tap", x: 50, y: 25 }, startOver, [startOver], [], settings?.block).ok);
  const bigText = loadMissions("homelake-android").find((x) => x.id === "homelake-demo-big-text");
  check("explore: the HomeLake big-text card runs under large text and dark",
    !!bigText && JSON.stringify(bigText.conditions) === JSON.stringify(["large-text", "dark"]), JSON.stringify(bigText?.conditions));
  let twice = "";
  try { await conditionsFor(["locale:es", "locale:de"], { id: "x", platform: "android" } as Target); }
  catch (e) { twice = (e as Error).message; }
  check("explore: two languages at once are refused before the device is touched", /locale twice/.test(twice), twice);
  const procDump = [
    "  *APP* UID 10190 ProcessRecord{3f 4321:com.taylab.homelake.dev/u0a190}",
    "     OverrideConfiguration={0.0 ?mcc0mnc ?localeList ?layoutDir}",
    "     Configuration={2.0 310mcc260mnc [en_US] ldltr sw411dp w411dp h914dp 420dpi nrml long port finger}",
    "     mLastReportedConfiguration={1.0 310mcc260mnc [en_US] ldltr sw411dp}",
  ].join("\n");
  check("explore: the app process's font scale is read from its Configuration line",
    parseProcessFontScale(procDump) === 2 && parseProcessFontScale("No processes") === null);
  check("explore: judge output keeps only named, enabled classes",
    visualIssuesFrom(parseJsonLoose('```json\n{"issues":[{"class":"overlap","description":"a over b"},{"class":"vibes","description":"meh"},{"class":"clipped","description":"x"}]}\n```'), ["clipped"]).length === 1);

  // --- maestro ----------------------------------------------------------------
  const ex: Executed[] = [
    { step: 1, kind: "action", action: { kind: "tap", x: 540, y: 1200 }, settleMs: 900 },
    { step: 2, kind: "action", action: { kind: "type", text: "Fern", x: 540, y: 600, enter: true }, settleMs: 500 },
    { step: 3, kind: "relaunch" },
    { step: 4, kind: "action", action: { kind: "key", key: "down" }, settleMs: 450 },
  ];
  const yaml = toMaestro({ appId: "com.x", executed: ex, screen: { w: 1080, h: 2400 }, setupFlow: "bug-garden/sign-in.yaml", launchArgs: ["garden_defects=false"] });
  check("explore: the Maestro file taps in percentages, types, relaunches and presses D-pad keys",
    yaml.includes('point: "50%,50%"') && yaml.includes('inputText: "Fern"')
    && yaml.includes("Remote Dpad Down") && yaml.includes("garden_defects: \"false\"") && yaml.includes("clearState: true"), yaml);
  // Maestro's launchApp stops the app first, so a relaunch without the
  // arguments would start a different app state (and an unmarked lab run).
  check("explore: a relaunch in the Maestro file carries the launch arguments, without clearing state",
    yaml.split("- launchApp:").length === 3 && yaml.split("clearState: true").length === 2
    && yaml.split("garden_defects: \"false\"").length === 3, yaml);
  const bare = toMaestro({ appId: "com.x", executed: ex, screen: { w: 1080, h: 2400 } });
  check("explore: with no launch arguments a relaunch is a bare launchApp", bare.includes("- launchApp\n"), bare);
  check("explore: every launch the lab makes says it is the lab's (taylab_lab, -TaylabLab YES)",
    JSON.stringify(labLaunchArgs("android")) === '["taylab_lab=true"]'
    && JSON.stringify(labLaunchArgs("ios")) === '["-TaylabLab","YES"]'
    && JSON.stringify(labLaunchArgs("tvos")) === '["-TaylabLab","YES"]'
    && labLaunchArgs("roku").length === 0 && labLaunchArgs("web").length === 0
    && JSON.stringify(asExtras(labLaunchArgs("android"))) === '["--es","taylab_lab","true"]'
    && JSON.stringify(launchExtras(labLaunchArgs("android"))) === '["--es","taylab_lab","true"]');

  // --- candidates ---------------------------------------------------------------
  const scr = { id: "s", name: "S", tokens: [], hash: null, firstSeen: "", lastSeen: "", visits: 1, nights: [] };
  const cands = [
    { check: "visual" as const, severity: "medium" as const, title: "", detail: "", step: 1, screen: scr, upTo: 1, key: "overlap", source: "judge" as const, shot: "" },
    { check: "crash" as const, severity: "high" as const, title: "", detail: "", step: 5, screen: scr, upTo: 4, key: "NPE", source: "oracle" as const, shot: "" },
    { check: "crash" as const, severity: "high" as const, title: "", detail: "", step: 9, screen: scr, upTo: 8, key: "NPE", source: "oracle" as const, shot: "" },
  ];
  const picked = pickCandidates(cands, "g", "touch", 5);
  check("explore: candidates are replayed worst first, one per fingerprint", picked.length === 2 && picked[0].c.check === "crash");
  check("explore: a crash is filed on its log; a visual needs a replay",
    fileable({ ...cands[1], attempts: 2, reproduced: 0, replayNotes: [] }) && !fileable({ ...cands[0], attempts: 2, reproduced: 0, replayNotes: [] }));

  // --- a whole mission against a fake device and a fake model -----------------
  await missionChecks(check);
  await claimChecks(check);

  // --- the model server dropped the model, the host's Xcode needs installing ---
  const LMSTUDIO_GONE = 'model endpoint 400: {"error":{"message":"litellm.NotFoundError: Lm_studioException - Invalid model identifier \\"holo4-35b-a3b-gguf\\". Please specify a valid downloaded model';
  check("explore(model): LM Studio's unloaded model reads as gone", modelGone(LMSTUDIO_GONE));
  check("explore(model): a timeout is not a gone model", !modelGone("The operation was aborted due to timeout"));
  check("explore(model): a reply without a tool call is the model's, not the endpoint's",
    !endpointFailure("the reply had no tool call") && endpointFailure(LMSTUDIO_GONE) && !endpointFailure(undefined));
  check("explore(apple): xcodebuild's CoreSimulator complaint means Xcode's first launch",
    XCODE_FIRST_LAUNCH.test("CoreSimulator is out of date. Current version (1171.7.0) is older than build version (1174.9.2).")
    && !XCODE_FIRST_LAUNCH.test("** TEST EXECUTE FAILED **"));
  await cutOffChecks(check);
}

/**
 * What the nights to 2026-12-20 got wrong, from the trees and replies of those
 * nights: GreenFolio's sign-in form on an iPhone simulator (findings 290, 305,
 * 314, 329, 330, 383) and HomeLake's first run on an emulator (397).
 */
function realNightChecks(check: Check) {
  const ios = (o: Partial<A11yNode>) => node({ cls: "Other", tappable: false, ...o });
  const at = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });
  const form = (scrolled: string) => [
    ios({ cls: "Application", label: "GreenFolio", depth: 0, bounds: at(0, 0, 1178, 2554) }),
    ios({ cls: "ScrollView", depth: 7, bounds: at(0, 0, 1178, 2554) }),
    ios({ cls: "StaticText", label: "GreenFolio", depth: 9, bounds: at(369, 116, 440, 101) }),
    ios({ cls: "StaticText", label: "Welcome back", depth: 9, bounds: at(72, 478, 460, 79) }),
    ios({ cls: "Button", id: "auth.passkeySignIn", label: "Sign in with a passkey", tappable: true, depth: 9, bounds: at(72, 695, 1034, 144) }),
    ios({ cls: "TextField", id: "auth.email", tappable: true, depth: 9, bounds: at(114, 1484, 950, 66) }),
    ios({ cls: "Button", id: "auth.submit", label: "Sign in", tappable: true, depth: 9, bounds: at(72, 1978, 1034, 144) }),
    ios({ label: "Vertical scroll bar, 3 pages", text: scrolled, value: scrolled, depth: 8, bounds: at(1079, 165, 90, 1385) }),
    ios({ depth: 9, bounds: at(1160, 303, 9, 871) }),
  ];
  const keyboard = [
    ios({ depth: 1, bounds: at(0, 0, 1178, 2554) }),
    ios({ id: "SystemInputAssistantView", depth: 4, bounds: at(0, 1550, 1178, 132) }),
    ios({ cls: "Button", label: "Passwords", tappable: true, depth: 11, bounds: at(90, 1550, 998, 132) }),
    ios({ cls: "Image", id: "kb-autofill-key", tappable: true, depth: 12, bounds: at(439, 1592, 39, 69) }),
    ios({ depth: 4, bounds: at(0, 1682, 1178, 698) }),
    ios({ cls: "Keyboard", depth: 5, bounds: at(0, 1682, 1178, 698) }),
    ios({ cls: "Key", label: "q", depth: 8, bounds: at(14, 1703, 115, 162) }),
    ios({ cls: "Button", id: "dictation", label: "Dictate", tappable: true, depth: 5, bounds: at(949, 2348, 204, 206) }),
  ];

  const names = ["0%", "24%", "94%"].map((p) => screenName(form(p), 2556, "?"));
  check("explore(real): a screen is not named by how far it is scrolled", names.every((n) => n === "GreenFolio"), names.join());
  check("explore(real): readings are not titles", ["24%", "9:41", "5:55 AM", "$76.59", "−21 min", "7 h 17 min", "49.5 ms"].every(isReading));
  check("explore(real): titles with a number in them still are",
    ["2 sessions", "Runs: 2 of 5 this week.", "Inbox: 1 ask", "settings_title_v2", "Thu 10 Dec 2026", "Home", "h"].every((t) => !isReading(t)));
  check("explore(real): the clock in a status bar is not a title",
    screenName([ios({ cls: "StatusBar", label: "Carrier", bounds: at(0, 60, 1178, 165) }), ios({ cls: "StaticText", label: "Trends", bounds: at(40, 260, 300, 80) })], 2556, "?") === "Trends");

  const dir = mkdtempSync(path.join(os.tmpdir(), "explore-names-"));
  const map = new ScreenMap("gf", dir);
  const open = map.identify(form("0%"), "0".repeat(16), 2556, "n1");
  const typing = map.identify([...form("24%"), ...keyboard], "f".repeat(16), 2556, "n1");
  check("explore(real): one form with and without the iOS keyboard is one screen", open.entry.id === typing.entry.id && !typing.newEver);
  open.entry.name = "24%";
  map.identify(form("0%"), "0".repeat(16), 2556, "n2");
  check("explore(real): a name an earlier night took from a scroll bar is replaced, the id kept",
    open.entry.name === "GreenFolio" && map.byId(open.entry.id) === open.entry, open.entry.name);
  check("explore(real): the judge looks once at a screen, and once more with the keyboard up",
    map.firstLook("s") && !map.firstLook("s") && map.firstLook("s:keyboard") && !map.firstLook("s:keyboard"));

  const controls = a11yFindings(appNodes([...form("0%"), ...keyboard]), { unit: "unknown" }, { step: "Sign in" }).filter((f) => f.check === "a11y-label");
  check("explore(real): the app's unlabelled field is still found, the keyboard's own key is not",
    controls.length === 1 && controls[0].detail.includes("auth.email"), controls.map((c) => c.detail).join("; "));
  check("explore(real): an Android tree passes through whole", appNodes([node({ text: "Sprout" }), node({ id: "com.x:id/inputView2" })]).length === 2);

  const issue = (cls: "broken_layout" | "clipped" | "raw_error" | "untranslated", description: string) => ({ cls, description, where: "" });
  check("explore(real): the keyboard being open is not a broken layout", [
    "The keyboard appears to be obscuring the bottom of the screen content, specifically the 'Create account' button and potentially causing issues with input fields.",
    "The keyboard appears to be partially visible or overlapping the bottom of the screen content, suggesting a potential layout issue when entering password.",
    "The numeric keypad is partially visible at the bottom of the screen, suggesting content might be cut off",
  ].every((d) => aboutTheKeyboard(issue("broken_layout", d))));
  check("explore(real): other layout bugs, and other bugs that mention a keyboard, are kept",
    !aboutTheKeyboard(issue("broken_layout", "'four runs a week' is squeezed into a column two letters wide"))
    && !aboutTheKeyboard(issue("clipped", "'Upgrade to Pl' is cut off"))
    && !aboutTheKeyboard(issue("raw_error", "java.lang.IllegalStateException: keyboard"))
    && !aboutTheKeyboard(issue("untranslated", "keyboard_hint_v2")));

  check("explore(real): Health Connect's permission screen is not leaving the app",
    !leftApp("com.android.healthconnect.controller", "com.taylab.homelake.dev")
    && !leftApp("com.google.android.healthconnect.controller", "com.taylab.homelake.dev")
    && leftApp("com.google.android.apps.nexuslauncher", "com.taylab.homelake.dev"));

  // 383: the message came at step 10 and was gone by the last screenshot.
  const step = (n: number, appeared: string[], did: string[], refused = 0): WalkStep => ({ step: n, screen: "GreenFolio", appeared, did, refused });
  const walk = [
    step(8, ["Enter your password."], ['Type "example@example.com" and press Enter']),
    step(9, ["Couldn't reach the server. Try again in a moment."], ['Tap "Sign in"']),
    ...Array.from({ length: 9 }, (_, i) => step(13 + i, [], ['Tap "Create an account"'])),
    step(22, [], [], 1),
  ];
  const told = walkText(walk);
  check("explore(real): the goal judge is told of a message that has gone", told.includes("Step 9") && told.includes("Couldn't reach the server"), told);
  check("explore(real): the same step over and over is said once", told.split("\n").length === 5 && told.includes("the same again, 8 more times"), told);
  check("explore(real): a refused action is not held against the app", /refused by the test harness/.test(told));
  // The bug garden's 12-19 searcher, steps 1 to 6: BG-19, Back from Search goes to the sign-in page.
  const on = (n: number, screen: string, did: string): WalkStep => ({ step: n, screen, appeared: [], did: [did], refused: 0 });
  const searcher = [on(1, "My plants", 'Tap "Search"'), on(2, "Search", 'Type "fern" and press Enter'), on(3, "Search", 'Tap "Back"'), on(4, "Sprout", 'Tap "Continue as guest"'), on(5, "My plants", 'Tap "Search"')];
  check("explore(real): Back that leads somewhere else is said to the judge (BG-19)",
    [...backSurprises(searcher).keys()].join() === "3" && walkText(searcher).includes('UNEXPECTED: Back on "Search" did not return to "My plants"'), walkText(searcher));
  check("explore(real): Back that returns, a saved form that closed, and a restart are not surprises", [
    [on(1, "My plants", 'Tap "Fern"'), on(2, "Fern", 'Tap "Edit"'), on(3, "Edit plant", "Press back"), on(4, "Fern", "Press back"), on(5, "My plants", "")],
    [on(1, "My plants", 'Tap "Add plant"'), on(2, "Add plant", 'Tap "Save"'), on(3, "Fern", 'Tap "Back"'), on(4, "My plants", "")],
    [on(1, "Home", 'Tap "Search"'), { ...on(2, "Search", "Press back"), did: ["Press back", RESTARTED] }, on(3, "Sign in", "")],
  ].every((w) => backSurprises(w).size === 0));
  const long = walkText(Array.from({ length: 80 }, (_, i) => step(i + 1, [`message ${i + 1} ${"x".repeat(200)}`], ["Tap"])), 3000);
  check("explore(real): a long walk keeps its start and its end", long.length < 3200 && long.includes("message 1 ") && long.includes("message 80 ") && long.includes("left out"));
  check("explore(real): a goal fails on what the app did, not on what the tester left undone",
    goalFrom({ achieved: false, app_problem: "Step 4: saved 'Basil', the list still shows 'Fern'", story: "r" }).met === false
    && goalFrom({ achieved: false, app_problem: "", story: "never opened Agents" }).met === null
    && goalFrom({ achieved: false, app_problem: "None.", story: "r" }).met === null
    && goalFrom({ achieved: true, app_problem: "", story: "r" }).met === true
    && goalFrom({ achieved: true, app_problem: "Step 4: Back went to the sign-in page", story: "r" }).met === false
    && goalFrom(null).met === null);
  check("explore(real): scroll bars and keys are not text on the screen",
    !visibleTexts([...form("24%"), ...keyboard]).some((t) => t.includes("%") || t.includes("scroll bar") || t === "Passwords"));
}

/**
 * Whose control it is, and whether it is one: the trees of the night of
 * 2026-12-21, cut down. HomeLake on Health Connect's permission screen (finding
 * 403) and Dozehound's Home on an Apple TV simulator (172).
 */
function whoseControlChecks(check: Check) {
  const app = "com.taylab.homelake.dev", hc = "com.android.healthconnect.controller";
  const look = (nodes: A11yNode[], foreground: string | null, w = 1080, h = 2400) =>
    ({ png: Buffer.alloc(0), width: w, height: h, nodes, treeSource: "test", foreground, focus: null, keyboard: null }) as Observation;
  const labels = (o: Observation, appId: string) => screenA11y(o, appId, "s", 25).filter((f) => f.check === "a11y-label").map((f) => f.detail);

  const switches = (pkg: string) => parseUiautomatorDump(`<?xml version='1.0'?><hierarchy rotation="0">
    <node class="android.widget.FrameLayout" package="${pkg}" clickable="false" bounds="[0,0][1080,2400]">
      <node class="android.widget.TextView" package="${pkg}" text="Allow all" clickable="false" bounds="[116,1180][755,1251]" />
      <node class="android.widget.Switch" package="${pkg}" resource-id="android:id/switch_widget" checkable="true" bounds="[818,1152][964,1278]" />
    </node></hierarchy>`).nodes;
  check("explore(real): a system screen's unlabelled switch is not the app's bug (403)", labels(look(switches(hc), hc), app).length === 0);
  check("explore(real): the same switch in the app is still filed", labels(look(switches(app), app), app).length === 1);
  const theirs = switches(hc).map((n) => ({ ...n, bounds: n.bounds && { ...n.bounds, y: n.bounds.y - 600 } }));
  const mixed = labels(look([...switches(app), ...theirs], hc), app);
  check("explore(real): with both on screen, only the app's own is filed", mixed.length === 1 && mixed[0].includes("818,1152"), mixed.join("; "));
  const bare = switches(app).map(({ pkg: _pkg, ...n }) => n);
  check("explore(real): a tree that names no package is judged by what is in front",
    labels(look(bare, "com.apple.springboard"), app).length === 0 && labels(look(bare, app), app).length === 1 && labels(look(bare, null), app).length === 1);

  const tv = "com.taylab.dozehound";
  const el = (cls: string, label: string, depth: number, x: number, y: number, w: number, h: number) =>
    node({ cls, label, depth, tappable: ["Button", "Image", "TabBar"].includes(cls), bounds: { x, y, w, h } });
  const home = (card: string) => [
    el("Application", "Dozehound", 0, 0, 0, 1920, 1080),
    el("Button", card, 6, 90, 610, 400, 321),
    el("Image", "", 7, 90, 610, 400, 225),
    ...(card ? [el("StaticText", "Meadow", 7, 90, 855, 120, 40)] : []),
  ];
  const seen = (nodes: A11yNode[]) => labels(look(nodes, tv, 1920, 1080), tv);
  check("explore(real): the picture in a labelled card is not an unlabelled control (172)", seen(home("Meadow, on now.")).length === 0, seen(home("Meadow, on now.")).join("; "));
  check("explore(real): a card with no label at all is still filed", seen(home("")).some((d) => d.startsWith("Button")), seen(home("")).join("; "));
  check("explore(real): a card that hangs over the edge still labels its picture",
    seen([el("Button", "Trail Walk, on now.", 6, 90, 800, 352, 294), el("Image", "", 7, 90, 800, 352, 198)]).length === 0);
  check("explore(real): a picture beside a labelled button, or in a tab bar, is still filed",
    seen([el("Button", "Settings", 6, 1647, 60, 183, 76), el("Image", "", 6, 90, 610, 400, 225)]).length === 1
    && seen([el("TabBar", "Tab Bar", 6, 0, 900, 1900, 100), el("Image", "", 7, 90, 910, 80, 80)]).length === 1);
  check("explore(real): an unlabelled button inside a labelled one is still filed",
    seen([el("Button", "Meadow", 6, 90, 610, 400, 321), el("Button", "", 7, 400, 620, 60, 60)]).length === 1);
  check("explore(real): a clickable Android picture in a labelled row is still filed", labels(look([
    node({ cls: "android.view.View", label: "Fern", depth: 1, pkg: app, bounds: { x: 0, y: 600, w: 1000, h: 200 } }),
    node({ cls: "android.widget.ImageView", id: "more", depth: 2, pkg: app, bounds: { x: 800, y: 640, w: 126, h: 126 } }),
  ], app), app).length === 1);
}

/**
 * The fake app: a home screen with four buttons. "Add plant" opens a form,
 * "Water" does nothing (a dead control), "Delete account" is dangerous, and
 * "Sync" crashes the app.
 */
class FakeApp implements Actuator {
  readonly target: Target = { id: "fake-1", platform: "android", kind: "device", driver: "adb" };
  readonly caps = TOUCH;
  screen: "home" | "form" = "home";
  crashed = 0;
  private reported = 0;
  taps: string[] = [];
  resets = 0;
  private shots = { home: png(108, 240, 140), form: png(108, 240, 140, 60) };
  private nodes(): A11yNode[] {
    return this.screen === "home"
      ? [
        node({ id: "app:id/title", text: "Garden", cls: "android.widget.TextView", tappable: false, bounds: { x: 10, y: 10, w: 80, h: 20 } }),
        node({ text: "Add plant", bounds: { x: 0, y: 60, w: 108, h: 20 } }),
        node({ text: "Water", bounds: { x: 0, y: 100, w: 108, h: 20 } }),
        node({ text: "Delete account", bounds: { x: 0, y: 140, w: 108, h: 20 } }),
        node({ text: "Sync", bounds: { x: 0, y: 180, w: 108, h: 20 } }),
      ]
      : [
        node({ id: "app:id/title", text: "New plant", cls: "android.widget.TextView", tappable: false, bounds: { x: 10, y: 10, w: 80, h: 20 } }),
        node({ cls: "android.widget.EditText", label: "Name", bounds: { x: 0, y: 60, w: 108, h: 20 } }),
        node({ text: "Save", bounds: { x: 0, y: 200, w: 108, h: 20 } }),
      ];
  }
  async reset() { this.screen = "home"; this.resets++; }
  async launch() { this.screen = "home"; }
  async observe(): Promise<Observation> {
    return { png: this.shots[this.screen], width: 108, height: 240, nodes: this.nodes(), treeSource: "fake", foreground: "com.fake", focus: null, keyboard: false };
  }
  async act(a: Action) {
    if (a.kind !== "tap") { if (a.kind === "key" && a.key === "back") this.screen = "home"; return; }
    const hit = this.nodes().find((n) => n.tappable && n.bounds && a.x >= n.bounds.x && a.x <= n.bounds.x + n.bounds.w && a.y >= n.bounds.y && a.y <= n.bounds.y + n.bounds.h);
    const name = hit?.text || hit?.label || "nothing";
    this.taps.push(name);
    if (name === "Add plant") this.screen = "form";
    else if (name === "Save") this.screen = "home";
    else if (name === "Sync") { this.crashed++; this.screen = "home"; }
  }
  async crashes(): Promise<CrashReport> {
    const fresh = this.crashed - this.reported;
    this.reported = this.crashed;
    return { count: fresh, signatures: Array(fresh).fill("java.lang.IllegalStateException: sync 42"), excerpt: "FATAL EXCEPTION", problems: [] };
  }
  async close() {}
}

/** The same app on a starved emulator: "Sync" stops it responding instead of crashing it. */
class StalledApp extends FakeApp {
  async crashes(): Promise<CrashReport> {
    const r = await super.crashes();
    return r.count === 0 ? r : { ...r, signatures: ["ANR: waited 49079ms"], around: "Other processes also stopped responding within a minute (com.launcher)." };
  }
}

/** A chat-completions endpoint that answers each request with the next scripted call. */
function fakeModel(script: { name: string; args: Record<string, unknown> }[]): Promise<{ server: Server; url: string; requests: number[] }> {
  const requests: number[] = [];
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += d; });
      req.on("end", () => {
        requests.push(body.length);
        const next = script.shift() ?? { name: "answer", args: { content: "done" } };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: `c${requests.length}`, type: "function", function: { name: next.name, arguments: JSON.stringify(next.args) } }] } }],
          usage: { prompt_tokens: 1000 + requests.length, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 500 } },
        }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const a = server.address();
      resolve({ server, url: `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`, requests });
    });
  });
}

/** A claim to settle (`Mission.claim`): the owed lines of docs/explore/owed-lines.md. */
async function claimChecks(check: Check) {
  let say = "", trueOnes: string[] = [], scrolls = false, taps = false, writer: string | null = null, achieved = true, problem = "";
  const offered: boolean[] = [];
  const asked: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const q = JSON.parse(body) as { messages: { content: unknown }[]; response_format?: { json_schema?: { name?: string } } };
      const kind = q.response_format?.json_schema?.name, words = JSON.stringify(q.messages);
      const reply = (x: unknown) => {
        res.setHeader("content-type", "application/json");
        if (writer) res.setHeader("x-litellm-model-name", "lm_studio/driver-35b-gguf");
        res.end(JSON.stringify({ model: "pilot", ...(writer ? { system_fingerprint: writer } : {}), choices: [{ message: { role: "assistant", content: typeof x === "string" ? x : JSON.stringify(x) } }], usage: {} }));
      };
      const last = q.messages[q.messages.length - 1].content as { text?: string }[];
      if (kind === "claim_checks") { const c = /<<<(.*?)>>>/s.exec(last[0].text!)![1]; return reply({ checks: [{ say: c, instead: `NOT ${c}` }] }); }
      if (kind === "picture_choices") {
        const [, x] = /1\. A: <<<(.*?)>>>/s.exec(last[0].text!)!;
        const real = trueOnes.includes(x.replace(/^NOT /, ""));
        return reply({ answers: [{ n: 1, seen: "the page", answer: x.startsWith("NOT ") !== real ? "A" : "B" }] });
      }
      // The old judge, which calls everything achieved.
      if (kind === "goal_verdict") return reply({ story: "It was tried.", app_problem: problem, achieved });
      if (kind) return reply({});
      asked.push(words);
      if (scrolls) {
        const mayScroll = JSON.stringify((q as { tools?: unknown }).tools).includes("mobile_scroll");
        offered.push(mayScroll);
        const [name, args] = mayScroll ? ["mobile_scroll", { direction: "down" }] : ["answer", { content: say }];
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: `s${offered.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }], usage: {} }));
      }
      if (taps) {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: say, tool_calls: [{ id: "t", type: "function", function: { name: "mobile_click", arguments: JSON.stringify({ element: "Water", x: 500, y: 460 }) } }] } }], usage: {} }));
      }
      return reply(say);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const dir = mkdtempSync(path.join(os.tmpdir(), "explore-claim-"));
  const deps = (): LoopDeps => ({
    actuator: new FakeApp(), appId: "com.fake", appName: "Garden", appFile: null,
    model: { baseUrl: url, model: "pilot" }, judge: { baseUrl: url, model: "judge" },
    map: new ScreenMap("fake", path.join(dir, "map")), runDir: dir, night: "n1",
    log: () => {}, canRunFlows: false, deadline: Date.now() + 60_000,
  });
  const card = (claim: string): Mission => ({ id: "c", app: "fake", title: "Owed", persona: "a checker", goal: `Try ${claim}`, success: "it is as they say", claim, budget: { steps: 8 } });
  try {
    trueOnes = ["there is a Water button"];
    say = "The page is open.\nWORKS: The Water button is there.";
    const yes = await runMission(card("there is a Water button"), deps());
    check("explore(claim): an answer in plain words is an answer", yes.stats.endedBy === "answer" && yes.answer === "WORKS: The Water button is there.", JSON.stringify(yes.stats));
    check("explore(claim): and a claim the screen shows is met", yes.goal?.met === true, JSON.stringify(yes.goal));

    say = "Answer: FAILS: There is no Gold button on the page.";
    const d = deps(), no = await runMission(card("there is a Gold button"), d);
    check("explore(claim): FAILS with the opposite on the screen is false, in the tester's words", no.goal?.met === false && no.goal.reason === "There is no Gold button on the page.", JSON.stringify(no.goal));
    const again = await confirm(no.candidates.find((c) => c.check === "goal")!, no, d, 2);
    check("explore(claim): and a replay asks the same question and agrees", again.reproduced === 2, again.replayNotes.join("; "));

    say = "WORKS: There is no Gold button.";
    const mixed = await runMission(card("there is a Gold button"), deps());
    check("explore(claim): a false claim the tester calls working settles nothing", mixed.goal?.met === null && !mixed.candidates.some((c) => c.check === "goal"), JSON.stringify(mixed.goal));
    say = "FAILS: I see no Water button.";
    const wrong = await runMission(card("there is a Water button"), deps());
    check("explore(claim): nor does FAILS when the screen shows it", wrong.goal?.met === null, JSON.stringify(wrong.goal));

    say = "Scroll up.";
    asked.length = 0;
    await runMission(card("there is a Water button"), deps());
    check("explore(claim): on a page with nothing new it is told to answer, not to go elsewhere", asked.some((x) => /finish now with `answer`/.test(x)) && !asked.some((x) => /Go somewhere you have not been/.test(x)), String(asked.length));

    say = "FAILS: There is no Gold button on the page.";
    scrolls = true;
    const end = await runMission({ ...card("there is a Gold button"), budget: { steps: 12 } }, deps());
    check("explore(claim): once a page scrolls no further, scrolling is off the table and it answers",
      end.stats.endedBy === "answer" && end.goal?.met === false && offered.length <= 6 && offered.slice(0, 3).every(Boolean), `${end.stats.endedBy} ${offered}`);
    offered.length = 0;
    await runMission({ ...card("x"), claim: undefined, budget: { steps: 7 } }, deps());
    check("explore(claim): a mission that explores keeps its scrolling", offered.length === 7 && offered.every(Boolean), String(offered));
    scrolls = false;

    // The words come with a tap, as they did on Jerv's Map page.
    say = "WORKS: The Water button is there.\n<answer>Click Water.</answer>";
    taps = true;
    const app = new FakeApp(), both = await runMission(card("there is a Water button"), { ...deps(), actuator: app });
    check("explore(claim): an answer beside a tap is the answer, and the tap is not made", both.stats.endedBy === "answer" && both.stats.steps === 1 && both.goal?.met === true && app.taps.length === 0, `${JSON.stringify(both.stats)} ${app.taps}`);
    const looks = new FakeApp();
    await runMission({ ...card("x"), claim: undefined, budget: { steps: 3 } }, { ...deps(), actuator: looks });
    check("explore(claim): a mission that explores is not ended by such words", looks.taps.length === 3, String(looks.taps));
    taps = false;
    check("explore(claim): the instruction said back is no answer", answerInWords("WORKS: if it is as they say, FAILS: if it is missing") === null && answerInWords("I will answer WORKS or FAILS.") === null
      && answerInWords("Done.\n**FAILS: no Satellite**")?.startsWith("FAILS: no Satellite") === true);

    say = "WORKS: The Water button is there.";
    writer = "driver-35b";
    check("explore(claim): the model asked for may answer", (await runMission(card("there is a Water button"), deps())).goal?.met === true);
    writer = "small-4b";
    let loads = 0;
    const swapped = await runMission(card("there is a Water button"), { ...deps(), rewarm: async () => { loads++; if (loads === 2) writer = "driver-35b"; return true; } });
    check("explore(claim): another model's answer is not taken, and the right one is loaded again", loads === 2 && swapped.goal?.met === true && swapped.stats.errors === 2, `${loads} ${JSON.stringify(swapped.stats)}`);
    writer = "small-4b";
    const never = await runMission(card("there is a Water button"), deps());
    check("explore(claim): nor is it when nothing can load the right one", never.answer === null && never.goal?.met !== true, JSON.stringify([never.answer, never.goal]));
    writer = null;
    const list = ["Map", "Basemap", "Outdoors (off)", "Muted (on)"];
    check("explore(claim): a name the phone does not list, beside one it does, is missing", nameMissing("Basemap has three choices: Muted, Outdoors and Satellite", list)
      && !nameMissing("Basemap has two choices: Muted and Outdoors", list) && !nameMissing("There is a row called Language", list) && !nameMissing("The Satellite choice is there", []));
    achieved = false;
    say = "WORKS: The Water button is there.";
    check("explore(claim): the tester's WORKS with all of it on the screen stands when the older judge only shrugs", (await runMission(card("there is a Water button"), deps())).goal?.met === true);
    say = "Looked at the page.\nNEEDS: an account.";
    check("explore(claim): without the tester's word it does not", (await runMission(card("there is a Water button"), deps())).goal?.met === null);
    problem = "The page is empty.";
    say = "WORKS: The Water button is there.";
    check("explore(claim): nor against a problem it names", (await runMission(card("there is a Water button"), deps())).goal?.met !== true);
    achieved = true; problem = "";
    const said = (h: Record<string, string>, b: Record<string, unknown>, asked = "pilot") => otherModel(new Headers(h), b, asked);
    check("explore(model): LM Studio's own reply is checked against the name asked for",
      said({}, { model: "small-4b", system_fingerprint: "small-4b" }, "driver-35b") !== null && said({}, { model: "org/driver-35b", system_fingerprint: "org/driver-35b" }, "driver-35b-gguf") === null);
    check("explore(model): another server's build number is not a model",
      said({}, { model: "pilot", system_fingerprint: "b6123-abc" }) === null && said({ "x-litellm-model-name": "openai/gpt" }, { system_fingerprint: "fp_1" }) === null && said({}, {}) === null);
    check("explore(claim): a claim needs a success beside it", missionProblem({ ...card("x"), success: undefined }) !== null && missionProblem(card("x")) === null);
  } finally {
    server.close();
  }
}

async function missionChecks(check: Check) {
  // Coordinates in 0-1000 of a 108x240 screen: buttons sit at y = 70, 110, 150, 190 px.
  const y = (px: number) => Math.round((px / 239) * 1000);
  const { server, url, requests } = await fakeModel([
    { name: "mobile_click", args: { element: "Water", x: 500, y: y(110) } },
    { name: "mobile_click", args: { element: "Water again", x: 500, y: y(110) } },
    { name: "mobile_click", args: { element: "Delete account", x: 500, y: y(150) } },
    { name: "mobile_click", args: { element: "Add plant", x: 500, y: y(70) } },
    { name: "mobile_click", args: { element: "Save", x: 500, y: y(210) } },
    { name: "mobile_click", args: { element: "Sync", x: 500, y: y(190) } },
    { name: "report_issue", args: { kind: "visual", description: "title overlaps" } },
    { name: "answer", args: { content: "Explored the garden." } },
  ]);
  try {
    const app = new FakeApp();
    const dir = mkdtempSync(path.join(os.tmpdir(), "explore-run-"));
    const deps: LoopDeps = {
      actuator: app, appId: "com.fake", appName: "Garden", appFile: null,
      model: { baseUrl: url, model: "fake" }, judge: null,
      map: new ScreenMap("fake", path.join(dir, "map")), runDir: dir, night: "n1",
      log: () => {}, canRunFlows: false, deadline: Date.now() + 60_000,
    };
    const m: Mission = { id: "m", app: "fake", title: "Look around", persona: "a new user", goal: "try everything", budget: { steps: 12 } };
    const r = await runMission(m, deps);
    check("explore(loop): the mission ends on the model's answer", r.stats.endedBy === "answer" && r.answer === "Explored the garden.", JSON.stringify(r.stats));
    check("explore(loop): the dead control is a candidate after its second tap", r.candidates.some((c) => c.check === "dead_control" && c.title.includes("Water")),
      JSON.stringify(r.candidates.map((c) => c.check)));
    check("explore(loop): delete account was refused and never tapped", r.stats.refused === 1 && !app.taps.includes("Delete account"), app.taps.join(","));
    const crash = r.candidates.find((c) => c.check === "crash");
    check("explore(loop): the crash is a candidate with its signature", !!crash && crash.key.startsWith("java.lang.IllegalStateException"));
    check("explore(loop): the agent's own report is a lead, marked as such", r.candidates.some((c) => c.source === "agent" && c.check === "visual"));
    check("explore(loop): the model saw one request per step", requests.length === r.stats.steps, `${requests.length} vs ${r.stats.steps}`);
    check("explore(loop): screenshots stay bounded in the conversation", requests[requests.length - 1] < requests[2] * 4, requests.join(","));

    const resetsBefore = app.resets;
    const c = await confirm(crash!, r, deps, 2);
    check("explore(loop): a crash replays from a clean install and reproduces twice", c.reproduced === 2 && app.resets === resetsBefore + 2, c.replayNotes.join("; "));
    const dead = r.candidates.find((x) => x.check === "dead_control")!;
    const cd = await confirm(dead, r, deps, 1);
    check("explore(loop): the dead control reproduces on replay", cd.reproduced === 1, cd.replayNotes.join("; "));
    const agentVisual = r.candidates.find((x) => x.source === "agent")!;
    const cv = await confirm(agentVisual, r, deps, 1);
    check("explore(loop): without a judge an agent's visual report never reproduces", cv.reproduced === 0 && !fileable(cv));

    const again = await fakeModel([
      { name: "mobile_click", args: { element: "Sync", x: 500, y: y(190) } },
      { name: "answer", args: { content: "done" } },
    ]);
    try {
      const frozen = { ...deps, actuator: new StalledApp(), model: { baseUrl: again.url, model: "fake" } };
      const f = await runMission(m, frozen);
      const anr = f.candidates.find((x) => x.check === "anr");
      check("explore(loop): a freeze says who else froze, in its detail and not in its identity",
        !!anr && anr.detail.includes("com.launcher") && anr.key === "ANR: waited 49079ms" && anr.severity === "high", JSON.stringify(anr?.detail));
      const ca = await confirm(anr!, f, frozen, 1);
      check("explore(loop): and so does its replay's note", ca.reproduced === 1 && ca.replayNotes.join().includes("com.launcher"), ca.replayNotes.join("; "));
    } finally {
      again.server.close();
    }

    // The condition is checked once the app is up, before the model starts:
    // an app still at 1.0 on a large-text mission is a failed setup, not a
    // mission that quietly looked at default text.
    let verifyErr = "";
    try {
      await runMission(m, { ...deps, verifyCondition: async () => { throw new Error("large text did not take: com.fake is running at font scale 1"); } });
    } catch (e) { verifyErr = (e as Error).message; }
    check("explore(loop): a condition that did not take fails the mission's setup", /did not take/.test(verifyErr), verifyErr);
  } finally {
    server.close();
  }
}

/**
 * A model server that has lost the model until `loaded` is set, the way LM
 * Studio answered through LiteLLM on ultra after the model shelf unloaded
 * Holo4 mid-night (2026-10-16). `asked` counts the requests it answered.
 */
function droppingModel(state: { loaded: boolean; asked: number }): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        state.asked++;
        res.setHeader("content-type", "application/json");
        if (!state.loaded) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { message: 'litellm.NotFoundError: Lm_studioException - Invalid model identifier "holo4-35b-a3b-gguf".' } }));
          return;
        }
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: `c${state.asked}`, type: "function", function: { name: "answer", arguments: JSON.stringify({ content: "done" }) } }] } }],
          usage: { prompt_tokens: 1000, completion_tokens: 20 },
        }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const a = server.address();
      resolve({ server, url: `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}` });
    });
  });
}

async function cutOffChecks(check: Check) {
  const pilot = { loaded: false, asked: 0 };
  const judge = { loaded: true, asked: 0 };
  const p = await droppingModel(pilot);
  const j = await droppingModel(judge);
  try {
    const dir = mkdtempSync(path.join(os.tmpdir(), "explore-cut-"));
    const deps = (rewarm?: LoopDeps["rewarm"]): LoopDeps => ({
      actuator: new FakeApp(), appId: "com.fake", appName: "Garden", appFile: null,
      model: { baseUrl: p.url, model: "pilot" }, judge: { baseUrl: j.url, model: "judge" },
      map: new ScreenMap("fake", path.join(dir, "map")), runDir: dir, night: "n1",
      // Visual judging off, so the judge is asked only about the goal.
      log: () => {}, canRunFlows: false, deadline: Date.now() + 60_000, disabledChecks: ["visual"], ...(rewarm ? { rewarm } : {}),
    });
    const goal: Mission = { id: "g", app: "fake", title: "Press every button", persona: "a viewer", goal: "press them all", success: "the app is playing", budget: { steps: 8 } };
    const r = await runMission(goal, deps());
    check("explore(cut off): a mission the model endpoint never answered ends as cut off",
      r.stats.endedBy === "model" && r.stats.steps === 0 && !!r.cutOff && /Invalid model identifier/.test(r.cutOff), JSON.stringify({ stats: r.stats, cutOff: r.cutOff }));
    check("explore(cut off): its untouched end state is not judged, so no goal finding",
      judge.asked === 0 && r.goal === null && !r.candidates.some((c) => c.check === "goal"), `judge asked ${judge.asked}`);

    // A model that answers in prose with no tool call, four times running.
    const prose = await new Promise<{ server: Server; url: string }>((resolve) => {
      const server = createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Scroll up to explore more settings options." } }], usage: {} }));
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const a = server.address();
        resolve({ server, url: `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}` });
      });
    });
    try {
      const rp = await runMission(goal, { ...deps(), model: { baseUrl: prose.url, model: "pilot" } });
      check("explore(gave up): a mission the model abandoned is not cut off, but not judged either",
        rp.stats.endedBy === "model" && !rp.cutOff && judge.asked === 0 && !rp.candidates.some((c) => c.check === "goal"),
        JSON.stringify({ stats: rp.stats, cutOff: rp.cutOff, judged: judge.asked }));
      const rpb = await runMission({ id: "pb", app: "fake", title: "Open the guide", persona: "a viewer", goal: "open it", check: { text: ["Guide"] }, budget: { steps: 8 } },
        { ...deps(), model: { baseUrl: prose.url, model: "pilot" } });
      check("explore(gave up): and as a bench card it is the model's fail", rpb.bench?.passed === false && !rpb.cutOff, JSON.stringify(rpb.bench));
    } finally {
      prose.server.close();
    }

    // A model that copies its own last reply, which is what Holo4 did on
    // 2026-12-26: words in its history bring the same words back. Without them,
    // and told beside the screenshot that nothing was done, it calls a tool.
    type Sent = { role: string; content: unknown; tool_calls?: unknown }[];
    const asked: Sent[] = [];
    const WORDS = 'Type "300" into the "Amount" field under "Set aside".';
    const copycat = await new Promise<{ server: Server; url: string }>((resolve) => {
      const server = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const sent = (JSON.parse(body) as { messages: Sent }).messages;
          asked.push(sent);
          const copies = JSON.stringify(sent).includes(JSON.stringify(WORDS).slice(1, -1));
          const told = /only words/.test(JSON.stringify(sent.at(-1)?.content));
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ choices: [{ message: copies || !told
            ? { role: "assistant", content: WORDS }
            : { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "answer", arguments: '{"content":"done"}' } }] } }], usage: {} }));
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const a = server.address();
        resolve({ server, url: `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}` });
      });
    });
    try {
      const rw = await runMission(goal, { ...deps(), judge: null, model: { baseUrl: copycat.url, model: "pilot" } });
      check("explore(only words): one reply in words does not end the mission",
        rw.stats.endedBy === "answer" && rw.stats.errors === 1 && asked.length === 2, JSON.stringify({ stats: rw.stats, asked: asked.length }));
      check("explore(only words): the words are not handed back to the model",
        !asked[1]?.some((m) => m.role === "assistant"), JSON.stringify(asked[1]?.map((m) => m.role)));
      check("explore(only words): the notice names the tool to call, beside the next screenshot",
        /mobile_write/.test(JSON.stringify(asked[1]?.at(-1)?.content)) && /image_url/.test(JSON.stringify(asked[1]?.at(-1)?.content)), String(asked[1]?.at(-1)?.role));
      check("explore(only words): what the model wrote is still in the run's report", rw.steps[0]?.note === WORDS, rw.steps[0]?.note);
    } finally {
      copycat.server.close();
    }

    const unfinished: Mission = { id: "u", app: "fake", title: "Open the guide", persona: "a viewer", goal: "open the guide", check: { text: ["Guide"] }, budget: { steps: 8 } };
    const ru = await runMission(unfinished, deps());
    check("explore(cut off): a cut-off bench card it had not finished is not scored", ru.bench === null && !!ru.cutOff, JSON.stringify(ru.bench));
    const bench: Mission = { id: "b", app: "fake", title: "Point at Water", persona: "a viewer", goal: "move to Water", check: { text: ["Water"] }, budget: { steps: 8 } };
    const rb = await runMission(bench, deps());
    check("explore(cut off): one whose end state was already reached still counts", rb.bench?.passed === true && !!rb.cutOff, JSON.stringify(rb.bench));

    let warmed = 0;
    pilot.asked = 0;
    const rw = await runMission(bench, deps(async () => { warmed++; pilot.loaded = true; return true; }));
    check("explore(rewarm): a dropped model is loaded again and the mission carries on",
      warmed === 1 && rw.stats.endedBy === "answer" && !rw.cutOff && rw.bench?.passed === true, JSON.stringify({ warmed, stats: rw.stats, bench: rw.bench }));
    check("explore(rewarm): the step the outage ate is not spent from the budget", rw.stats.steps === 1, `steps ${rw.stats.steps}`);

    // An end state the app takes away by itself (Dozehound's channel bar
    // hides six seconds after the last press): the model answered from a
    // screen that met the card, and nothing touched the device after.
    class HidingApp extends FakeApp {
      looks = 0;
      override async observe(): Promise<Observation> {
        const o = await super.observe();
        return ++this.looks > 1 ? { ...o, nodes: (o.nodes ?? []).filter((n) => n.text !== "Water") } : o;
      }
    }
    const hiding = { ...deps(), actuator: new HidingApp() };
    const rh = await runMission(bench, hiding);
    check("explore(bench): an end state gone by the final look counts if the model answered from it",
      rh.bench?.passed === true && /when the model last looked/.test(rh.bench.detail), JSON.stringify(rh.bench));

    // A phone that names its screen before it draws it.
    class SlowToDraw extends FakeApp {
      looks = 0;
      constructor(private blankFor: number) { super(); }
      override async observe(): Promise<Observation> {
        const o = await super.observe();
        const words = ["Water", "Rain", "Wind"].map((text, i) => ({ ...(o.nodes ?? [])[0], id: `w${i}`, text }));
        return ++this.looks <= this.blankFor ? { ...o, png: PNG.sync.write(new PNG({ width: 100, height: 200 })), nodes: words as Observation["nodes"] } : o;
      }
    }
    const slow = new SlowToDraw(2);
    const rs = await runMission(bench, { ...deps(), actuator: slow, blankWaitMs: 1 });
    check("explore: a first screen that is drawn late is waited for", rs.bench?.passed === true && slow.looks > 2, JSON.stringify(rs.bench));
    const never = await runMission(bench, { ...deps(), actuator: new SlowToDraw(99), blankWaitMs: 1 }).then(() => "", (e: Error) => e.message);
    check("explore: a phone that never shows its screen is still refused", /blank screenshots/.test(never), never);
  } finally {
    p.server.close();
    j.server.close();
  }
}
