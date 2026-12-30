/**
 * One finding per defect, and none for what is not the app's.
 *
 * On 2026-12-25 a person ruled on 114 open findings: 16 were the same defect
 * again and 91 were no bug or the explorer's own mistake. There is a check here
 * for each pattern behind them, and beside each merge one that shows two
 * different defects staying apart. The apps and screens are made up.
 */
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import type { A11yNode } from "../../a11y-tree.js";
import { closeDb, openDb } from "../../db.js";
import { setVerdict, storeFinding, validateFinding, type IssueOptions } from "../../findings.js";
import type { Target } from "../types.js";
import { conditionKey, fingerprint, identity, MAX_FORMER, type Group } from "./identity.js";
import { pickCandidates } from "./index.js";
import { worthRaising, type VisualIssue } from "./judge.js";
import { confirm, runMission, screenA11y, staysOnPage, visualGroups, type Candidate, type LoopDeps } from "./loop.js";
import { deadTapExcuse, keyboardTop, ownLook, problemIsTheStubPlayer, quoted, usesStubClips } from "./noise.js";
import { ScreenMap, appNodes } from "./screenmap.js";
import type { Action, Actuator, ExploreFinding, Mission, Observation } from "./types.js";

type Check = (name: string, cond: boolean, detail?: string) => void;

const APP = "com.example.fernery";
const W = 1080, H = 2400;
const el = (cls: string, o: Partial<A11yNode> = {}): A11yNode => ({
  cls, text: "", label: "", id: "", value: "", enabled: true, depth: 2, bounds: { x: 60, y: 600, w: 900, h: 80 },
  tappable: /Button|TextField|Image$|Switch|MenuItem/.test(cls), ...o,
});
const box = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });
const look = (nodes: A11yNode[] | null, o: Partial<Observation> = {}): Observation => ({
  png: Buffer.alloc(0), width: W, height: H, nodes, treeSource: "test", foreground: APP, focus: null, keyboard: false, ...o,
});
const tempDir = (name: string) => mkdtempSync(path.join(os.tmpdir(), `explore-${name}-`));

/** A sign-in form as iOS prints it. */
const signIn = (o: { typed?: string; scrolled?: string; dark?: boolean; y?: number; extra?: A11yNode[] } = {}): A11yNode[] => [
  el("Application", { label: "Fernery", depth: 0, bounds: box(0, 0, W, H) }),
  el("StatusBar", { label: "Carrier 9:41", depth: 1, bounds: box(0, 0, W, 130) }),
  el("ScrollView", { depth: 1, bounds: box(0, 0, W, H), scrollable: true }),
  el("Image", { id: o.dark ? "logo-dark" : "logo-light", label: "AppMark", bounds: box(390, 160, 300, 300) }),
  el("StaticText", { label: "Welcome back", bounds: box(60, 480, 460, 80) }),
  el("TextField", { id: "signin.email", text: o.typed ?? "", value: o.typed ?? "", bounds: box(60, o.y ?? 900, 900, 60) }),
  el("Button", { id: "signin.submit", label: "Sign in", bounds: box(60, 1200, 900, 140) }),
  el("Button", { id: "signin.create", label: "Create an account", bounds: box(60, 1400, 900, 140) }),
  el("Other", { label: "Vertical scroll bar, 2 pages", text: o.scrolled ?? "0%", value: o.scrolled ?? "0%", bounds: box(1000, 160, 60, 1800) }),
  ...(o.extra ?? []),
];
const keyboard = (y: number): A11yNode[] => [
  el("Keyboard", { depth: 1, bounds: box(0, y, W, H - y) }),
  el("Button", { id: "shift", label: "shift", depth: 2, bounds: box(0, y + 300, 120, 120) }),
  el("Image", { id: "kb-autofill-key", depth: 1, bounds: box(400, y - 80, 40, 60) }),
];

export async function runFindingGroupChecks(check: Check): Promise<void> {
  screens(check);
  controls(check);
  visualsAndGoals(check);
  deadControls(check);
  notTheApp(check);
  scrolledText(check);
  await missions(check);
}

