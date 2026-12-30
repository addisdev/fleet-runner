// `npm test` — everything a fresh clone can check without hardware.
//
// The collector's real test is scripts/smoke.ts, which drives a running
// collector through every Phase 0 endpoint. That is the right shape for this
// project (the interesting bugs live in the HTTP surface and the SQL, not in
// pure functions) but it has always needed someone to start a collector first,
// remember which port, and remember not to point it at the real one. This
// script does those three things, so CI and a stranger get the same run.
//
// The temp database is the part that matters. Running the suite against a
// live fleet would enrol fake devices and enqueue fake jobs into the history
// somebody actually reads, so the collector under test gets its own data
// directory, its own artifact store, and a port nobody is using.
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX = path.join(ROOT, "node_modules/tsx/dist/cli.mjs");
/**
 * TypeScript's own entry point, not the `.bin` shim.
 *
 * `node_modules/.bin/tsc` is a POSIX shell script; on Windows the launcher is
 * `tsc.cmd` beside it, so spawning the extensionless path is `ENOENT` there --
 * and spawning the `.cmd` instead would be `EINVAL`, because Node will not run
 * a batch file without a shell. Running the real JavaScript through node needs
 * neither, and is what the shim does anyway.
 */
const TSC = path.join(ROOT, "node_modules/typescript/bin/tsc");

let failed = false;
const step = (name: string) => console.log(`\n=== ${name}`);

/** Run a command to completion; resolve false rather than throwing. */
function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return new Promise<boolean>((resolve) => {
    const how = spawnFor(cmd, args);
    const p = spawn(how.command, how.args, {
      cwd: opts.cwd ?? ROOT,
      env: { ...process.env, ...opts.env },
      stdio: "inherit",
      shell: how.shell,
    });
    p.on("error", (e) => { console.error(`  cannot run ${cmd}: ${e.message}`); resolve(false); });
    p.on("exit", (code) => resolve(code === 0));
  });
}

/**
 * How to spawn a command name on this platform.
 *
 * Only Windows needs anything, and it needs two things that contradict each
 * other. The collector's first ever Windows run found both, one after the
 * other, from the one step here that shells out to something that is not node:
 *
 * 1. `spawn("npm", …)` is **ENOENT**. On Windows npm is `npm.cmd`, and spawn
 *    without a shell does not try extensions.
 * 2. `spawn("npm.cmd", …)` is **EINVAL**. Node refuses to spawn a `.cmd` or
 *    `.bat` without a shell at all -- that is the fix for the batch-argument
 *    injection reported in 2024, and it is deliberate.
 *
 * So a shell it is, and only for that case. Not for everything: `run()` is
 * mostly given `process.execPath` and an absolute path to a tsx entry point,
 * and this repository's own checkout lives under a directory with a space in
 * it. Passing those through a shell would trade a clear failure on one platform
 * for a quoting bug on all of them.
 *
 * The arguments are quoted anyway. None of the ones passed here contain a
 * space today, and relying on that is how a quoting bug arrives later.
 */
