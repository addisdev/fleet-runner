/**
 * The walk: what the tester did at each step and what the app answered, in
 * text, for the judge that decides whether a mission's goal held.
 *
 * The goal judge used to get the last screenshot alone. Most of what a card
 * asks for is not on it: GreenFolio said "Couldn't reach the server. Try again
 * in a moment." at step 10 and the judge, shown step 21, filed the app for
 * never explaining that it was offline (finding 383). What appeared on screen
 * and when is in the trees the loop reads anyway, so it costs nothing to say.
 */
import type { A11yNode } from "../../a11y-tree.js";
import { appNodes } from "./screenmap.js";

export type WalkStep = {
  step: number;
  screen: string;
  /** Text on this look that was not on the one before it. */
  appeared: string[];
  /** What the tester did next, in words. */
  did: string[];
  /** Calls the harness refused; the app never saw these. */
  refused: number;
};

/** The distinct readable texts on a screen, the keyboard's and scroll bars' left out. */
export function visibleTexts(nodes: A11yNode[] | null): string[] {
  const out = new Set<string>();
  for (const n of appNodes(nodes ?? [])) {
    const t = (n.text || n.label).replace(/\s+/g, " ").trim();
    if (t.length >= 2) out.add(t.slice(0, 140));
  }
  return [...out];
}

/**
 * The text on a screen, top to bottom, with "(on)" or "(off)" after what names
 * a switch or a choice, and "(selected)" after an open tab: `Miles (on)`. Compose draws a choice as a control with
 * no text around a text with no state, so a control's name is the first text
 * inside its bounds. A screenshot shows a choice only by its color, and the
 * judge read those wrong (2026-12-27).
 */
export function screenLines(nodes: A11yNode[] | null): string[] {
  const mine = appNodes(nodes ?? []);
  const words = (n: A11yNode) => (n.text || n.label).replace(/\s+/g, " ").trim();
  const state = new Map<A11yNode, string>();
  for (const c of mine) {
    if (!c.checkable && !c.selected) continue;
    const b = c.bounds;
    const name = words(c) ? c : b && mine.find((n) => {
      if (n === c || n.checkable || !words(n) || !n.bounds) return false;
      const x = n.bounds.x + n.bounds.w / 2, y = n.bounds.y + n.bounds.h / 2;
      return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
    });
    if (name) state.set(name, !c.checkable ? " (selected)" : c.checked ? " (on)" : " (off)");
  }
  return mine.filter(words).slice(0, 120).map((n) => `${words(n).slice(0, 140)}${state.get(n) ?? ""}`);
}

/** The app did not carry on from where it was: whatever Back would have returned to is gone. */
export const RESTARTED = "(the app crashed and was restarted)";
export const BROUGHT_BACK = "(the tester left the app, and the harness brought it back)";

/**
 * For each step, where Back led when it was not the screen the tester came
 * from. The harness can work this out and the judge could not: shown the bug
 * garden's Search, whose Back goes to the sign-in page (BG-19), it read past it
 * in three walks out of three.
 */
export function backSurprises(walk: WalkStep[]): Map<number, string> {
  const out = new Map<number, string>();
  let trail: string[] = [];
  for (const [i, w] of walk.entries()) {
    const before = walk[i - 1];
    if (before?.did.some((d) => d === RESTARTED || d === BROUGHT_BACK)) trail = [];
    const top = trail[trail.length - 1], from = trail[trail.length - 2];
    if (top !== w.screen) {
      const back = before?.did.length === 1 && /^(Press back$|Tap "(back|navigate up|zur\u00fcck|atr\u00e1s)\b)/i.test(before.did[0]);
      if (w.screen === from) trail.pop();
      else {
        // Further up the trail is a screen that closed behind the tester (a
        // saved form): not where they came from, but nowhere strange either.
        if (back && from && !trail.includes(w.screen)) out.set(i, `Back on "${top}" did not return to "${from}", where the tester came from. It went to "${w.screen}".`);
        trail.push(w.screen);
      }
    }
  }
  return out;
}

/**
 * The walk as lines for the judge, newest last. Over `max` characters the
 * middle goes first: how a mission started and how it ended both matter, and
 * the middle of a stuck one is usually the same step over and over.
 */
export function walkText(walk: WalkStep[], max = 7000): string {
  const lines: string[] = [];
  let same = 0;
  const surprises = backSurprises(walk);
  for (const [i, w] of walk.entries()) {
    const prev = walk[i - 1];
    if (prev && !w.appeared.length && prev.screen === w.screen && prev.did.join() === w.did.join() && prev.refused === w.refused) { same++; continue; }
    if (same) { lines.push(`  (the same again, ${same} more time${same > 1 ? "s" : ""})`); same = 0; }
    lines.push([
      `Step ${w.step}, on "${w.screen}".`,
      surprises.has(i) ? `UNEXPECTED: ${surprises.get(i)}` : "",
      w.appeared.length ? `Appeared: ${w.appeared.slice(0, 14).join(" | ")}.` : "Nothing new appeared.",
      w.did.length ? `Tester: ${w.did.join("; ")}.` : "",
      w.refused ? `(${w.refused} action${w.refused > 1 ? "s" : ""} refused by the test harness; the app never received ${w.refused > 1 ? "them" : "it"}.)` : "",
    ].filter(Boolean).join(" "));
  }
  if (same) lines.push(`  (the same again, ${same} more time${same > 1 ? "s" : ""})`);
  let cut = 0;
  while (lines.join("\n").length > max && lines.length > 4) { lines.splice(Math.floor(lines.length / 2), 1); cut++; }
  if (cut) lines.splice(Math.floor(lines.length / 2), 0, `  (${cut} steps left out)`);
  return lines.join("\n");
}