function screens(check: Check) {
  // --- 1. one screen, whatever it is scrolled to, typed into or colored ------
  const dir = tempDir("groups");
  const map = new ScreenMap("fernery", dir);
  const see = (nodes: A11yNode[], continues = false) => map.identify(nodes, "0".repeat(16), H, "n1", continues);
  const first = see(signIn());
  const same = [
    signIn({ scrolled: "24%" }), signIn({ scrolled: "94%" }), signIn({ typed: "sam@example.com" }), signIn({ typed: "Email" }),
    signIn({ dark: true }), [...signIn({ typed: "a" }), ...keyboard(1500)],
  ].map((n) => see(n));
  check("groups(screen): percentages, typed text, the keyboard and dark mode do not make a new screen",
    same.every((s) => s.entry.id === first.entry.id) && map.size === 1, `${map.size} screens`);
  check("groups(screen): it is named by its heading, not by its logo or a button", first.entry.name === "Welcome back", first.entry.name);
  const other = see([el("StaticText", { label: "Reset password", bounds: box(60, 480, 460, 80) }), el("TextField", { id: "reset.email" }), el("Button", { id: "reset.send", label: "Send the link" })]);
  check("groups(screen): another form with an email field is another screen", other.newEver && other.entry.id !== first.entry.id);

  const row = (t: string) => el("android.widget.TextView", { text: t });
  const page = (...rows: string[]) => [el("android.widget.TextView", { id: "x:id/title", text: "Care guide", bounds: box(0, 150, 500, 80) }), ...rows.map(row)];
  const top = see(page("Light", "Water", "Soil", "Feeding"));
  const down = see(page("Feeding", "Pests", "Repotting", "Pruning"), true);
  const again = see(page("Feeding", "Pests", "Repotting", "Pruning"), true);
  check("groups(screen): further down a scrolled page is the same screen, and a part of its own to check",
    down.entry.id === top.entry.id && down.newPart && down.look !== top.look && again.look === down.look && !again.newPart, JSON.stringify([top.look, down.look, again.look]));
  const tapped = see([row("Feeding"), row("Schedule"), row("Remind me"), row("Every week"), row("Every month")]);
  check("groups(screen): the same change after a tap is a new screen", tapped.newEver);
  check("groups(screen): only scrolling, typing and waiting stay on the page",
    staysOnPage([{ kind: "scroll", direction: "down" }, { kind: "wait", ms: 500 }]) && staysOnPage([{ kind: "type", text: "a" }])
    && !staysOnPage([]) && !staysOnPage([{ kind: "type", text: "a", enter: true }]) && !staysOnPage([{ kind: "tap", x: 1, y: 1 }])
    && !staysOnPage([{ kind: "scroll", direction: "left" }]) && !staysOnPage([{ kind: "swipe", x1: 900, y1: 500, x2: 100, y2: 510 }]));

  // --- a map from before: one screen under three ids -------------------------
  const old = tempDir("groups-old");
  const entry = (id: string, name: string, tokens: string[]) => ({ id, name, tokens, hash: null, firstSeen: "2026-12-01", lastSeen: "2026-12-02", visits: 2, nights: ["n0"] });
  const base = ["id:signin.create", "id:signin.email", "id:signin.submit", "t:appmark", "t:create an account", "t:fernery", "t:sign in", "t:welcome back", "tap:Button", "tap:Image", "tap:TextField"];
  writeFileSync(path.join(old, "screenmap.json"), JSON.stringify({ version: 1, app: "fernery", screens: [
    entry("aaaaaaaaaa", "AppMark", [...base, "id:logo-light"]), entry("bbbbbbbbbb", "24%", [...base, "id:logo-dark", "t:sam@example.com"]),
    entry("cccccccccc", "Settings", ["id:settings.theme", "t:settings", "t:theme", "tap:Button", "tap:Switch"]),
  ] }));
  const loaded = new ScreenMap("fernery", old);
  check("groups(map): entries that are one screen are folded, and the later id still finds it",
    loaded.size === 2 && loaded.byId("bbbbbbbbbb")?.id === "aaaaaaaaaa" && loaded.sameAs("aaaaaaaaaa").join() === "aaaaaaaaaa,bbbbbbbbbb");
  const seen = loaded.identify(signIn(), "0".repeat(16), H, "n2");
  check("groups(map): a name taken from the logo gives way to the heading, the id stays", seen.entry.id === "aaaaaaaaaa" && seen.entry.name === "Welcome back", seen.entry.name);
  loaded.save();
  check("groups(map): the other ids are kept on disk", readFileSync(path.join(old, "screenmap.json"), "utf8").includes("bbbbbbbbbb") && new ScreenMap("fernery", old).sameAs("bbbbbbbbbb").length === 2);
}

