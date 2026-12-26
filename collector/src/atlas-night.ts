/**
 * The Screen Atlas, once per build, from a host's night queue.
 *
 * The atlas workload has no trigger of its own: somebody has to queue it for
 * each version, and after the first version nobody did. This is the trigger.
 * Each night it asks, for every app in its list, "is there a build I have not
 * photographed?" and does nothing when the answer is no. Several builds in one
 * day are one capture, of the newest.
 *
 *   <root>/captures/<YYYY-MM-DD>/<folder>/<screen>__<variant>.png
 *   <root>/captures/<YYYY-MM-DD>/<folder>/status.json      written last
 *   <root>/state.json                                      the last build per folder
 *
 * An app is photographed one of two ways:
 *   - `walk`: the app's own screen walk through its atlas recipe (src/atlas.ts),
 *     from a checkout of the exact commit the build was made from;
 *   - `launches`: a simulator build another job already made, started once per
 *     screen with a debug launch argument. No build and no walk, which is what
 *     makes a TV app cheap: its remote is slow and easy to get lost with.
 *
 * Every simulator is made for the run and deleted after it, so no signed-in
 * account can be on it, and each app must say in `household` whose data its
 * screens show. The decisions are here and tested without a device
 * (workloads/atlas/night.test.ts); scripts/atlas-night.ts is the command.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import type { AtlasEntry } from "./atlas.js";

export type Trigger =
  /** The newest successful run of a release workflow started by hand (a tag's own release is a push). */
  | { kind: "tester-build"; repo: string; workflow: string }
  /** The build nightly-builds.sh left in `dir` tonight: `.uploaded/<name>` names it, `<name>-<sha>.zip` is it. */
  | { kind: "night-build"; dir: string; name: string };

export type NightApp = {
  /** The folder its pictures go into, e.g. "homelake". */
  folder: string;
  app: string;
  /** What the pictures were taken on, in words a reader uses: iPhone, Apple TV. */
  platform: string;
  /** Whose data the screens show. Required: a capture nobody can vouch for is not taken. */
  household: string;
  trigger: Trigger;
  /** The simulator to make: a simctl device type, and the runtime family (iOS, tvOS). */
  device_type: string;
  runtime: "iOS" | "tvOS";
  /** The walk's limit in minutes, its build included. */
  minutes: number;
  /** Fewer pictures than this are not published, and the build is tried once more. */
  min_pictures: number;
  walk?: {
    recipe: string; platform: string; env?: Record<string, string>; ports?: number[];
    /**
     * A line of the walk's output that ends it there: `until` as finished (its later parts are not wanted every
     * build), `give_up` as failed. The first must be proof that the wanted part passed, not that the next one began.
     */
    until?: string; give_up?: string;
  };
  launches?: { args: string[]; screens: { screen: string; args?: string[]; wait?: number }[] };
  /** [pattern, replacement] over the atlas's screen names, in order. */
  rename?: [string, string][];
  /** Screens matching this are not kept. */
  leave_out?: string;
};

export type NightConfig = { schema: 1; root: string; keep: number; min_free_gb: number; apps: NightApp[] };

export type Build = { id: string; commit: string | null; at: string | null; file?: string };
export type FolderState = { build: string; attempts: number; done: boolean; at: string };
export type State = Record<string, FolderState>;

/** What the reader needs, beside the pictures. `finished` is last: without it the folder is not ready. */
export type CaptureStatus = {
  schema: 1;
  tool: "atlas-night";
  app: string;
  platform: string;
  household: string;
  build: string;
  commit: string | null;
  built: string | null;
  device: string;
  started: string;
  finished: string;
  minutes: number;
  pictures: number;
  /** False when the walk stopped early: a screen missing here is not a screen that went away. */
  complete: boolean;
  error: string | null;
};

const FOLDER = /^[a-z0-9][a-z0-9-]*$/;
const DATE = /^\d{4}-\d\d-\d\d$/;
/** A build whose walk failed is tried on one more night, then left alone until the next build. */
export const MAX_ATTEMPTS = 2;

export const home = (p: string) => p.replace(/^~(?=\/|$)/, os.homedir());

