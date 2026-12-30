/**
 * The screen map: every screen of an app the explorer has seen, across nights.
 *
 * A screen's identity is what is ON it structurally -- the ids and classes of
 * its controls and its short static labels -- not what it looks like. A plant
 * list with three plants and a plant list with thirty are the same screen; a
 * clock ticking in the corner does not make a new one. What was typed into a
 * field, the keyboard, the system's own bars and a picture's dark or light
 * variant are left out for the same reason. Two observations are the same screen
 * when their token sets overlap by at least 60% (Jaccard), and the picture hash
 * decides only when there is no tree to read. Further down a page that was only
 * scrolled is still that screen.
 *
 * What the map is for:
 *
 *   - novelty: the model is told whether the screen in front of it has been
 *     seen before, how often, and which screens it has not reached yet this
 *     run, which is what turns a random walk into exploration;
 *   - names: findings and the morning list say "Plant detail", not a hash;
 *   - memory: it lives in a JSON file on the executor host and grows night
 *     over night, so the second night starts knowing the first night's map.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { A11yNode } from "../../a11y-tree.js";
import { hamming } from "./image.js";

export type ScreenEntry = {
  id: string;
  name: string;
  tokens: string[];
  hash: string | null;
  firstSeen: string;
  lastSeen: string;
  visits: number;
  /** Nights (job ids) the screen was seen on; capped. */
  nights: string[];
  /** Ids of entries that turned out to be this screen: findings are filed under them. */
  aliases?: string[];
};

type MapFile = { version: 1; app: string; screens: ScreenEntry[] };

const STATE_DIR = process.env.FLEET_STATE_DIR ?? path.join(os.homedir(), ".fleet");

/**
 * The app's own nodes: without the on-screen keyboard, scroll bars, the status
 * bar, the menu iOS floats over a text field, and Safari's toolbar around a web
 * page opened in the app.
 *
 * iOS puts them all in the app's tree. The keyboard made one form two screens (the
 * GreenFolio sign-in form with and without it, so each of its bugs was filed
 * twice), and its autofill key was filed as the app's unlabelled control. A
 * scroll bar is an element whose VALUE is how far the list is scrolled ("24%"),
 * which read as text. Android's dump has none of
 * them, so nothing changes there.
 *
 * The list is in document order with depths, so a subtree is the run of deeper
 * nodes that follows its root.
 */
export function appNodes(nodes: A11yNode[]): A11yNode[] {
  const out: A11yNode[] = [];
  let skip = -1;
  const safari = nodes.some((n) => SAFARI.test(n.id));
  for (const n of nodes) {
    if (skip >= 0 && n.depth > skip) continue;
    skip = -1;
    if (isKeyboardRoot(n) || isScrollBar(n) || isStatusBar(n) || isEditMenu(n) || /^kb-/.test(n.id)) { skip = n.depth; continue; }
    if (safari && (SAFARI.test(n.id) || SAFARI_BUTTON.test(n.id))) { skip = n.depth; continue; }
    if (n.bounds && KEYBOARD_KEYS.has(n.id) && /^(Button|Key)$/.test(n.cls)) { skip = n.depth; continue; }
    out.push(n);
  }
  return out;
}

/** The keyboard, its suggestion bar, and the keys iOS draws beside it. */
export const isKeyboardRoot = (n: A11yNode) => n.cls === "Keyboard" || /^(inputView|SystemInputAssistantView|UIKeyboardLayoutStar Preview)$/.test(n.id);
const KEYBOARD_KEYS = new Set(["dictation"]);
const isScrollBar = (n: A11yNode) => /^(vertical|horizontal) scroll bar\b/i.test(n.label);
const isStatusBar = (n: A11yNode) => n.cls === "StatusBar";
/** The bubble over a text field. Only its own words: an app's menu has MenuItems too. */
const isEditMenu = (n: A11yNode) => (n.cls === "MenuItem" && /^(cut|copy|paste|select( all)?|look up|translate|search web|autofill)$/i.test(n.label.trim()))
  || (/^(Button|Menu|MenuItem|Other)$/.test(n.cls) && /^autofill$/i.test(n.label.trim()));