const at = (id: string) => ({ id });
const fpOf = (c: { check: string; key?: string; screen: string; group?: Group }) =>
  identity({ check: c.check, key: c.key ?? "k", screen: at(c.screen), group: c.group }, "fernery", "touch").fp;

function controls(check: Check) {
  // --- 2. one control, one finding -------------------------------------------
  const problems = (nodes: A11yNode[], densityDpi?: number) => screenA11y(look(nodes, { densityDpi }), APP, "s", 25);
  const fps = (nodes: A11yNode[], screen = "s1", densityDpi?: number) => problems(nodes, densityDpi).map((f) => fpOf({ check: "a11y", screen, group: f.group }));
  const offsets = [900, 640, 312].flatMap((y) => fps([el("TextField", { id: "signin.email", bounds: box(60, y, 900, 60) })]));
  check("groups(a11y): one field at three heights is one finding", offsets.length === 3 && new Set(offsets).size === 1, JSON.stringify(offsets));
  check("groups(a11y): and on whatever screen it is met",
    fps([el("TextField", { id: "signin.email" })], "s2")[0] === offsets[0]);
  const two = fps([el("TextField", { id: "signin.email" }), el("TextField", { id: "signin.code", bounds: box(60, 800, 900, 60) })]);
  check("groups(a11y): two fields are two findings", new Set(two).size === 2);
  const close = el("Button", { id: "sheet.close", bounds: box(900, 100, 40, 40) });
  const [unlabelled] = fps([close], "s1", 160);
  const [small] = fps([{ ...close, label: "Close", bounds: box(900, 100, 40, 40) }], "s1", 160);
  check("groups(a11y): no label and too small are two problems with one control", !!unlabelled && !!small && unlabelled !== small);
  const bare = (screen: string, cls: string) => fps([el(cls)], screen)[0];
  check("groups(a11y): with no id, the type and the screen tell two controls apart",
    bare("s1", "Button") === bare("s1", "Button") && bare("s1", "Button") !== bare("s1", "Switch") && bare("s1", "Button") !== bare("s2", "Button"));
  const icon = (screen: string, id: string) => fps([el("Button", { id })], screen)[0];
  check("groups(a11y): an id that only names an icon or a system widget does not join two screens",
    icon("s1", "xmark") !== icon("s2", "xmark") && icon("s1", "android:id/switch_widget") !== icon("s2", "android:id/switch_widget"));
  check("groups(a11y): rows of one list are one control", icon("s1", "x:id/row_more_3") === icon("s1", "x:id/row_more_12"));
}

