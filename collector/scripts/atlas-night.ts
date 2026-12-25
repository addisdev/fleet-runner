// `npx tsx scripts/atlas-night.ts`: photograph each app's screens once per build (src/atlas-night.ts).
//
//   atlas-night.ts [--config deploy/atlas/apps.json] [--app <folder>] [--root <dir>] [--dry-run]
//
// For the host's night queue (deploy/atlas/night/screen-atlas.json), which runs one job at a time: this one
// never meets another job's device, and it uses only simulators it makes and deletes itself. With nothing new
// to photograph it ends in seconds. --dry-run says what it would do and changes nothing.
//
// Exit 0: every app was photographed, had nothing new, or could not run tonight (the reason is printed).
// Exit 1: an app that should have been photographed got no pictures.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statfsSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { capturePlatform, stopWalk, loadRecipe, normalizeShots, type AtlasEntry } from "../src/atlas.js";
import {
  decide, home, loadNight, localDate, midnightWait, newestRuntime, newestTesterBuild, nightBuild, noteAttempt, prune, publish,
  readState, sameScreen, type Build, type NightApp, type NightConfig,
} from "../src/atlas-night.js";

const argv = process.argv.slice(2);
const flag = (k: string) => { const i = argv.indexOf(`--${k}`); return i < 0 ? undefined : argv[i + 1]; };
const dry = argv.includes("--dry-run");
const here = path.dirname(fileURLToPath(import.meta.url));
// launchd's PATH has no Homebrew: gh, xcodegen and the walks' tools live there.
process.env.PATH = ["/opt/homebrew/bin", process.env.PATH ?? "/usr/bin:/bin"].join(":");

const log = (l: string) => console.log(`[atlas-night ${new Date().toTimeString().slice(0, 8)}] ${l}`);
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
function sh(cmd: string[], o: { cwd?: string; timeoutS?: number; ok?: boolean } = {}): string {
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd: o.cwd, timeout: (o.timeoutS ?? 120) * 1000, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && !o.ok) throw new Error(`${cmd.slice(0, 4).join(" ")} failed: ${(r.stderr || r.stdout || r.error?.message || "").trim().slice(-300)}`);
  return r.stdout ?? "";
}
const simctl = (args: string[], o = {}) => sh(["xcrun", "simctl", ...args], o);

// What is running now, so a stop signal (the queue's own limit) leaves no simulator and no walk behind.
let running: number | null = null;
let device: string | null = null;
let work: string | null = null;
function tidy() {
  if (running) stopWalk(running);
  running = null;
  if (device) { simctl(["shutdown", device], { ok: true }); simctl(["delete", device], { ok: true }); }
  device = null;
  // Retried: what was just stopped may still be writing into it.
  if (work) rmSync(work, { recursive: true, force: true, maxRetries: 8, retryDelay: 500 });
  work = null;
}
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(s, () => { log(`${s}: stopping`); tidy(); process.exit(143); });

const portBusy = (port: number) => new Promise<boolean>((resolve) => {
  const c = net.connect({ port, host: "127.0.0.1" });
  c.once("connect", () => { c.destroy(); resolve(true); });
  c.once("error", () => resolve(false));
});

function newest(a: NightApp): Build | null {
  const t = a.trigger;
  if (t.kind === "night-build") return nightBuild(t.dir, t.name);
  return newestTesterBuild(JSON.parse(sh(["gh", "api", `repos/${t.repo}/actions/workflows/${t.workflow}/runs?event=workflow_dispatch&status=success&per_page=10`])));
}

function makeDevice(a: NightApp): string {
  const runtime = newestRuntime(JSON.parse(simctl(["list", "-j", "runtimes"])), a.runtime);
  if (!runtime) throw new Error(`no ${a.runtime} runtime on this host`);
  device = simctl(["create", `atlas-${a.folder}`, a.device_type, runtime]).trim();
  log(`${a.folder}: made ${device} (${a.device_type.split(".").at(-1)}, ${runtime.split(".").at(-1)})`);
  return device;
}

type Shots = { entries: AtlasEntry[]; from: string; complete: boolean; error: string | null };