export function loadNight(file: string): NightConfig {
  const c = JSON.parse(readFileSync(file, "utf8")) as NightConfig;
  if (c.schema !== 1) throw new Error(`${file}: schema must be 1`);
  if (!Number.isInteger(c.keep) || c.keep < 1) throw new Error(`${file}: keep must be 1 or more`);
  const seen = new Set<string>();
  for (const a of c.apps) {
    if (!FOLDER.test(a.folder ?? "")) throw new Error(`${file}: folder ${JSON.stringify(a.folder)} must match ${FOLDER}`);
    if (seen.has(a.folder)) throw new Error(`${file}: folder ${a.folder} is listed twice`);
    seen.add(a.folder);
    if (!a.household?.trim()) throw new Error(`${file}: ${a.folder} does not say whose data its screens show (household)`);
    if (!a.walk === !a.launches) throw new Error(`${file}: ${a.folder} needs exactly one of walk and launches`);
    if (a.walk && a.trigger.kind !== "tester-build") throw new Error(`${file}: ${a.folder} walks a checkout, so its trigger must name a commit (tester-build)`);
    if (a.launches && a.trigger.kind !== "night-build") throw new Error(`${file}: ${a.folder} starts a ready-made build, so its trigger must be night-build`);
    if (!(a.minutes > 0)) throw new Error(`${file}: ${a.folder} has no limit in minutes`);
    if (!(a.min_pictures > 0)) throw new Error(`${file}: ${a.folder} does not say how few pictures are too few (min_pictures)`);
  }
  return { ...c, root: home(c.root) };
}

/** The newest finished tester build in GitHub's answer (`actions/workflows/<file>/runs`). */
export function newestTesterBuild(answer: unknown): Build | null {
  const runs = (answer as { workflow_runs?: Record<string, unknown>[] }).workflow_runs ?? [];
  const ok = runs.filter((r) => r.event === "workflow_dispatch" && r.conclusion === "success" && /^[0-9a-f]{40}$/.test(String(r.head_sha)));
  ok.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const r = ok[0];
  return r ? { id: `run-${r.id}`, commit: String(r.head_sha), at: String(r.created_at) } : null;
}

/** The build the night's build job left, or null when it left none. */
export function nightBuild(dir: string, name: string): Build | null {
  const stamp = path.join(home(dir), ".uploaded", name);
  if (!existsSync(stamp)) return null;
  const id = readFileSync(stamp, "utf8").trim();
  const sha = /-([0-9a-f]{7,40})$/.exec(id)?.[1];
  const file = sha ? path.join(home(dir), `${name}-${sha}.zip`) : "";
  return sha && existsSync(file) ? { id, commit: sha, at: null, file } : null;
}

/**
 * How long a walk waits before it starts, in seconds: until just after midnight when it could still be running then,
 * else 0. An app says today and yesterday, so a set taken across midnight shows two different days.
 */
export function midnightWait(now: Date, minutes: number): number {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 30);
  const left = (next.getTime() - now.getTime()) / 1000;
  return left < minutes * 60 + 30 ? Math.ceil(left) : 0;
}

export type Decision = { go: boolean; why: string };

/** Whether tonight photographs this build. Two builds of one commit are one set of pictures. */
export function decide(build: Build | null, last: FolderState | undefined): Decision {
  if (!build) return { go: false, why: "no build to photograph" };
  const key = build.commit ?? build.id;
  if (!last || last.build !== key) return { go: true, why: `new build ${build.id}` };
  if (last.done) return { go: false, why: `${build.id} was photographed on ${last.at}` };
  if (last.attempts >= MAX_ATTEMPTS) return { go: false, why: `${build.id} failed ${last.attempts} times; waiting for the next build` };
  return { go: true, why: `${build.id} again: the last try got too few pictures` };
}

export function readState(root: string): State {
  try { return JSON.parse(readFileSync(path.join(root, "state.json"), "utf8")) as State; } catch { return {}; }
}

/** Written before the capture as an attempt and after it as done, so a run that is killed still counts. */
export function noteAttempt(root: string, folder: string, build: Build, date: string, done: boolean): void {
  const state = readState(root);
  const key = build.commit ?? build.id;
  const last = state[folder]?.build === key ? state[folder] : undefined;
  state[folder] = { build: key, attempts: (last?.attempts ?? 0) + (done ? 0 : 1), done, at: date };
  mkdirSync(root, { recursive: true });
  const f = path.join(root, "state.json");
  writeFileSync(`${f}.tmp`, JSON.stringify(state, null, 1) + "\n");
  renameSync(`${f}.tmp`, f);
}