function visualsAndGoals(check: Check) {
  const visual = (screen: string, condition: string, issues: VisualIssue[]) => visualGroups(issues).map((g) =>
    fpOf({ check: "visual", screen, group: { parts: [g.cls, conditionKey(condition)], perScreen: true, formerKeys: g.formerKeys } }));
  const clipped = (where: string, description = "'Watering' is cut off"): VisualIssue => ({ cls: "clipped", description, where });

  // --- 3. a defect is not its wording ----------------------------------------
  const [a] = visual("s1", "baseline", [clipped("top card")]);
  check("groups(visual): the judge's wording does not make a new finding", a === visual("s1", "", [clipped("the first card in the list", "The word 'Watering' is truncated")])[0]);
  check("groups(visual): another kind, screen or condition does", new Set([
    a, visual("s1", "", [{ ...clipped("top card"), cls: "overlap" }])[0], visual("s2", "", [clipped("top card")])[0], visual("s1", "large-text", [clipped("top card")])[0],
  ]).size === 4);
  check("groups(visual): the order the conditions are named in does not matter", visual("s1", "dark+large-text", [clipped("x")])[0] === visual("s1", "large-text+dark", [clipped("x")])[0]);
  const joined = visualGroups([clipped("top", "'Watering' is cut off"), clipped("bottom", "'Feeding' is cut off"), { cls: "overlap", description: "'Edit' over 'Fern'", where: "" }]);
  check("groups(visual): two clipped labels on one screen are one candidate that quotes both",
    joined.length === 2 && joined[0].detail.includes("'Watering'") && joined[0].detail.includes("'Feeding'") && joined[0].formerKeys.length === 2, JSON.stringify(joined));

  // --- 4. a goal is its mission's --------------------------------------------
  const goal = (mission: string, screen: string, condition = "") => fpOf({ check: "goal", screen, group: { parts: [mission, conditionKey(condition)], perScreen: false, formerKeys: [mission] } });
  check("groups(goal): one mission's goal is one finding wherever the mission ended", goal("add-a-fern", "s1") === goal("add-a-fern", "s2"));
  check("groups(goal): another mission or condition is another, also when only a number differs",
    new Set([goal("add-a-fern", "s1"), goal("add-a-fern", "s1", "dark"), goal("card-1", "s1"), goal("card-2", "s1")]).size === 4);

  // --- what must not move, and the way back to what did ----------------------
  check("groups(crash): crashes and ANRs keep the identity they had, and name no other",
    ["crash", "anr"].every((c) => { const i = identity({ check: c, key: "NPE at 42", screen: at("s1") }, "fernery", "touch", { sameAs: () => ["s1", "s0"], ids: () => ["s1", "s0"] }); return i.fp === fingerprint("fernery", "touch", "s9", c, "NPE at 7") && i.was.length === 0; })
    && fingerprint("fernery", "touch", "s1", "crash", "java.lang.IllegalStateException: sync 42") === "a7a893e0f5bf481bbc445f839e178329fffa8d25"
    && fingerprint("fernery", "touch", "s1", "anr", "ANR") === "43f98bfb383aeacaad75acf974ba4aa0b3547cd5");
  const ids = { sameAs: (id: string) => [id, "s-old"], ids: () => ["s1", "s2", "s3"] };
  const g = identity({ check: "goal", key: "card", screen: at("s1"), group: { parts: ["card", ""], perScreen: false, formerKeys: ["card"] } }, "fernery", "touch", ids);
  check("groups(former): a goal finding names the one it had on every screen", ["s1", "s2", "s3", "s-old"].every((s) => g.was.includes(fingerprint("fernery", "touch", s, "goal", "card"))));
  const dead = identity({ check: "dead_control", key: "Save", screen: at("s1") }, "fernery", "touch", ids);
  check("groups(former): a dead control keeps its fingerprint and names its screen's other id",
    dead.fp === fingerprint("fernery", "touch", "s1", "dead_control", "Save") && dead.was.join() === fingerprint("fernery", "touch", "s-old", "dead_control", "Save"));
  const many = identity({ check: "goal", key: "card", screen: at("s1"), group: { parts: ["card", ""], perScreen: false, formerKeys: ["card"] } }, "fernery", "touch",
    { sameAs: (id) => [id], ids: () => Array.from({ length: 900 }, (_, i) => `s${i}`) });
  check("groups(former): the list stays within what the collector takes", many.was.length === MAX_FORMER);

  const cand = (screen: string, where: string): Candidate => ({
    check: "visual", severity: "medium", title: "", detail: where, step: 1, upTo: 1, shot: "", source: "judge", key: `clipped:${where}`,
    screen: { id: screen, name: "S", tokens: [], hash: null, firstSeen: "", lastSeen: "", visits: 1, nights: [] },
    group: { parts: ["clipped", ""], perScreen: true, formerKeys: [`clipped:${where}`] },
  });
  check("groups(replay): repeats are replayed once, different screens each", pickCandidates([cand("s1", "a"), cand("s1", "b"), cand("s2", "a")], "fernery", "touch", 6).length === 2);
}

function deadControls(check: Check) {
  // --- 5. a control that has already answered ----------------------------------
  const tap = { x: 500, y: 1270 };
  const said = (t: string) => el("StaticText", { label: t, bounds: box(60, 1050, 900, 60) });
  const excuse = (nodes: A11yNode[], atFirst?: Set<string>, point = tap, o: Partial<Observation> = {}) => deadTapExcuse(look(nodes, o), appNodes(nodes), point, atFirst);
  check("groups(dead): a button under an error message is not dead",
    !!excuse(signIn({ extra: [said("Couldn't reach the server. Try again in a moment.")] })) && !!excuse(signIn({ extra: [said("Enter your password.")] }), new Set(["Sign in"])));
  check("groups(dead): the form's own instructions are not an error", excuse(signIn({ extra: [said("Enter your email to start.")] }), new Set(["Enter your email to start."])) === null);
  check("groups(dead): a button that says nothing back still is", excuse(signIn(), new Set()) === null);
  check("groups(dead): a tap on the keyboard is not a tap on what is behind it",
    !!excuse([...signIn(), ...keyboard(1250)], undefined, tap, { keyboard: true }) && excuse([...signIn(), ...keyboard(1500)], undefined, tap, { keyboard: true }) === null);
  check("groups(dead): Android says only that a keyboard is up, so the lower part counts as covered",
    keyboardTop(look([], { keyboard: true })) === H * 0.6 && keyboardTop(look([], { keyboard: false })) === null);
}

