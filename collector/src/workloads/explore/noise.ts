/**
 * What the checks must not file: things on the screen that are not the app's,
 * and things that look wrong in one picture and are not.
 *
 * On 2026-12-25 a person ruled on 114 open findings and called 91 of them no
 * bug or the explorer's own mistake. Each rule here is one of the reasons.
 * They read the tree and the harness's own facts, not the model's opinion, and
 * each leaves a finding alone when the tree cannot say.
 */
import type { A11yNode } from "../../a11y-tree.js";
import { ownNodes } from "./leash.js";
import { appNodes, isKeyboardRoot } from "./screenmap.js";
import type { Observation } from "./types.js";

type Box = NonNullable<A11yNode["bounds"]>;

// ---------------------------------------------------------------------------
// Whose screen it is
// ---------------------------------------------------------------------------

/**
 * Is the app under test what this look shows? A permission dialog, Health
 * Connect and the home screen may be in front without the agent having left
 * the app (leash.ts), but they are not the app's to answer for. Null from the
 * platform means it cannot say, and the look is then the app's; so is one with
 * the keyboard in front. A tree in which every node names another package was
 * read from something else, whatever the platform said a moment before.
 */
export function ownLook(o: Pick<Observation, "nodes" | "foreground">, appId: string): boolean {
  if (o.foreground && o.foreground !== appId && !/inputmethod|keyboard/i.test(o.foreground)) return false;
  const named = (o.nodes ?? []).filter((n) => n.pkg);
  return named.length === 0 || named.some((n) => n.pkg === appId);
}

/** The nodes on this look that the app drew: no system dialog, keyboard, status bar or browser toolbar. */
export const appsOwn = (o: Observation, appId: string): A11yNode[] => (o.nodes ? appNodes(ownNodes(o.nodes, o.foreground, appId)) : []);

// ---------------------------------------------------------------------------
// Dead controls
// ---------------------------------------------------------------------------

/** Where the on-screen keyboard starts, or null when none is up. */
export function keyboardTop(o: Pick<Observation, "nodes" | "keyboard" | "width" | "height">): number | null {
  const tops = (o.nodes ?? []).filter((n) => isKeyboardRoot(n) && n.bounds && n.bounds.w > 0 && n.bounds.h > 0).map((n) => n.bounds!.y);
  if (tops.length) return Math.min(...tops);
  // Android says that a keyboard is up and not where; it takes about the lower 40%.
  return o.keyboard === true ? o.height * (o.width > o.height ? 0.45 : 0.6) : null;
}