/** The picture's file name for a screen, or null when the app leaves that screen out. */
export function pictureName(a: Pick<NightApp, "rename" | "leave_out">, screen: string, variant: string): string | null {
  if (a.leave_out && new RegExp(a.leave_out).test(screen)) return null;
  const name = (a.rename ?? []).reduce((s, [re, to]) => s.replace(new RegExp(re), to), screen);
  return `${name}__${variant}.png`;
}

/**
 * Put a finished set in place. It is filled beside its final name and renamed,
 * so a reader sees yesterday's set or tonight's and never half of one.
 */
export function publish(
  root: string, date: string, a: NightApp, entries: Pick<AtlasEntry, "file" | "screen" | "variant">[], from: string,
  status: Omit<CaptureStatus, "schema" | "tool" | "pictures" | "finished" | "app" | "platform" | "household">,
): { dir: string; pictures: number } {
  const dir = path.join(root, "captures", date, a.folder);
  const part = path.join(root, `.partial-${a.folder}`);
  rmSync(part, { recursive: true, force: true });
  mkdirSync(part, { recursive: true });
  const names = new Set<string>();
  for (const e of entries) {
    const name = pictureName(a, e.screen, e.variant);
    if (!name) continue;
    copyFileSync(path.join(from, e.file), path.join(part, name));
    names.add(name);
  }
  // Too few is a walk that broke, whatever it says of itself, and it would push a good set out of the newest few.
  if (names.size < a.min_pictures) {
    rmSync(part, { recursive: true, force: true });
    throw new Error(`${names.size} pictures, and fewer than ${a.min_pictures} are not published${status.error ? `: ${status.error}` : ""}`);
  }
  const full: CaptureStatus = {
    schema: 1, tool: "atlas-night", app: a.app, platform: a.platform, household: a.household,
    ...status, pictures: names.size, finished: new Date().toISOString(),
  };
  writeFileSync(path.join(part, "status.json"), JSON.stringify(full, null, 1) + "\n");
  mkdirSync(path.dirname(dir), { recursive: true });
  rmSync(dir, { recursive: true, force: true });
  renameSync(part, dir);
  return { dir, pictures: names.size };
}

/** Keep each folder's newest `keep` captures. Returns what was removed. */
export function prune(root: string, folder: string, keep: number): string[] {
  const base = path.join(root, "captures");
  if (!existsSync(base)) return [];
  const dates = readdirSync(base).filter((d) => DATE.test(d) && existsSync(path.join(base, d, folder))).sort().reverse();
  const gone = dates.slice(keep).map((d) => path.join(base, d, folder));
  for (const d of gone) {
    rmSync(d, { recursive: true, force: true });
    if (readdirSync(path.dirname(d)).length === 0) rmSync(path.dirname(d), { recursive: true });
  }
  return gone;
}

/** The newest plain runtime of a family: a device-specific one (the folding iPhone's) is not for this. */
export function newestRuntime(answer: unknown, family: "iOS" | "tvOS"): string | null {
  const rts = ((answer as { runtimes?: { identifier: string; version: string; isAvailable?: boolean }[] }).runtimes ?? [])
    .filter((r) => r.isAvailable !== false && new RegExp(`\\.${family}-\\d+(-\\d+)*$`).test(r.identifier));
  const num = (v: string) => v.split(".").map(Number);
  rts.sort((a, b) => {
    const [x, y] = [num(a.version), num(b.version)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
    return 0;
  });
  return rts[0]?.identifier ?? null;
}

/** The day a run belongs to, on this host's clock. */
export function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Whether two PNGs show the same screen, a clock or a wobbling icon aside: nine in ten of the sampled pixels match.
 * An app that did not come to the front leaves the Home Screen, a good picture of the wrong thing.
 */
export function sameScreen(a: Buffer, b: Buffer): boolean {
  const [x, y] = [PNG.sync.read(a), PNG.sync.read(b)];
  if (x.width !== y.width || x.height !== y.height) return false;
  let same = 0, seen = 0;
  for (let i = 0; i + 3 < x.data.length; i += 4 * 37) {
    seen++;
    if ([0, 1, 2].every((c) => Math.abs(x.data[i + c] - y.data[i + c]) <= 8)) same++;
  }
  return same >= seen * 0.9;
}