function notTheApp(check: Check) {
  // --- 6. not the app's ----------------------------------------------------------
  const drawn = (pkg: string) => look([el("android.widget.Switch", { pkg })]);
  check("groups(whose): Settings, Health Connect, a permission dialog and the home screen are not the app's",
    ["com.android.settings", "com.google.android.healthconnect.controller", "com.google.android.permissioncontroller", "com.apple.springboard", "com.apple.PineBoard"]
      .every((foreground) => !ownLook(look([], { foreground }), APP)));
  check("groups(whose): the app is, also under a keyboard or when the platform cannot say",
    [APP, null, "com.google.android.inputmethod.latin"].every((foreground) => ownLook(look([], { foreground }), APP)));
  check("groups(whose): a tree that is all another package's is not the app's", !ownLook(drawn("com.android.settings"), APP) && ownLook(drawn(APP), APP));
  const extra = [
    el("Image", { id: "kb-autofill-key" }), el("MenuItem", { label: "AutoFill" }), el("MenuItem", { label: "Paste" }), el("MenuItem", { label: "Archive" }),
  ];
  check("groups(whose): the keyboard's keys, the AutoFill menu and the status bar are left out, an app's own menu is not",
    appNodes([el("StatusBar", { depth: 1 }), el("Other", { label: "9:41", depth: 2 }), ...extra.map((n) => ({ ...n, depth: 1 }))]).map((n) => n.label).join() === "Archive");
  const web = (marker: string) => appNodes([el("Other", { id: marker }), el("Button", { id: "ShareButton" }), el("StaticText", { label: "Privacy" })]).length;
  check("groups(whose): Safari's toolbar is left out, a share button of the app's own is not", web("TopBrowserBar") === 1 && web("photo.bar") === 3);

  const issue = (cls: VisualIssue["cls"], description: string, where = ""): VisualIssue => ({ cls, description, where });
  check("groups(whose): what the judge says of system parts is dropped", [
    issue("clipped", "'9:41' is cut off", "status bar"), issue("overlap", "The AutoFill menu covers the email field"),
    issue("clipped", "The address is cut off in the Safari toolbar"), issue("broken_layout", "Tiles misaligned on the Apple TV home screen"),
  ].every((i) => !worthRaising(i)));
  check("groups(whose): a heading under the status bar, and an error in a dialog, are the app's",
    worthRaising(issue("overlap", "'Welcome back' runs into the status bar")) && worthRaising(issue("raw_error", "'Error 500' in a system dialog")));

  // --- 8. builds with stub clips -------------------------------------------------
  check("groups(stub): the launch argument says so", usesStubClips(["-uiTestStubCatalog"]) && !usesStubClips(["-uiTestSignedOut"]) && !usesStubClips(undefined));
  const stub = { facts: { stubClips: true } };
  const black = issue("empty_state", "The video player is black and shows nothing");
  check("groups(stub): a black player is not judged there, and is elsewhere", !worthRaising(black, stub) && worthRaising(black));
  check("groups(stub): other defects of that build are kept",
    worthRaising(issue("clipped", "'Forest wal' is cut off"), stub) && worthRaising(issue("empty_state", "The Favorites list is empty with no message"), stub));
  check("groups(stub): a goal that failed only because nothing played is not held against the app",
    problemIsTheStubPlayer("Step 4: the video never played.") && problemIsTheStubPlayer("The screen stayed black; the channel is not playing")
    && !problemIsTheStubPlayer("The video never played. Step 6: Back went to the sign-in page") && !problemIsTheStubPlayer("Settings did not load"));
}