/** The app's own walk, from the commit its build was made from. */
async function walk(cfg: NightConfig, a: NightApp, b: Build, dir: string): Promise<Shots> {
  const w = a.walk!;
  if (a.trigger.kind !== "tester-build" || !b.commit) throw new Error("a walk needs the build's commit");
  // The walk's server must be the walk's own: something else on its port would answer in its place.
  for (const p of w.ports ?? []) if (await portBusy(p)) throw new Error(`port ${p} is in use, so the walk's own server could not start`);
  const src = path.join(cfg.root, "repos", a.folder);
  if (!existsSync(path.join(src, ".git"))) {
    mkdirSync(path.dirname(src), { recursive: true });
    sh(["git", "clone", "-q", "--filter=blob:none", "--no-checkout", `https://github.com/${a.trigger.repo}.git`, src], { timeoutS: 900 });
  }
  sh(["git", "-C", src, "fetch", "-q", "origin", b.commit], { timeoutS: 600 });
  sh(["git", "-C", src, "checkout", "-q", "--force", "--detach", b.commit], { timeoutS: 900 });
  const recipe = loadRecipe(path.join(src, w.recipe));
  const pr = recipe.platforms[w.platform];
  if (!pr) throw new Error(`${w.recipe} has no platform ${w.platform}`);
  recipe.platforms[w.platform] = { ...pr, env: { ...pr.env, ...w.env }, timeout_s: a.minutes * 60 };
  let ended: "until" | "give_up" | null = null;
  try {
    const r = await capturePlatform({
      recipe, platform: w.platform, checkout: src, root: path.join(dir, "atlas"), version: "night", device: makeDevice(a), work: dir,
      log: (l) => {
        console.log(l);
        if (ended) return;
        ended = (["until", "give_up"] as const).find((k) => w[k] && new RegExp(w[k]).test(l)) ?? null;
        if (ended && running) stopWalk(running);
      },
      onStart: (pid) => { running = pid; },
    });
    running = null;
    const complete = ended === "until" || (!ended && r.exit === 0);
    return { entries: r.entries, from: r.dir, complete, error: complete ? null : ended ? "a part of the walk failed" : `the walk stopped early (exit ${r.exit})` };
  } finally {
    // Its build products are bigger than its pictures, and this host is short of disk.
    sh(["git", "-C", src, "clean", "-fdxq"], { ok: true, timeoutS: 300 });
  }
}

/** A build another job made, started once per screen. */
async function launches(a: NightApp, b: Build, dir: string): Promise<Shots> {
  const l = a.launches!;
  const unpacked = path.join(dir, "app");
  sh(["ditto", "-x", "-k", b.file!, unpacked], { timeoutS: 300 });
  const app = readdirSync(unpacked).find((f) => f.endsWith(".app"));
  if (!app) throw new Error(`${path.basename(b.file!)} holds no .app`);
  // From the build, not the config: an app's id can change between the build and today's source.
  const bundle = sh(["plutil", "-extract", "CFBundleIdentifier", "raw", path.join(unpacked, app, "Info.plist")]).trim();
  const udid = makeDevice(a);
  simctl(["boot", udid], { timeoutS: 300 });
  simctl(["bootstatus", udid, "-b"], { timeoutS: 600 });
  simctl(["ui", udid, "appearance", "dark"], { ok: true });
  simctl(["install", udid, path.join(unpacked, app)], { timeoutS: 300 });
  const shots = path.join(dir, "shots");
  mkdirSync(shots, { recursive: true });
  const missed: string[] = [];
  const end = Date.now() + a.minutes * 60_000;
  for (const s of l.screens) {
    if (Date.now() > end) { missed.push(`${s.screen}: out of time`); continue; }
    try {
      // Ended and started as two steps: tvOS can lose a start that comes while the last run is still closing.
      const file = path.join(shots, `${s.screen}__dark.png`);
      const empty = path.join(dir, "home-screen.png");
      for (let tries = 1; ; tries++) {
        simctl(["terminate", udid, bundle], { ok: true });
        await sleep(3);
        simctl(["io", udid, "screenshot", "--type=png", empty]);
        simctl(["launch", udid, bundle, ...l.args, ...(s.args ?? [])]);
        await sleep(s.wait ?? 10);
        simctl(["io", udid, "screenshot", "--type=png", file]);
        if (!sameScreen(readFileSync(empty), readFileSync(file))) break;
        rmSync(file);
        if (tries === 2) throw new Error("the app did not come to the front");
      }
    } catch (e) {
      missed.push(`${s.screen}: ${(e as Error).message}`);
    }
  }
  const { entries } = normalizeShots(shots, path.join(dir, "atlas"), "tv", {
    command: ["none"], pattern: "^(?<screen>.+)__(?<variant>dark)\\.png$", variants: { dark: "dark" },
  });
  return { entries, from: path.join(dir, "atlas"), complete: missed.length === 0, error: missed.length ? missed.join("; ").slice(0, 600) : null };
}