/** What only an in-app Safari page has, and the buttons that are Safari's when it is there. */
const SAFARI = /^(TopBrowserBar|BottomBrowserToolbar|OpenInSafariButton|CapsuleViewController)$/;
const SAFARI_BUTTON = /^(URL|ReloadButton|StopReloadButton|PageFormatMenuButton|ShareButton|BackButton|ForwardButton|TabBarItemTitle)$/;

/** Holds what a person types. "TextView" bare is iOS's; Android's TextView is a label. */
const isField = (n: A11yNode) => /(EditText|TextField|SearchField)$/.test(n.cls) || /^(XCUIElementType)?TextView$/.test(n.cls);
const isPicture = (n: A11yNode) => /Image(View)?$/.test(n.cls);
/** `logo-dark` and `logo-light` are one picture. */
const withoutTheme = (s: string) => s.replace(/(?<=[a-z0-9])[-_. ]?(?:(?<=[-_. ])(?:dark|light)|(?:Dark|Light))$/, "");

/**
 * A reading rather than a title: a percentage, a time, an amount, a duration.
 * "24%", "9:41", "$76.59", "−21 min", "7 h 17 min". Such text changes between
 * visits, so it cannot name a screen.
 */
export function isReading(s: string): boolean {
  const t = s.trim();
  return /\d/.test(t)
    && t.replace(/\b(h|hr|hrs|m|min|mins|s|sec|ms|am|pm|bpm|km|mi|kg|lb|kcal)\b/gi, "").replace(/[\d\s.,:;%+\-\u2212\u2013/\u00b0$\u20ac\u00a3~<>()\u00b7]/g, "") === "";
}

/**
 * The tokens a screen is identified by.
 *
 * Numbers, dates, prices and anything long are dropped: they are content, and
 * content changes between visits to the same screen. Resource ids are kept
 * whole because they are the most stable thing an Android screen has; on iOS
 * the accessibility identifiers play the same part.
 */
export function screenTokens(nodes: A11yNode[]): string[] {
  const out = new Set<string>();
  for (const n of appNodes(nodes)) {
    if (n.id) out.add(`id:${withoutTheme(n.id.split("/").pop()!)}`);
    const cls = (n.cls.split(".").pop() ?? "").replace(/^XCUIElementType/, "");
    if (n.tappable && cls) out.add(`tap:${cls}`);
    // A field's text is what was typed, or the hint that typing replaced.
    for (const t of [isField(n) ? "" : n.text, n.label]) {
      const s = isPicture(n) ? withoutTheme(t.trim()) : t.trim();
      if (s.length < 2 || s.length > 32) continue;
      if (/\d/.test(s)) continue;
      out.add(`t:${s.toLowerCase()}`);
    }
  }
  return [...out].sort();
}

export function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  const sb = new Set(b);
  let inter = 0;
  for (const t of a) if (sb.has(t)) inter++;
  return inter / (a.length + b.length - inter);
}

/**
 * A readable name: the most title-like text near the top of the screen.
 *
 * Plain text comes before pictures and controls, or a sign-in screen is called
 * after its logo ("AppMark") or its biggest button. Among equals the largest in
 * the top quarter wins, which in practice is the app bar title. Falls back to
 * the first short label anywhere, then to the id. Scroll bars, the status bar,
 * the keyboard, bare readings and what is typed in a field are never a name.
 */
export function screenName(nodes: A11yNode[] | null, height: number, fallback: string): string {
  return titleOf(nodes, height)?.name ?? fallback;
}

