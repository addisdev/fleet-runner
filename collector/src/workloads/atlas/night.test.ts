// The once-per-build atlas without a device or a network: which build is new,
// when tonight has nothing to do, what a published set looks like, and what is
// thrown away.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { runLogged, treeOf } from "../../atlas.js";
import {
  decide, loadNight, MAX_ATTEMPTS, midnightWait, newestRuntime, newestTesterBuild, nightBuild, noteAttempt, pictureName, prune, publish,
  readState, sameScreen, type NightApp,
} from "../../atlas-night.js";

type Check = (name: string, cond: boolean, detail?: string) => void;
const throws = (f: () => unknown, re: RegExp) => { try { f(); return false; } catch (e) { return re.test((e as Error).message); } };

export async function runAtlasNightChecks(check: Check): Promise<void> {
  console.log("\natlas night (no device)");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "atlas-night-test-"));
  const here = path.dirname(fileURLToPath(import.meta.url));

  // The shipped list, and what a list may not say.
  const shipped = path.join(here, "../../../deploy/atlas/apps.json");
  const cfg = loadNight(shipped);
  check("the shipped list loads, with ~ filled in", cfg.apps.length > 0 && path.isAbsolute(cfg.root));
  const broken = (edit: (a: Record<string, unknown>) => void) => {
    const c = JSON.parse(readFileSync(shipped, "utf8"));
    edit(c.apps[0]);
    const f = path.join(tmp, "broken.json");
    writeFileSync(f, JSON.stringify(c));
    return () => loadNight(f);
  };
  check("an app that does not say whose data it shows is refused", throws(broken((a) => { delete a.household; }), /whose data/));
  check("a folder that is a path is refused", throws(broken((a) => { a.folder = "../x"; }), /must match/));
  check("an app with a walk and launches is refused", throws(broken((a) => { a.launches = {}; }), /exactly one/));
  check("an app that does not say how few is too few is refused", throws(broken((a) => { delete a.min_pictures; }), /min_pictures/));
  const walk = cfg.apps.find((a) => a.folder === "homelake")!.walk!;
  const line = (r: string) => `Test Case '-[HomelakeCompanionUITests.ScreensTests testDayOne]' ${r} (159.642 seconds).`;
  check("HomeLake's walk ends as finished only when its test passed", new RegExp(walk.until!).test(line("passed")) && !new RegExp(walk.until!).test(line("failed"))
    && new RegExp(walk.give_up!).test(line("failed")) && !new RegExp(walk.until!).test("== UI tests: ScreensTests/testFull"));
  check("a walk with no commit to check out is refused", throws(broken((a) => { a.trigger = { kind: "night-build", dir: "x", name: "y" }; }), /tester-build/));

  // Which build is the newest.
  const sha = (c: string) => c.repeat(40);
  const run = (id: number, at: string, over = {}) => ({ id, event: "workflow_dispatch", conclusion: "success", head_sha: sha("a"), created_at: at, ...over });
  const b = newestTesterBuild({ workflow_runs: [
    run(1, "2026-12-20T00:00:00Z"), run(2, "2026-12-23T00:00:00Z", { head_sha: sha("b") }),
    run(3, "2026-12-24T00:00:00Z", { conclusion: "failure" }), run(4, "2026-12-25T00:00:00Z", { event: "push" }),
  ] });
  check("the newest good tester build wins over failed and tagged ones", b?.id === "run-2" && b.commit === sha("b"), JSON.stringify(b));
  check("no tester build is no build", newestTesterBuild({ workflow_runs: [] }) === null && newestTesterBuild({}) === null);
  mkdirSync(path.join(tmp, "builds", ".uploaded"), { recursive: true });
  writeFileSync(path.join(tmp, "builds", ".uploaded", "tv"), "develop-0123456789\n");
  check("a night build whose file is gone is no build", nightBuild(path.join(tmp, "builds"), "tv") === null);
  writeFileSync(path.join(tmp, "builds", "tv-0123456789.zip"), "zip");
  check("a night build carries its commit and file", nightBuild(path.join(tmp, "builds"), "tv")?.commit === "0123456789");

  // One set shows one day.
  check("a walk that would run past midnight waits until just after it", midnightWait(new Date(2026, 11, 24, 23, 53, 30), 30) === 420);
  check("a walk that ends before midnight, or starts after it, does not wait", midnightWait(new Date(2026, 11, 24, 23, 20), 30) === 0 && midnightWait(new Date(2026, 11, 25, 0, 0, 30), 30) === 0);

  // Once per build.
  const root = path.join(tmp, "atlas");
  check("a first build goes", decide(b, undefined).go);
  check("no build does not", !decide(null, undefined).go);
  noteAttempt(root, "demo", b!, "2026-12-23", false);
  check("an attempt that was cut off is tried again", decide(b, readState(root).demo).go);
  noteAttempt(root, "demo", b!, "2026-12-23", true);
  check("a photographed build is left alone", !decide(b, readState(root).demo).go && readState(root).demo.attempts === 1);
  check("a second build of the same commit is left alone", !decide({ ...b!, id: "run-9" }, readState(root).demo).go);
  const c = { ...b!, id: "run-10", commit: sha("c") };
  check("the next commit's build goes", decide(c, readState(root).demo).go);
  for (let i = 0; i < MAX_ATTEMPTS; i++) noteAttempt(root, "demo", c, "2026-12-24", false);
  check("a build that keeps failing is given up", !decide(c, readState(root).demo).go);

  // A published set.
  const app: NightApp = {
    folder: "demo", app: "Demo", platform: "iPhone", household: "invented", device_type: "x", runtime: "iOS", minutes: 1, min_pictures: 2,
    trigger: { kind: "tester-build", repo: "a/b", workflow: "c.yml" }, walk: { recipe: "r", platform: "ios" },
    rename: [["\\.full$", ""], ["^(.+)\\.dayone$", "first-day-$1"]], leave_out: "^lab\\.",
  };
  check("a full screen drops its state", pictureName(app, "today.full", "dark") === "today__dark.png");
  check("a first-day screen says so", pictureName(app, "today.dayone", "dark") === "first-day-today__dark.png");
  check("a screen left out has no name", pictureName(app, "lab.full", "dark") === null);
  const from = path.join(tmp, "from");
  mkdirSync(path.join(from, "ios"), { recursive: true });
  const entries = ["today.full", "today.dayone", "lab.full"].map((screen) => {
    const file = `ios/${screen}__dark.png`;
    writeFileSync(path.join(from, file), screen);
    return { file, screen, variant: "dark" };
  });
  const status = { build: "run-2", commit: sha("b"), built: null, device: "iPhone-17-Pro", started: "2026-12-23T00:00:00Z", minutes: 9, complete: true, error: null };
  const p = publish(root, "2026-12-23", app, entries, from, status);
  check("the pictures and the status are in place", readdirSync(p.dir).sort().join() === "first-day-today__dark.png,status.json,today__dark.png", readdirSync(p.dir).join());
  const st = JSON.parse(readFileSync(path.join(p.dir, "status.json"), "utf8"));
  check("the status says what, whose and when", st.pictures === 2 && st.household === "invented" && st.commit === sha("b") && !!Date.parse(st.finished));
  check("nothing half-filled is left", !readdirSync(root).some((f) => f.startsWith(".partial")));
  check("a set with too few pictures is not published, even one that calls itself complete",
    throws(() => publish(root, "2026-12-30", app, entries.slice(1), from, status), /fewer than 2/)
    && !existsSync(path.join(root, "captures", "2026-12-30")) && !readdirSync(root).some((f) => f.startsWith(".partial")));

  // What is thrown away.
  for (const d of ["2026-12-24", "2026-12-25", "2026-12-26"]) publish(root, d, app, entries, from, status);
  publish(root, "2026-12-23", { ...app, folder: "other" }, entries, from, status);
  prune(root, "demo", 3);
  check("only the newest three captures stay", ["2026-12-24", "2026-12-25", "2026-12-26"].every((d) => existsSync(path.join(root, "captures", d, "demo"))) && !existsSync(path.join(root, "captures", "2026-12-23", "demo")));
  check("another app's capture of that day stays", existsSync(path.join(root, "captures", "2026-12-23", "other", "status.json")));

  const rt = (identifier: string, version: string, isAvailable = true) => ({ identifier: `com.apple.CoreSimulator.SimRuntime.${identifier}`, version, isAvailable });
  const rts = { runtimes: [rt("iOS-26-5", "26.5"), rt("iOS-27-2", "27.2"), rt("iOS-27-2-iPhone19-4", "27.2"), rt("iOS-27-10", "27.10", false), rt("tvOS-27-0", "27.0")] };
  check("the newest plain runtime of the family is used", newestRuntime(rts, "iOS")?.endsWith("iOS-27-2") === true && newestRuntime(rts, "tvOS")?.endsWith("tvOS-27-0") === true);

  const picture = (w: number, shade: (i: number) => number) => {
    const p = new PNG({ width: w, height: 100 });
    for (let i = 0; i < w * 100; i++) p.data.set([shade(i), 30, 30, 255], i * 4);
    return PNG.sync.write(p);
  };
  const homeScreen = picture(100, () => 30);
  check("the Home Screen with its clock moved on is still the Home Screen", sameScreen(homeScreen, picture(100, (i) => (i < 400 ? 200 : 30))));
  check("an app's screen is not the Home Screen", !sameScreen(homeScreen, picture(100, (i) => (i < 5000 ? 200 : 30))) && !sameScreen(homeScreen, picture(50, () => 30)));
  const ps = "  1 0\n 50 1\n 60 50\n 61 50\n 70 60\n 90 1\n";
  check("a walk's pids are its own and what it started, and no other", treeOf(50, ps).join() === "50,60,61,70");
  check("no pid, 0 and 1 name nothing to stop", [0, 1, -5, NaN].every((p) => treeOf(p, ps).length === 0));
  // A walk is a script around other programs: stopping it stops them too.
  if (process.platform !== "win32") {
    const mark = path.join(tmp, "still-running");
    const t0 = Date.now();
    await runLogged(["sh", "-c", `(sleep 3; echo x > "${mark}") & wait`], { cwd: tmp, env: process.env, timeoutS: 1, log: () => {} });
    await new Promise((r) => setTimeout(r, 2800));
    check("a walk past its limit is stopped with everything it started", !existsSync(mark) && Date.now() - t0 < 6000);
  }
  rmSync(tmp, { recursive: true, force: true });
}