async function main(): Promise<number> {
  const cfg = loadNight(home(flag("config") ?? path.join(here, "../deploy/atlas/apps.json")));
  if (flag("root")) cfg.root = home(flag("root")!);
  const only = flag("app");
  if (only && !cfg.apps.some((a) => a.folder === only)) { console.error(`no app ${only} in the config`); return 2; }
  let failed = 0;
  const wait = (a: NightApp) => (a.walk ? midnightWait(new Date(), a.minutes) : 0);
  // A walk that has to wait for midnight goes last, so the others use that time.
  const waits = new Map(cfg.apps.map((a) => [a.folder, wait(a) > 0]));
  const apps = cfg.apps.filter((x) => !only || x.folder === only).sort((x, y) => Number(waits.get(x.folder)) - Number(waits.get(y.folder)));
  for (const a of apps) {
    let build: Build | null;
    try { build = newest(a); } catch (e) { log(`${a.folder}: could not read its builds: ${(e as Error).message}`); continue; }
    const d = decide(build, readState(cfg.root)[a.folder]);
    if (!d.go || !build) { log(`${a.folder}: skipped, ${d.why}`); continue; }
    mkdirSync(cfg.root, { recursive: true });
    const fs = statfsSync(cfg.root);
    const free = (fs.bavail * fs.bsize) / 1e9;
    if (free < cfg.min_free_gb) { log(`${a.folder}: skipped, ${free.toFixed(0)} GB free and it wants ${cfg.min_free_gb}`); continue; }
    log(`${a.folder}: ${d.why}${build.commit ? ` at ${build.commit.slice(0, 10)}` : ""}`);
    if (dry) continue;
    const s = wait(a);
    if (s) { log(`${a.folder}: waits ${Math.ceil(s / 60)} min, so its screens are not taken across midnight`); await sleep(s); }

    const started = new Date();
    const date = localDate(started);
    noteAttempt(cfg.root, a.folder, build, date, false);
    work = mkdtempSync(path.join(os.tmpdir(), `atlas-night-${a.folder}-`));
    try {
      const r = a.walk ? await walk(cfg, a, build, work) : await launches(a, build, work);
      const minutes = Math.round((Date.now() - started.getTime()) / 6000) / 10;
      if (r.entries.length === 0) throw new Error(r.error ?? "no pictures");
      const p = publish(cfg.root, date, a, r.entries, r.from, {
        build: build.id, commit: build.commit, built: build.at, device: `${a.device_type.split(".").at(-1)}`,
        started: started.toISOString(), minutes, complete: r.complete, error: r.error,
      });
      noteAttempt(cfg.root, a.folder, build, date, true);
      const gone = prune(cfg.root, a.folder, cfg.keep);
      log(`${a.folder}: ${p.pictures} pictures in ${minutes} min -> ${p.dir}${r.error ? ` (${r.error})` : ""}${gone.length ? `; removed ${gone.length} old` : ""}`);
    } catch (e) {
      failed++;
      log(`${a.folder}: no pictures: ${(e as Error).message}`);
    } finally {
      tidy();
    }
  }
  return failed ? 1 : 0;
}

main().then((c) => process.exit(c), (e) => { tidy(); console.error(`atlas-night: ${(e as Error).message}`); process.exit(1); });