function titleOf(all: A11yNode[] | null, height: number): { name: string; plain: boolean } | null {
  if (!all) return null;
  const nodes = appNodes(all);
  const plain = plainText(nodes);
  const say = (n: A11yNode) => (n.text || n.label).trim();
  const named = nodes.filter((n) => !isField(n) && !isReading(say(n)));
  const candidates = named.filter((n) => n.bounds && n.bounds.y < height * 0.25 && n.bounds.y > height * 0.02
    && say(n).length >= 2 && say(n).length <= 40 && !/^\d+[:.]\d+/.test(say(n)));
  candidates.sort((a, b) => Number(plain.has(b)) - Number(plain.has(a)) || b.bounds!.h - a.bounds!.h || a.bounds!.y - b.bounds!.y);
  const pick = candidates[0] ?? named.find((n) => say(n).length >= 3 && say(n).length <= 40);
  return pick ? { name: say(pick), plain: plain.has(pick) } : null;
}

/** The nodes that are neither a control, nor inside one, nor a picture. */
function plainText(nodes: A11yNode[]): Set<A11yNode> {
  const out = new Set<A11yNode>();
  let control = -1;
  for (const n of nodes) {
    if (control >= 0 && n.depth > control) continue;
    control = n.tappable ? n.depth : -1;
    if (!n.tappable && !isPicture(n)) out.add(n);
  }
  return out;
}

/** Whether `name` is a control's or a picture's on this screen and nobody else's. */
function borrowedName(nodes: A11yNode[], name: string): boolean {
  const own = appNodes(nodes), plain = plainText(own);
  const with_ = own.filter((n) => [n.text, n.label].some((t) => t.trim() === name));
  return with_.length > 0 && !with_.some((n) => plain.has(n));
}

export class ScreenMap {
  private file: string;
  private data: MapFile;
  private dirty = false;
  /** Screens seen in this run, in order of first visit. */
  readonly seenThisRun: string[] = [];