const ERROR = /\b(could\s?n[o'’]?t|could not|went wrong|try again|invalid|incorrect|error|(no|check your) (internet|network|connection)|you(['’]re| are) offline)\b/i;
/** Also how a form explains itself before anyone has made a mistake, so these count only once they have appeared. */
const COMPLAINT = /\b(failed|required|must|enter (a|an|your)|please|at least \d+|too (short|long)|not (valid|found|recogni[sz]ed)|missing|can['’]?t|cannot|wrong|offline)\b/i;

/** An error message in plain sight. `atFirst` is the text the screen had when the mission first came to it. */
export function errorShown(nodes: A11yNode[], atFirst?: ReadonlySet<string>): string | null {
  for (const n of nodes) {
    const t = (n.text || n.label).replace(/\s+/g, " ").trim();
    if (n.tappable || t.length < 6) continue;
    if (ERROR.test(t) || (atFirst && !atFirst.has(t.slice(0, 140)) && COMPLAINT.test(t))) return t;
  }
  return null;
}

/** Why a tap that changed nothing is not a dead control, or null when it may be one. */
export function deadTapExcuse(look: Observation, own: A11yNode[], point: { x: number; y: number }, atFirst?: ReadonlySet<string>): string | null {
  const top = keyboardTop(look);
  if (top !== null && point.y >= top) return "the tap landed on the keyboard";
  const said = errorShown(own, atFirst);
  return said ? `the app is already showing "${said.slice(0, 80)}"` : null;
}

// ---------------------------------------------------------------------------
// The visual judge
// ---------------------------------------------------------------------------

export type Seen = { nodes: A11yNode[] | null; width: number; height: number };
type Issue = { cls: string; description: string; where: string };

const LAYOUT = new Set(["overlap", "clipped", "broken_layout", "low_contrast", "empty_state"]);
const NOT_THE_APPS = [
  /\bauto-?fill (menu|pop-?up|bubble|suggestion|prompt|bar|button)/i,
  /\bsafari(['’]s)? (tool|address|url|navigation) ?bar\b/i, /\bbrowser(['’]s)? (tool|address|url) ?bar\b/i,
  /\b(permissions?|system) (dialog|prompt|alert|pop-?up)\b/i,
  /\bhealth connect\b.*\b(screen|page|dialog)\b/i,
  /\b(apple tv|phone|device|tvos|system)(['’]s)? home screen\b/i,
];
const STATUS_BAR = /\bstatus bar\b/i;

/**
 * Something the system drew. A heading that runs under the status bar is the
 * app's own mistake, so an overlap that names the bar is kept.
 */
export function notTheApps(i: Issue): boolean {
  if (!LAYOUT.has(i.cls)) return false;
  const said = `${i.description} ${i.where}`;
  return NOT_THE_APPS.some((re) => re.test(said)) || (i.cls !== "overlap" && STATUS_BAR.test(said));
}

/** What the judge put in quotation marks: the text it says is wrong. */
export function quoted(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(/(?<![\p{L}\p{N}])(?:'(.+?)'|"(.+?)"|‘(.+?)’|“(.+?)”)(?![\p{L}\p{N}])/gu)) {
    const q = (m[1] ?? m[2] ?? m[3] ?? m[4]).replace(/(…|\.{3})$/, "").replace(/\s+/g, " ").trim().toLowerCase();
    if (q.length >= 3) out.push(q);
  }
  return out;
}

/** The innermost nodes that carry `q`; a row that repeats its text's words is left out. */
function carrying(nodes: A11yNode[], q: string): number[] {
  const has = (n: A11yNode) => [n.text, n.label, n.value].some((t) => t.replace(/\s+/g, " ").toLowerCase().includes(q));
  const hits = nodes.flatMap((n, i) => (n.bounds && has(n) ? [i] : []));
  return hits.filter((i) => !hits.some((j) => j > i && within(nodes, j, i)));
}

/** Whether node `j` is in node `i`'s subtree: the run of deeper nodes after it. */
function within(nodes: A11yNode[], j: number, i: number): boolean {
  if (j <= i) return false;
  for (let k = i + 1; k <= j; k++) if (nodes[k].depth <= nodes[i].depth) return false;
  return true;
}

function ancestors(nodes: A11yNode[], i: number): A11yNode[] {
  const out: A11yNode[] = [];
  let d = nodes[i].depth;
  for (let k = i - 1; k >= 0 && d > 0; k--) if (nodes[k].depth < d) { d = nodes[k].depth; out.push(nodes[k]); }
  return out;
}

const scrolls = (n: A11yNode) => !!n.bounds && (n.scrollable === true || /(^|\.)(Horizontal|Nested)?ScrollView$/.test(n.cls));

/** Cut by scrolling: at the edge of a page that goes on, under a bar at the bottom, or at the end of a sideways row. */
function cutByScrolling(nodes: A11yNode[], i: number, w: number, h: number): boolean {
  const n = nodes[i].bounds!, up = ancestors(nodes, i);
  const tol = Math.max(4, h * 0.01);
  for (const c of up.filter(scrolls)) {
    const b = c.bounds!;
    if (b.h < h * 0.25 && b.w >= w * 0.5) {
      // A chip counts whole: its text can stop short of the edge its end is cut at.
      const chip = up.slice(0, up.indexOf(c)).find((a) => a.tappable && a.bounds)?.bounds;
      if ([n, ...(chip ? [chip] : [])].some((x) => x.x + x.w >= Math.min(b.x + b.w, w) - 1 || x.x <= Math.max(b.x, 0) + 1)) return true;
      continue;
    }
    if (b.h < h * 0.25) continue;
    if (n.y + n.h >= Math.min(b.y + b.h, h) - tol || n.y <= Math.max(b.y, 0) + tol) return true;
    const page = nodes.indexOf(c);
    const bar = nodes.some((o, k) => {
      const x = o.bounds;
      return !!x && !up.includes(o) && !within(nodes, k, page) && x.w >= w * 0.8 && x.h > 0 && x.h < h * 0.25
        && x.y > h * 0.6 && n.y < x.y + x.h && n.y + n.h > x.y;
    });
    if (bar) return true;
  }
  return false;
}

/** The open dialog: an alert in the tree, or an Android dialog, whose window is all that is dumped and is smaller than the screen. */
function dialogOf(nodes: A11yNode[], w: number, h: number): { root: number; alone: boolean } | null {
  const root = nodes[0];
  const b: Box | null = root?.bounds ?? null;
  // On its side, a phone's window can also be narrowed by the camera and the navigation bar.
  if (root?.pkg && b && b.w > 0 && (b.w < w * (w > h ? 0.8 : 0.97) || b.y > h * 0.15)) return { root: 0, alone: true };
  const i = nodes.findIndex((n) => /^(XCUIElementType)?(Alert|Sheet|Popover)$/.test(n.cls) && n.bounds && n.bounds.w > 0 && n.bounds.h > 0);
  return i < 0 ? null : { root: i, alone: false };
}

/**
 * Whether what the judge calls clipped (or dimmed, or overlapped) is only
 * scrolled, or behind a dialog. Decided by finding the text it quotes in the
 * tree; every quoted text that is there has to be excused, and a report that
 * quotes nothing the tree has is kept.
 */
export function onlyScrolledOrBehind(i: Issue, v: Seen): boolean {
  if (!["clipped", "overlap", "low_contrast"].includes(i.cls) || !v.nodes?.length) return false;
  const nodes = v.nodes, quotes = quoted(i.description);
  if (!quotes.length) return false;
  const spots = quotes.map((q) => carrying(nodes, q));
  const dialog = dialogOf(nodes, v.width, v.height);
  if (dialog) {
    const inDialog = (k: number) => dialog.alone || k === dialog.root || within(nodes, k, dialog.root);
    if (!spots.flat().some(inDialog) && (dialog.alone || spots.some((s) => s.length))) return true;
  }
  if (i.cls !== "clipped") return false;
  const found = spots.filter((s) => s.length);
  return found.length > 0 && found.flat().every((k) => cutByScrolling(nodes, k, v.width, v.height));
}

// ---------------------------------------------------------------------------
// Builds that play no video
// ---------------------------------------------------------------------------

/** The launch argument that gives an app a catalog of stub clips: its player stays black. */
export const usesStubClips = (launchArgs: string[] | undefined): boolean => (launchArgs ?? []).some((a) => /^-?uiTestStubCatalog(=|$)/.test(a));

const BLACK_PLAYER = [
  /\bblack\b[^.;]{0,30}\b(player|video|screen|picture|area|frame)\b/i,
  /\b(player|video|screen|picture|area)\b[^.;]{0,30}\bblack\b/i,
  /\b(blank|empty)\b[^.;]{0,20}\b(player|video|picture)\b|\b(player|video|picture)\b[^.;]{0,20}\b(blank|empty)\b/i,
  /\b(not|never|n['’]t|fail(s|ed)? to)( \w+){0,2} (play(s|ed|ing)?|playback)\b/i,
  /\bno (video|picture|footage|playback)\b/i,
  /\b(video|picture|playback|stream|clip)\b (is|was|did|does|has|had)?\s?(not|never|n['’]t) (play|start|load|show|display|visible|appear)/i,
];
const aboutThePlayer = (s: string) => BLACK_PLAYER.some((re) => re.test(s));

/** With stub clips, a player that shows nothing is the build, not a bug. */
export function onlyTheStubPlayer(cls: string, description: string): boolean {
  return ["empty_state", "broken_layout", "placeholder"].includes(cls) && aboutThePlayer(description);
}

/** The same for the goal judge's account: every sentence of it is about the player showing nothing. */
export function problemIsTheStubPlayer(problem: string): boolean {
  const parts = problem.split(/[.;]\s+|\n/).map((s) => s.trim()).filter(Boolean);
  return parts.length > 0 && parts.every(aboutThePlayer);
}