function spawnFor(cmd: string, args: string[]): { command: string; args: string[]; shell: boolean } {
  const bareTool = !cmd.includes("/") && !cmd.includes("\\") && ["npm", "npx", "yarn", "pnpm"].includes(cmd);
  if (process.platform !== "win32" || !bareTool) return { command: cmd, args, shell: false };
  return {
    command: cmd,
    args: args.map((a) => (/[\s"^&|<>]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)),
    shell: true,
  };
}

/**
 * A port nobody is listening on. Bind zero, read what the kernel picked, hand
 * it back. There is a race between closing this and the collector binding it,
 * but the alternative is a hard-coded port that collides with the collector
 * this machine is probably already running — which is the failure that would
 * actually happen.
 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (typeof addr === "string" || addr === null) return reject(new Error("no port"));
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForHealth(base: string, proc: ChildProcess, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`collector exited early with code ${proc.exitCode}`);
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`collector did not answer /api/health within ${timeoutMs}ms`);
}

// --- 1. types -----------------------------------------------------------
step("typecheck (collector)");
if (!(await run(process.execPath, [TSC, "--noEmit"]))) failed = true;

// --- 2. dashboard -------------------------------------------------------
// Its deps are a separate install, so a clone that has not run dash:install
// should be told that plainly rather than fail with a missing-binary error.
step("typecheck + build (dashboard)");
const { existsSync } = await import("node:fs");
if (!existsSync(path.join(ROOT, "dash/node_modules"))) {
  console.log("  SKIPPED — run `npm run dash:install` first");
} else if (!(await run("npm", ["--prefix", "dash", "run", "build"]))) {
  failed = true;
}

// The dashboard reads devices and jobs through the generated /api/v1 client.
// The old routes still answer, so a screen that went back to them would work
// and say so only in a header; this reads the source for that instead.
step("the dashboard calls no deprecated route");
if (!(await run(process.execPath, [TSX, "scripts/check-dash-requests.ts"]))) failed = true;

// --- 3. the icon set keeps up with the workloads -------------------------
// WORKLOAD_ICON says it covers every workload the collector accepts, and
// nothing but this step enforces it. The dashboard imports the generated
// client and nothing else of the collector's, so the two lists can only be
// compared as text —
// which means a regex that stops matching has to fail the step, not pass it
// quietly, or the check silently stops checking.
step("every workload has an icon");
{
  const literal = (src: string, re: RegExp, what: string) => {
    const m = src.match(re);
    if (!m) throw new Error(`cannot find ${what} — this check needs updating`);
    return m[1];
  };
  try {
    const workloads = literal(
      await readFile(path.join(ROOT, "src/queue.ts"), "utf8"),
      /const WORKLOADS = new Set\(\[([\s\S]*?)\]\)/,
      "WORKLOADS in src/queue.ts",
    );
    const icons = literal(
      await readFile(path.join(ROOT, "dash/src/icons.tsx"), "utf8"),
      /const WORKLOAD_ICON: Record<string, IconName> = \{([\s\S]*?)\n\};/,
      "WORKLOAD_ICON in dash/src/icons.tsx",
    );
    const accepted = new Set([...workloads.matchAll(/"([a-z][a-z-]*)"/g)].map((m) => m[1]));
    const drawn = new Set([...icons.matchAll(/^\s*"?([a-z][a-z-]*)"?\s*:/gm)].map((m) => m[1]));
    if (accepted.size === 0 || drawn.size === 0) throw new Error("parsed an empty list — this check needs updating");

    const missing = [...accepted].filter((w) => !drawn.has(w));
    const stale = [...drawn].filter((w) => !accepted.has(w));
    if (missing.length) console.error(`  no icon for: ${missing.join(", ")}`);
    if (stale.length) console.error(`  icon for a workload the collector does not accept: ${stale.join(", ")}`);
    if (missing.length || stale.length) failed = true;
    else console.log(`  ok — ${accepted.size} workloads, ${accepted.size} icons`);
  } catch (e) {
    failed = true;
    console.error(`  ${(e as Error).message}`);
  }
}

// --- 4. metric names ----------------------------------------------------
// The schema is the contract for a name that three codebases write and one
// reads. Nothing enforced it until now, and the last drift cost the plant-ID
// eval's numbers their queryability.
step("example job specs validate");
if (!(await run(process.execPath, [TSX, "scripts/check-examples.ts"]))) failed = true;

// Nothing reaches GitHub, a phone or a model: all three are fakes.
step("owed lines: a pull request's words to one answer, with a picture");
if (!(await run(process.execPath, [TSX, "scripts/check-owed-lines.ts"]))) failed = true;

step("metric names match the schema");
if (!(await run(process.execPath, [TSX, "scripts/check-metrics.ts"]))) failed = true;

// The bundled workload table and the directory walk have to name the same
// things, or a workload works from a checkout and vanishes from a release.
step("workload table matches the directories");
if (!(await run(process.execPath, [TSX, "scripts/check-workloads.ts"]))) failed = true;

// The README and the docs state the workload count by hand, marked with
// <!-- count:workloads -->. ci.yml checks the marks on every pull request by
// reading catalog.ts as text; this is what keeps that reading honest.
step("documented counts read the catalog right");
if (!(await run(process.execPath, [TSX, "scripts/check-counts.ts"]))) failed = true;

// The macOS alert receiver's banner budget, on a fake clock: no hardware, no
// screen, no collector.
step("alert receiver: one banner per kind per hour");
if (!(await run(process.execPath, [TSX, "scripts/check-alert-receiver.ts"]))) failed = true;

// web-read's rules, against a site in the same process. The half that drives a
// browser says SKIPPED where there is none, which includes CI.
step("web-read: refusals, redirects and a script-built page");
if (!(await run(process.execPath, [TSX, "scripts/check-web-read.ts"]))) failed = true;

// The shelf picks each device's drawing from its model string; the real
// fleet's strings are the fixtures, so a regex change cannot quietly redraw
// a device that is actually on the shelf.
step("each device gets the right drawing");
if (!(await run(process.execPath, [TSX, "scripts/check-device-art.ts"]))) failed = true;

// The explore workload's loop runs a whole mission against a fake device and a
// fake model server; it needs no collector, so it runs before one is started.
step("explore: leash, checks and a fake mission");
if (!(await run(process.execPath, [TSX, "scripts/check-explore.ts"]))) failed = true;

step("explore: a nightly Android build that could reach a backend is refused");
if (!(await run(process.execPath, [TSX, "scripts/check-night-android.ts"]))) failed = true;

// One planted fault of each kind, on sites in the same process. The half that
// drives a browser says SKIPPED where there is none, which includes CI.
step("web-audit: every planted fault is found, and nothing else");
if (!(await run(process.execPath, [TSX, "scripts/check-site-audit.ts"]))) failed = true;

// openapi.json and the generated client are committed, so a route change that
// was not regenerated shows up here instead of in a caller's 400.
step("openapi.json and the client match the route table");
if (!(await run(process.execPath, [TSX, "scripts/gen-api.ts", "--check"]))) failed = true;

// Auth gets a collector of its own: FLEET_AUTH=tokens changes every route's
// answer, and the smoke run below is written for the open default.
step("auth: scopes, ownership, delegation, revocation (tokens mode)");
if (!(await run(process.execPath, [TSX, "scripts/check-auth.ts"]))) failed = true;

// The host executor as a program, against a stand-in that drops its results.
step("the executor outlives a collector that is away when a job ends");
if (!(await run(process.execPath, [TSX, "scripts/check-executor-post.ts"]))) failed = true;

// --- 5. the collector starts and stops on demand -------------------------
// Before the smoke run, because if the collector cannot be started from code
// the smoke run's failure would be a much more confusing way to learn it.
step("start/stop lifecycle");
if (!(await run(process.execPath, [TSX, "scripts/check-lifecycle.ts"]))) failed = true;

// --- 6. the collector, on its own data ----------------------------------
step("smoke (against a throwaway collector)");
const dir = await mkdtemp(path.join(tmpdir(), "fleet-test-"));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
let server: ChildProcess | undefined;

try {
  server = spawn(process.execPath, [TSX, "src/server.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      FLEET_PORT: String(port),
      FLEET_DATA_DIR: path.join(dir, "data"),
      FLEET_ARTIFACT_DIR: path.join(dir, "artifacts"),
      FLEET_LOG_FILE: path.join(dir, "collector.log"),
      // Nothing in the suite needs the sweeper or the scheduler, and a tick
      // firing mid-assertion is a flake nobody enjoys diagnosing.
      FLEET_SWEEP_MS: "60000",
      FLEET_SCHEDULER_TICK_MS: "60000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  // Held, not streamed: a passing run should be quiet, and a failing one
  // should print the server's side of the story right where you are looking.
  let log = "";
  server.stdout?.on("data", (d) => { log += d; });
  server.stderr?.on("data", (d) => { log += d; });

  console.log(`  collector on ${base}, data in ${dir}`);
  await waitForHealth(base, server);

  if (!(await run(process.execPath, [TSX, "scripts/smoke.ts"], { env: { FLEET_URL: base } }))) {
    failed = true;
    console.error("\n--- collector output ---\n" + log.trimEnd());
  }

  // Same collector, after the smoke run has filled it: every v1 answer is
  // checked against the schema the OpenAPI document gives it.
  step("api v1 contract (against the same collector)");
  if (!(await run(process.execPath, [TSX, "scripts/check-api-v1.ts"], { env: { FLEET_URL: base } }))) {
    failed = true;
    console.error("\n--- collector output ---\n" + log.slice(-6000).trimEnd());
  }
} catch (e) {
  failed = true;
  console.error(`  ${(e as Error).message}`);
} finally {
  // Wait for the collector to actually go before deleting its data directory.
  //
  // On Windows a killed process keeps its file handles until it exits, so the
  // old `kill(); rm()` pair raced and failed with `EBUSY: resource busy or
  // locked, unlink ...fleet.db` -- after the whole suite had passed, which is
  // the worst possible place for a harness bug to live. POSIX unlinks a file
  // that is still open perfectly happily, so this never showed up anywhere
  // else, and the collector's first ever Windows run is what found it.
  const child = server;
  if (child && child.exitCode === null) {
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  // And retry the removal anyway. Windows can hold a handle for a moment past
  // the process's own exit -- an antivirus scanner reading the file it just saw
  // closed is the usual culprit -- and failing here would fail a suite that has
  // already passed.
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      break;
    } catch (e) {
      if (attempt >= 5) {
        console.error(`  could not remove ${dir}: ${(e as Error).message}`);
        break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

console.log(failed ? "\nFAILED" : "\nALL PASS");
process.exit(failed ? 1 : 0);