  constructor(readonly app: string, dir = path.join(STATE_DIR, "explore", app.replace(/[^\w.-]/g, "_"))) {
    mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "screenmap.json");
    this.data = { version: 1, app, screens: [] };
    if (existsSync(this.file)) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, "utf8")) as MapFile;
        if (parsed.version === 1 && Array.isArray(parsed.screens)) this.data = parsed;
        this.fold();
      } catch { /* a corrupt map is rebuilt; it is a cache of observations, not a record */ }
    }
  }

  get size() { return this.data.screens.length; }

  /**
   * Entries that are one screen, made one. Earlier versions counted typed text
   * and dark pictures, so an old map can hold a screen several times and each
   * night's findings went to whichever matched best. The oldest id stays and
   * the others become its aliases. At 80% overlap, well above what `identify`
   * calls the same screen.
   */
  private fold() {
    const kept: ScreenEntry[] = [];
    for (const s of this.data.screens) {
      s.tokens = [...new Set(s.tokens.filter((t) => !/^t:\S+@\S+$/.test(t)).map((t) => (t.startsWith("id:") ? withoutTheme(t) : t)))].sort();
      const twin = s.tokens.length >= 4 ? kept.find((k) => jaccard(k.tokens, s.tokens) >= 0.8) : undefined;
      if (!twin) { kept.push(s); continue; }
      twin.aliases = [...new Set([...(twin.aliases ?? []), s.id, ...(s.aliases ?? [])])];
      twin.visits += s.visits;
      if (s.lastSeen > twin.lastSeen) twin.lastSeen = s.lastSeen;
      twin.nights = [...new Set([...twin.nights, ...s.nights])].slice(-30);
      this.dirty = true;
    }
    this.data.screens = kept;
  }

  private last: { entry: ScreenEntry; tokens: string[] } | null = null;
  /** Parts of a screen reached by scrolling, by screen id: what was on each. */
  private parts = new Map<string, string[][]>();

  /**
   * Which screen this is; adds it to the map when it is new.
   * `newEver` is new to the map; `newThisRun` is new tonight.
   *
   * `continues` says that since the last look the page was only scrolled or
   * typed on. A look that would otherwise be a new screen is then the same one,
   * as long as something of the last look is still there. `look` names the part
   * of the screen: the id itself, or the id and a number further down a page,
   * so that each part is still checked once.
   */
  identify(nodes: A11yNode[] | null, hash: string, height: number, night: string, continues = false): { entry: ScreenEntry; newEver: boolean; newThisRun: boolean; look: string; newPart: boolean } {
    const tokens = nodes ? screenTokens(nodes) : [];
    let best: ScreenEntry | null = null, bestScore = 0;
    for (const s of this.data.screens) {
      const score = tokens.length && s.tokens.length
        ? jaccard(tokens, s.tokens)
        : (s.hash && hamming(hash, s.hash) <= 10 ? 0.99 : 0);
      if (score > bestScore) { bestScore = score; best = s; }
    }
    const now = new Date().toISOString();
    let newEver = false, part = 0, newPart = false;
    if (continues && bestScore < 0.6 && tokens.length && this.last && jaccard(tokens, this.last.tokens) >= 0.3) {
      best = this.last.entry;
      const seen = this.parts.get(best.id) ?? [];
      const at = seen.findIndex((t) => jaccard(t, tokens) >= 0.6);
      newPart = at < 0;
      part = (newPart ? seen.push(tokens) : at + 1);
      this.parts.set(best.id, seen);
    } else if (!best || bestScore < 0.6) {
      newEver = true;
      const id = createHash("sha1").update(tokens.join("|") || hash).digest("hex").slice(0, 10);
      best = { id, name: screenName(nodes, height, `screen ${id.slice(0, 4)}`), tokens, hash, firstSeen: now, lastSeen: now, visits: 0, nights: [] };
      this.data.screens.push(best);
    } else if (tokens.length > best.tokens.length && bestScore > 0.8) {
      // A richer view of the same screen (a list that loaded more rows)
      // becomes its identity, so the next match is stricter, not looser.
      best.tokens = tokens;
    }
    // A name an earlier version took from a scroll bar ("24%") is replaced the
    // next time the screen is seen; the id, which findings are keyed by, stays.
    if (nodes && isReading(best.name)) best.name = screenName(nodes, height, `screen ${best.id.slice(0, 4)}`);
    const newThisRun = !this.seenThisRun.includes(best.id);
    // A name an earlier version took from the logo or a button, once a night.
    if (nodes && newThisRun && !newEver && borrowedName(nodes, best.name)) {
      const title = titleOf(nodes, height);
      if (title?.plain) best.name = title.name;
    }
    best.visits++;
    best.lastSeen = now;
    if (!best.nights.includes(night)) best.nights = [...best.nights, night].slice(-30);
    if (newThisRun) this.seenThisRun.push(best.id);
    this.dirty = true;
    this.last = { entry: best, tokens };
    return { entry: best, newEver, newThisRun, look: part ? `${best.id}~${part}` : best.id, newPart };
  }

  private looked = new Set<string>();
  /** True the first time this run asks about `key`: what the visual judge has not looked at yet. */
  firstLook(key: string): boolean {
    if (this.looked.has(key)) return false;
    this.looked.add(key);
    return true;
  }

  /** Screens the map knows that this run has not reached yet, most-visited first. */
  unvisited(limit = 8): ScreenEntry[] {
    return this.data.screens
      .filter((s) => !this.seenThisRun.includes(s.id))
      .sort((a, b) => b.visits - a.visits)
      .slice(0, limit);
  }

  byId(id: string): ScreenEntry | undefined {
    return this.data.screens.find((s) => s.id === id) ?? this.data.screens.find((s) => s.aliases?.includes(id));
  }

  /** Every id this screen has had. */
  sameAs(id: string): string[] {
    const s = this.byId(id);
    return s ? [s.id, ...(s.aliases ?? [])] : [id];
  }

  /** Every screen id there is or was, the latest seen first. */
  ids(): string[] {
    return [...this.data.screens].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen)).flatMap((s) => [s.id, ...(s.aliases ?? [])]);
  }

  /** Written atomically, so a killed executor cannot leave half a map. */
  save() {
    if (!this.dirty) return;
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    renameSync(tmp, this.file);
    this.dirty = false;
  }
}