function scrolledText(check: Check) {
  // --- 7. cut by scrolling, or behind a dialog -------------------------------------
  check("groups(quotes): what the judge quotes is read, apostrophes and all",
    quoted(`'Upgrade to Pl...' is cut, and "Don't miss" too; it's fine`).join() === "upgrade to pl,don't miss", quoted(`'Upgrade to Pl...' is cut, and "Don't miss" too; it's fine`).join());
  const page = (...n: A11yNode[]) => [
    el("android.widget.FrameLayout", { depth: 0, bounds: box(0, 0, W, H), pkg: APP }), el("android.view.View", { depth: 1, bounds: box(0, 200, W, 2000), scrollable: true, pkg: APP }), ...n,
  ];
  const text = (t: string, b: A11yNode["bounds"], depth = 2) => el("android.widget.TextView", { text: t, bounds: b, depth, pkg: APP });
  const keep = (nodes: A11yNode[], description: string, cls: VisualIssue["cls"] = "clipped") =>
    worthRaising({ cls, description, where: "" }, { seen: { nodes, width: W, height: H } });
  check("groups(scrolled): text at the end of a scrolling page is not clipped", !keep(page(text("Repotting in spring", box(60, 2160, 700, 40))), "'Repotting in spring' is cut off at the bottom"));
  check("groups(scrolled): text cut in the middle of the page is", keep(page(text("Upgrade to Plus", box(60, 1000, 200, 60))), "'Upgrade to Pl' is cut off"));
  check("groups(scrolled): one real cut among scrolled ones keeps the report",
    keep(page(text("Repotting", box(60, 2160, 700, 40)), text("Upgrade to Plus", box(60, 1000, 200, 60))), "'Repotting' and 'Upgrade to Pl' are cut off"));
  check("groups(scrolled): text that is not in the tree is left to the judge", keep(page(), "'Basil' is cut off"));
  const bar = el("android.view.View", { depth: 1, bounds: box(0, 2050, W, 150), pkg: APP });
  check("groups(scrolled): text that slides under the bottom bar is not clipped", !keep([...page(text("Pruning", box(60, 2020, 700, 60))), bar], "'Pruning' is cut off"));
  const chips = (right: number) => page(
    el("android.view.View", { depth: 2, bounds: box(0, 600, W, 120), scrollable: true, pkg: APP }),
    el("android.view.View", { depth: 3, tappable: true, bounds: box(right - 200, 610, 200, 100), pkg: APP }), text("Shade lovers", box(right - 180, 630, 140, 60), 4),
  );
  check("groups(scrolled): the chip at the end of a sideways row is not clipped; one in the middle is",
    !keep(chips(W), "'Shade lov' is cut off") && keep(chips(700), "'Shade lov' is cut off"));

  const alert = [el("Alert", { label: "Delete this plant?", depth: 1, bounds: box(200, 900, 680, 500) }), el("Button", { label: "Keep it for now", depth: 2, bounds: box(220, 1250, 640, 100) })];
  check("groups(dialog): text behind an open dialog is not judged, the dialog's own is",
    !keep([...signIn(), ...alert], "'Create an account' is hard to read", "low_contrast") && keep([...signIn(), ...alert], "'Keep it for n' is cut off"));
  const window = [el("android.widget.FrameLayout", { depth: 0, bounds: box(90, 800, 900, 700), pkg: APP }), text("Delete this plant?", box(150, 850, 700, 80), 1)];
  check("groups(dialog): the same on Android, where the dump is the dialog alone",
    !keep(window, "'Care guide' is cut off") && keep(window, "'Delete this pla' is cut off"));
}

// ---------------------------------------------------------------------------
// Whole missions: a scripted model, a scripted judge, a made-up app
// ---------------------------------------------------------------------------

function picture(shade: number): Buffer {
  const p = new PNG({ width: 108, height: 240 });
  for (let i = 0; i < p.data.length; i += 4) { const v = shade ? shade + ((i / 4 * 7) % 40) : 0; p.data[i] = p.data[i + 1] = p.data[i + 2] = v; p.data[i + 3] = 255; }
  return PNG.sync.write(p);
}

