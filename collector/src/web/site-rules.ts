// The rules web-audit judges by, typed. The rules themselves are in
// site-rules.json; nothing here or in audit.ts states a limit or a level.
import rules from "./site-rules.json" with { type: "json" };

export type CheckId = keyof typeof rules.checks;
export type Level = "must" | "should";
type Check = { level: Level; index_only?: boolean; what: string };

export const LIMITS = rules.limits;
export const CRAWLERS = rules.crawlers;
export const RULES_VERSION = rules.version;
export const SKIP_PATHS = rules.skip_paths.map((p) => new RegExp(p));
export const CHECKS = rules.checks as Record<CheckId, Check>;

const chars = (s: string) => [...s.trim()].length;

/** Why a title or a description is the wrong length, or null when it is fine. */
export function lengthProblem(what: "title" | "description", text: string): string | null {
  const n = chars(text);
  const [min, max] = what === "title"
    ? [LIMITS.title_min, LIMITS.title_max]
    : [LIMITS.description_min, LIMITS.description_max];
  return n < min || n > max ? `${what} is ${n} characters; ${min} to ${max} is the rule` : null;
}
