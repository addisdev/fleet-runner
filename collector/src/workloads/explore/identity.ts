/**
 * What makes two sightings one finding.
 *
 * The collector merges on a fingerprint, so everything in one has to be the
 * same the next time the same defect is seen. Until 2026-12-25 every check was
 * keyed on the screen and on a message, and three of them on something that
 * moves: the judge's wording of where a defect is, the last screen of a
 * mission, the screen a control was met on. Those checks now have a `group`,
 * the few facts that stay put:
 *
 *   a11y     the kind of problem and the control's id, on whatever screen; the
 *            control's type and label on one screen when it has no id of its own
 *   visual   the screen, the judge's class and the night's condition
 *   goal     the mission and the condition
 *
 * Crashes, ANRs, dead controls, frozen and blank screens keep the formula they
 * had. The fingerprints a finding would have had before (`was`) go along with
 * it, so one that was ruled on under an old one is found again by the
 * collector instead of coming back as new.
 */
import { createHash } from "node:crypto";
import type { A11yNode } from "../../a11y-tree.js";

/** Numbers, hex, ids and quoted strings out of a message, so two of the same crash fingerprint alike. */
export function normalizeMessage(s: string): string {
  return s.toLowerCase()
    .replace(/0x[0-9a-f]+/g, "#").replace(/\b[0-9a-f]{8,}\b/g, "#").replace(/\d+/g, "#")
    .replace(/'[^']*'|"[^"]*"/g, "'…'").replace(/\s+/g, " ").trim().slice(0, 200);
}

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

/** The formula every check used, and most still do. Changing it loses verdicts. */
export function fingerprint(app: string, surface: string, screen: string, check: string, key: string): string {
  // Crashes are fingerprinted without the screen: the same exception reached
  // from two screens is one bug, and splitting it would double the morning
  // list for every crash in shared code.
  const where = check === "crash" || check === "anr" ? "*" : screen;
  return sha1([app, surface, where, check, normalizeMessage(key)].join("|"));
}

/** What a finding is grouped by, for the checks whose message moves between sightings. */
export type Group = {
  /** Compared exactly: `card-1` and `card-2` are two missions. */
  parts: string[];
  /** One finding per screen, or one for the whole app. */
  perScreen: boolean;
  /** The keys `fingerprint` had for this before there were groups. */
  formerKeys: string[];
};

/** The screen ids the map knows: another name of one screen, and all of them. */
export type ScreenIds = { sameAs(id: string): string[]; ids(): string[] };

/** The collector refuses a longer list (LIMITS.previous in findings.ts). */
export const MAX_FORMER = 400;

export function identity(
  c: { check: string; key: string; screen: { id: string }; group?: Group },
  app: string, surface: string, map?: ScreenIds,
): { fp: string; was: string[] } {
  const here = c.screen.id;
  if (c.check === "crash" || c.check === "anr") return { fp: fingerprint(app, surface, here, c.check, c.key), was: [] };
  const twins = (map?.sameAs(here) ?? []).filter((id) => id !== here);
  const g = c.group;
  if (!g) {
    return { fp: fingerprint(app, surface, here, c.check, c.key), was: twins.map((id) => fingerprint(app, surface, id, c.check, c.key)) };
  }
  const grouped = (screen: string) => sha1(["group", app, surface, g.perScreen ? screen : "*", c.check, ...g.parts].join("|"));
  const fp = grouped(here);
  // What is one finding for the app now was one per screen, so the old ones
  // are looked for under every screen the map has.
  const screens = [...new Set([here, ...twins, ...(g.perScreen ? [] : map?.ids() ?? [])])];
  const was = [
    ...(g.perScreen ? twins.map(grouped) : []),
    ...screens.flatMap((id) => g.formerKeys.map((k) => fingerprint(app, surface, id, c.check, k))),
  ];
  return { fp, was: [...new Set(was)].filter((x) => x !== fp).slice(0, MAX_FORMER) };
}

/** The night's condition as part of an identity: order does not matter, and no condition is "". */
export function conditionKey(condition: string | undefined): string {
  return (condition ?? "").split("+").filter((c) => c && c !== "baseline").sort().join("+");
}

/** An a11y finding's key as it was: the message without where the control sat or its exact size. */
export function a11yKey(detail: string): string {
  return detail.replace(/ at -?\d+,-?\d+ \(\d+x\d+\)/, "").replace(/ is \d+x\d+pt,/, " is undersized,");
}

/**
 * Ids that say what a control looks like, not which one it is: Android's own
 * (`android:id/switch_widget` is in every settings row) and the SF Symbol name
 * iOS gives an icon button nobody named. Two of them on two screens are two
 * controls, so the screen stays in their identity.
 */
const SHARED_ID = /^(android:id\/|com\.android\.|(xmark|chevron|arrow|plus|minus|ellipsis|gear|gearshape|magnifyingglass|trash|pencil|heart|star|bell|person|house|info|questionmark|exclamationmark|checkmark|play|pause|speaker|square|circle|line|slider|camera|photo|calendar|clock|bookmark|link|lock|eye|moon|sun|leaf|drop|bolt|flag|tag|folder|doc|paperplane|envelope|phone|video|mic|map|location|cart|gift|bag)(\.[a-z0-9]+)*$)/;

/** `row_12` and `row_7` are the same control in a list. */
const idKey = (id: string) => id.split("/").pop()!.replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, "#").replace(/\d+/g, "#");

/** The identity of an accessibility problem: the kind, and the control it is about. */
export function a11yGroup(check: string, n: A11yNode, detail: string): Group {
  const formerKeys = [a11yKey(detail)];
  if (n.id.trim()) return { parts: [check, `id:${idKey(n.id)}`], perScreen: SHARED_ID.test(n.id), formerKeys };
  const cls = (n.cls.split(".").pop() ?? "").replace(/^XCUIElementType/, "");
  return { parts: [check, cls, normalizeMessage(n.label || n.text)], perScreen: true, formerKeys };
}