/** One sign-in screen whose button does nothing the tree can see. */
class Form implements Actuator {
  readonly target: Target = { id: "fake-1", platform: "android", kind: "device", driver: "adb" };
  readonly caps = { surface: "touch" as const, keys: ["back" as const], tree: true, foreground: true };
  constructor(readonly o: { error?: string; front?: string; black?: boolean } = {}) {}
  async reset() {}
  async launch() {}
  async act(_a: Action) {}
  async close() {}
  async crashes() { return { count: 0, signatures: [], excerpt: "", problems: [] }; }
  async observe(): Promise<Observation> {
    const pkg = this.o.front ?? APP;
    const t = (cls: string, text: string, y: number) => el(`android.widget.${cls}`, { text, pkg, bounds: box(0, y, 100, 20) });
    return {
      png: picture(this.o.black ? 0 : 120), width: 108, height: 240, treeSource: "fake", foreground: pkg, focus: null, keyboard: false,
      nodes: [t("TextView", "Welcome back", 10), t("Button", "Sign in", 100), ...(this.o.error ? [t("TextView", this.o.error, 60)] : [])],
    };
  }
}

async function missions(check: Check) {
  // The pilot and the judge share a server; the judge is the one that asks for a schema.
  const judged: string[] = [];
  let issues: Record<string, string>[] = [], script: { name: string; args: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const asked = JSON.parse(body) as { response_format?: unknown };
      res.setHeader("content-type", "application/json");
      if (asked.response_format) {
        judged.push(body);
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ issues, story: "", app_problem: "", achieved: true }) } }] }));
        return;
      }
      const next = script.shift() ?? { name: "answer", args: { content: "done" } };
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: "c", type: "function", function: { name: next.name, arguments: JSON.stringify(next.args) } }] } }], usage: {} }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const tap = { name: "mobile_click", args: { element: "Sign in", x: 460, y: 460 } };
  const card: Mission = { id: "sign-in", app: "fernery", title: "Sign in", persona: "p", goal: "sign in", budget: { steps: 6 } };
  const go = async (app: Form, steps: typeof script, o: Partial<LoopDeps> = {}, m: Mission = card) => {
    script = [...steps];
    judged.length = 0;
    const dir = tempDir("groups-run");
    const deps: LoopDeps = {
      actuator: app, appId: APP, appName: "Fernery", appFile: null, model: { baseUrl: url, model: "pilot" }, judge: null,
      map: new ScreenMap("fernery", path.join(dir, "map")), runDir: dir, night: "n1", log: () => {}, canRunFlows: false, deadline: Date.now() + 60_000, ...o,
    };
    return { r: await runMission(m, deps), deps };
  };
  const checks = (r: { candidates: Candidate[] }) => r.candidates.map((c) => c.check).join();
  const judge = { baseUrl: url, model: "judge" };
  try {
    check("groups(loop): a button that changes nothing twice is a dead control", checks((await go(new Form(), [tap, tap])).r) === "dead_control");
    check("groups(loop): not with the app's error message on the screen", checks((await go(new Form({ error: "Couldn't reach the server." }), [tap, tap])).r) === "");

    issues = [{ class: "raw_error", description: "'null' is shown", where: "top" }];
    const front = await go(new Form({ front: "com.google.android.permissioncontroller" }), [tap, tap, { name: "report_issue", args: { kind: "visual", description: "switches have no names" } }], { judge });
    check("groups(loop): nothing on a permission dialog is filed, and the judge is not asked about it", checks(front.r) === "" && judged.length === 0, `${checks(front.r)} ${judged.length}`);

    const shown = await go(new Form(), [], { judge, condition: "dark+large-text" });
    const c = shown.r.candidates[0];
    check("groups(loop): a visual candidate is grouped by class and condition", c?.group?.parts.join() === "raw_error,dark+large-text", JSON.stringify(c?.group));
    check("groups(loop): at the largest text the judge is asked for squeezed, broken and overprinted words", /squeezed so narrow.*broken in the middle.*printed over each other/.test(judged[0] ?? ""));
    await go(new Form(), [], { judge });
    check("groups(loop): and is not asked otherwise", judged.length === 1 && !judged[0].includes("squeezed so narrow"));

    issues = [];
    const lead = await go(new Form(), [{ name: "report_issue", args: { kind: "visual", description: "the title says null" } }], { judge });
    issues = [{ class: "raw_error", description: "'null' is shown", where: "top" }];
    const conf = await confirm(lead.r.candidates[0], lead.r, lead.deps, 1);
    check("groups(loop): an agent's lead the judge confirms becomes the judge's finding",
      conf.reproduced === 1 && conf.visualClass === "raw_error"
      && identity(conf, "fernery", "touch").fp === fpOf({ check: "visual", screen: conf.screen.id, group: { parts: ["raw_error", ""], perScreen: true, formerKeys: [] } }));

    issues = [];
    const watch: Mission = { ...card, id: "watch", launch_args: ["-uiTestStubCatalog"] };
    const wait = { name: "mobile_go_back", args: {} };
    const real = await go(new Form({ black: true }), [wait, wait]);
    check("groups(loop): a black screen is a blank screen", checks(real.r).includes("blank"), checks(real.r));
    check("groups(loop): on a build with stub clips it is the player", !checks((await go(new Form({ black: true }), [wait, wait], {}, watch)).r).includes("blank"));
  } finally {
    server.close();
  }
}

// ---------------------------------------------------------------------------
// The collector: a verdict outlives the formula it was given under
// ---------------------------------------------------------------------------

export async function runFindingGroupStoreChecks(check: Check): Promise<void> {
  const DRY: IssueOptions = { repos: {}, armed: false, token: undefined, api: "http://127.0.0.1:9", dashUrl: "http://fleet.test", capPerDay: 5 };
  const f = (fp: string, was: string[] = [], over: Partial<ExploreFinding> = {}): ExploreFinding => ({
    fingerprint: fp, ...(was.length ? { previous_fingerprints: was } : {}), app: "fernery", build: "1", platform: "android", device_id: "fake-1", job_id: "j", mission_id: "m",
    check: "visual", severity: "medium", title: "clipped on Home", detail: "", screen: "s", screen_name: "Home", steps: [],
    replay: { kind: "maestro", sha256: null, attempts: 2, reproduced: 2 }, artifacts: {}, ...over,
  });
  const put = (x: ExploreFinding) => { const v = validateFinding(x); if (!v.ok) throw new Error(v.error); return storeFinding(v.finding, DRY); };

  check("groups(store): earlier fingerprints are optional, and checked when sent",
    validateFinding(f("a")).ok && validateFinding(f("a", ["b"])).ok && !validateFinding({ ...f("a"), previous_fingerprints: "b" }).ok
    && !validateFinding({ ...f("a"), previous_fingerprints: [""] }).ok && !validateFinding(f("a", Array.from({ length: 501 }, (_, i) => `${i}`))).ok);

  closeDb();
  const dir = tempDir("groups-db");
  openDb(dir);
  try {
    const ruled = put(f("old-1")).finding;
    setVerdict(ruled.id, "not_a_bug", "that is the design", null);
    const back = put(f("new-1", ["old-0", "old-1"]));
    check("groups(store): a finding ruled on under its old fingerprint does not come back as new",
      !back.isNew && back.finding.id === ruled.id && back.finding.seen_count === 2 && back.finding.verdict === "not_a_bug" && back.finding.verdict_note === "that is the design");
    const later = put(f("new-1"));
    check("groups(store): from then on the new fingerprint is enough", !later.isNew && later.finding.id === ruled.id && later.finding.seen_count === 3);
    check("groups(store): and the old one still works, for a host that has not been updated", put(f("old-1")).finding.id === ruled.id);
    const chained = put(f("newer-1", ["new-1"]));
    check("groups(store): the next change of formula finds it too", !chained.isNew && chained.finding.id === ruled.id);

    const open = put(f("old-2")).finding, real = put(f("old-3")).finding, dup = put(f("old-4")).finding;
    setVerdict(real.id, "real", null, null);
    setVerdict(dup.id, "duplicate", null, real.id);
    const merged = put(f("new-2", ["old-2", "old-3", "old-4"]));
    check("groups(store): of several old findings the real one is it", merged.finding.id === real.id && open.id < real.id, `${merged.finding.id}`);
    check("groups(store): a repeat of a duplicate counts on the original", put(f("new-3", ["old-4"])).finding.id === real.id);

    check("groups(store): two different defects stay two", put(f("new-4", ["old-9"])).isNew && put(f("new-5", ["old-8"])).isNew);
    check("groups(store): another app's or check's finding is never matched",
      put(f("new-6", ["old-1"], { app: "aviary" })).isNew && put(f("new-7", ["old-1"], { check: "goal" })).isNew);
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
}
