// End-to-end smoke: simulates one device-executor client and one host-executor
// client against a running collector. Exercises every Phase 0 endpoint.
// Usage: npm run smoke   (collector must be running on FLEET_URL, default :8788)
import { createHash } from "node:crypto";

import { countXcodebuildTests, xcodebuildDiagnostics } from "../src/xcparse.js";
import {
  fleetOwned, physicalApple, simulatorName, isAndroidEmulatorSerial, appleNotReadyReason, applePlatform,
  adbFailureIsWorthReporting,
} from "../src/targets.js";
import { evalMatch } from "../src/match.js";
import { parseAmStart, amStartProblem } from "../src/am-start.js";
import { parseNetworkProfile } from "../src/network-shape.js";
import { runPowerChecks } from "../src/power.test.js";
import { runEvalChecks } from "../src/api/evals.test.js";
import { runDeviceParserChecks } from "../src/device-parsers.test.js";
import { runDevicectlFolderChecks, runDriverChecks, runDescriptorChecks } from "../src/drivers/drivers.test.js";
import { runZipChecks } from "../src/zip-dir.test.js";
import { runTailnetChecks } from "../src/tailnet.test.js";
import { runConfigChecks } from "../src/config.test.js";
import { runDbChecks } from "../src/db.test.js";
import { runAlertChecks } from "../src/alerts.test.js";
import { runSkipChecks } from "../src/skip.test.js";
import { runPeerProxyChecks } from "../src/api/peers.test.js";
import { runNetworkShapeChecks } from "../src/network-shape.test.js";
import { runReservationChecks } from "../src/reserved.test.js";
import { runReasonChecks } from "../src/result-reason.test.js";
import { runWebSigninChecks } from "../src/web-signin.test.js";
import { runRegistryHygieneChecks } from "../src/registry-hygiene.test.js";
import { runBrowserChecks } from "../src/browser.test.js";
import { runDescribeChecks } from "../src/describe.test.js";
import { runPressureChecks } from "../src/pressure.test.js";
import { runEnrolChecks } from "../src/workloads/enrol/enrol.test.js";
import { runTvloopChecks } from "../src/workloads/tvloop/tvloop.test.js";
import { runColdStartChecks } from "../src/workloads/cold-start/cold-start.test.js";
import { runAtlasChecks } from "../src/workloads/atlas/atlas.test.js";
import { runAtlasNightChecks } from "../src/workloads/atlas/night.test.js";
import { runFindingsChecks } from "../src/findings.test.js";
import { runFindingGroupStoreChecks } from "../src/workloads/explore/finding-groups.test.js";
import { runRegressionChecks } from "../src/workloads/regressions.test.js";
import { runFlowChecks } from "../src/workloads/flows.test.js";
import { runDeviceChecks } from "../src/workloads/device.test.js";
import { runBuildCheckChecks } from "../src/workloads/build-check/build-check.test.js";
import { referenceDigest } from "./conformance.js";
import { redact, keychainPassword } from "../src/secrets.js";

const BASE = process.env.FLEET_URL ?? "http://127.0.0.1:8788";
let failures = 0;

function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`  ok    ${name}`);
  else {
    failures++;
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function json(method: string, url: string, body?: unknown) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json().catch(() => null) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Refuse to run against a collector that is somebody's fleet.
 *
 * This suite registers eleven devices, four executors, two apps and a couple of
 * dozen jobs, all named `smoke-*`. Against a throwaway collector that is the
 * point. Against the live brain it is contamination that nothing cleans up:
 * on 2026-09-17 the production registry held 44 smoke devices, 18 dead executor
 * rows and 8 fixture artifacts, from four runs spread over three weeks, and the
 * offline alerts they raised drowned the six real devices.
 *
 * FLEET_DASH_TOKEN is not the protection here, whatever it looks like. It
 * guards three routes -- alert tick, baseline accept, mirror upload -- and none
 * of them is one this suite touches, so a token would not have stopped any of
 * those four runs.
 *
 * The test is emptiness, not naming. `scripts/test.ts` starts its collector on
 * a fresh mkdtemp data directory, so a suite collector has no devices, no jobs
 * and no results; anything that does is a fleet somebody is using. Set
 * FLEET_SMOKE_I_MEAN_IT=1 to override, which exists so that a deliberate run
 * against a scratch collector that already has rows in it is still possible.
 */
async function refuseIfLiveFleet(): Promise<void> {
  if (process.env.FLEET_SMOKE_I_MEAN_IT === "1") {
    console.log("  (FLEET_SMOKE_I_MEAN_IT=1 — the live-fleet check is skipped)");
    return;
  }
  const { status, body } = await json("GET", "/api/system");
  // A collector too old to answer /api/system, or one that is not up yet, is
  // not evidence either way -- and failing closed here would make the suite
  // unrunnable against the very thing it is meant to test.
  if (status !== 200 || !body) return;
  const counts = (body as { db?: { counts?: Record<string, number> } }).db?.counts ?? {};
  const occupied = (["devices", "jobs", "results"] as const)
    .map((k) => [k, counts[k] ?? 0] as const)
    .filter(([, n]) => n > 0);
  if (occupied.length === 0) return;

  console.error(
    `\nREFUSED: ${BASE} is not empty — it holds ` +
      occupied.map(([k, n]) => `${n} ${k}`).join(", ") +
      ".\n\n" +
      "  This suite writes ~60 rows named smoke-* and removes none of them, so it\n" +
      "  only belongs on a throwaway collector. `npm test` starts one for you.\n\n" +
      "  To run it here anyway: FLEET_SMOKE_I_MEAN_IT=1 npm run smoke\n",
  );
  process.exit(2);
}

const run = Date.now();
const DEVICE = `smoke-pixel-${run}`;
const BENCH_JOB = `smoke-bench-${run}`;
const UI_JOB = `smoke-uitest-${run}`;
const LEASE_JOB = `smoke-lease-${run}`;
const DRAIN_JOB = `smoke-drain-${run}`;
// Scoped to this run: a fixed pool name accumulates devices from every previous
// run against the same collector, and the match/fan-out sections assert on how
// many devices a pool holds.
const MATCH_POOL = `smoke-match-pool-${run}`;

console.log(`smoke against ${BASE}`);
await refuseIfLiveFleet();

// 1. register a device
{
  const r = await json("POST", "/devices/register", {
    device_id: DEVICE,
    descriptor: { model: "Pixel 4a", soc: "SD730G", ram_mb: 5793, os: "android-13" },
    pools: ["ml-capable", "android-ui"],
  });
  check("device registers", r.status === 200 && r.body?.ok === true, JSON.stringify(r));
}

// 2. upload an artifact, download it back, verify hash + range requests
{
  const blob = Buffer.from(`fake-gguf-model-${run}`.repeat(1000));
  const sha = createHash("sha256").update(blob).digest("hex");
  const up = await fetch(`${BASE}/artifacts`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-artifact-name": "smoke.gguf" },
    body: blob,
  });
  const upBody = await up.json();
  check("artifact upload returns sha", up.status === 201 && upBody.sha256 === sha, JSON.stringify(upBody));

  const down = await fetch(`${BASE}/artifacts/${sha}`);
  const roundtrip = Buffer.from(await down.arrayBuffer());
  check("artifact roundtrips by hash", createHash("sha256").update(roundtrip).digest("hex") === sha);

  const ranged = await fetch(`${BASE}/artifacts/${sha}`, { headers: { range: "bytes=0-9" } });
  const first10 = Buffer.from(await ranged.arrayBuffer());
  check(
    "range request works",
    ranged.status === 206 && first10.length === 10 && first10.equals(blob.subarray(0, 10)),
    `status=${ranged.status} len=${first10.length}`,
  );

  // 3. enqueue a device-executor benchmark referencing the artifact
  const r = await json("POST", "/jobs", {
    schema: 1, job_id: BENCH_JOB, workload: "benchmark", executor: "device",
    model: { name: "smoke-model", format: "gguf", quant: "Q4_K_M", sha256: sha },
    backend: "llama.cpp",
    params: { prompt_tokens: 512, gen_tokens: 128, warmup_iters: 1, measure_iters: 2 },
    targets: { pool: "ml-capable" },
  });
  check("benchmark job enqueues", r.status === 201, JSON.stringify(r));
  const dup = await json("POST", "/jobs", { schema: 1, job_id: BENCH_JOB, workload: "benchmark", executor: "device" });
  check("duplicate job_id rejected with 409", dup.status === 409);
}

// 4. enqueue a host-executor ui-test job
{
  const r = await json("POST", "/jobs", {
    schema: 1, job_id: UI_JOB, workload: "ui-test", executor: "host",
    app: { name: "greenfolio-android", build: "smoke", sha256: "0".repeat(64) },
    suite: { kind: "maestro", flows: "flows/smoke/*.yaml" },
    targets: { pool: "android-ui", exclusive: true },
  });
  check("ui-test job enqueues", r.status === 201, JSON.stringify(r));
}

// 5. device long-polls and claims ONLY the device job
{
  const r = await json("GET", `/devices/${DEVICE}/next-job`);
  check("device claims benchmark job", r.status === 200 && r.body?.job_id === BENCH_JOB, JSON.stringify(r.body));
  check("claimed spec carries model + params", r.body?.model?.name === "smoke-model" && r.body?.params?.measure_iters === 2);
}

// 6. host executor claims ONLY the host job
{
  const r = await json("GET", "/executor/next-job?name=mac-mini");
  check("host executor claims ui-test job", r.status === 200 && r.body?.job_id === UI_JOB, JSON.stringify(r.body));
}

// 7. device posts beacon + per-iteration results + final summary (idempotently)
{
  await json("POST", "/results", {
    schema: 1, kind: "beacon", device_id: DEVICE, job_id: BENCH_JOB,
    beacon: { battery_pct: 74, charging: true, thermal: "nominal" },
  });
  for (const iter of [1, 2]) {
    await json("POST", "/results", {
      schema: 1, kind: "result", job_id: BENCH_JOB, device_id: DEVICE, iter,
      metrics: { decode_tok_s: 9.8 + iter, prefill_tok_s: 61.2, ttft_ms: 8420, peak_mem_mb: 812, mem_method: "pss", thermal: ["nominal"] },
    });
  }
  const retry = await json("POST", "/results", {
    schema: 1, kind: "result", job_id: BENCH_JOB, device_id: DEVICE, iter: 2,
    metrics: { decode_tok_s: 11.8, prefill_tok_s: 61.2, ttft_ms: 8420, peak_mem_mb: 812, mem_method: "pss", thermal: ["nominal"] },
  });
  check("result retry is idempotent", retry.status === 200);
  const fin = await json("POST", "/results", {
    schema: 1, kind: "result", job_id: BENCH_JOB, device_id: DEVICE, iter: 0, final: true, ok: true,
    metrics: { decode_tok_s: 10.8, prefill_tok_s: 61.2, ttft_ms: 8420, peak_mem_mb: 812, mem_method: "pss", thermal: ["nominal", "fair"] },
  });
  check("final result accepted", fin.status === 200);
  const job = await json("GET", `/jobs/${BENCH_JOB}`);
  check("final result marks job done", job.body?.status === "done", `status=${job.body?.status}`);
}

// 8. host executor reports a failing ui-test run
{
  const fin = await json("POST", "/results", {
    schema: 1, kind: "result", job_id: UI_JOB, device_id: DEVICE, iter: 0, final: true, ok: false,
    test: { passed: 11, failed: 1, artifacts: [] },
  });
  check("ui-test final accepted", fin.status === 200);
  const job = await json("GET", `/jobs/${UI_JOB}`);
  check("failing run marks job failed", job.body?.status === "failed", `status=${job.body?.status}`);
}

// 9. a claim that goes quiet expires, requeues, and eventually fails.
// Models the real incident: an emulator's low-memory killer takes out the
// runner mid-benchmark, so no final result and no further beacons ever arrive.
{
  const r = await json("POST", "/jobs", {
    schema: 1, job_id: LEASE_JOB, workload: "benchmark", executor: "device",
    model: { name: "smoke-model", format: "gguf", quant: "Q4_K_M", sha256: "0".repeat(64) },
    targets: { pool: "ml-capable" },
    // Four seconds, not two. SQLite stores whole seconds, so a renewal lands a
    // deadline anywhere in [ttl-1, ttl] from now; with a 2 s lease the margin
    // after a 1 s wait was under a second, and on a loaded machine this test
    // decided the sweep had eaten a lease it had not. The assertion is about
    // renewal, not about timer precision, so give it room to be about that.
    lease: { ttl_s: 4, max_attempts: 2 },
  });
  check("short-lease job enqueues", r.status === 201, JSON.stringify(r));

  const claim = await json("GET", `/devices/${DEVICE}/next-job`);
  check("device claims short-lease job", claim.body?.job_id === LEASE_JOB, JSON.stringify(claim.body));
  check("claimed spec carries effective lease", claim.body?.lease?.ttl_s === 4 && claim.body?.lease?.max_attempts === 2);

  const claimed = await json("GET", `/jobs/${LEASE_JOB}`);
  check(
    "claim records attempt + lease deadline",
    claimed.body?.status === "claimed" && claimed.body?.attempts === 1 && !!claimed.body?.lease_deadline,
    JSON.stringify(claimed.body),
  );

  // A live runner beacons; that must hold the lease open past its original deadline.
  await sleep(1500);
  const beacon = await json("POST", "/results", {
    schema: 1, kind: "beacon", device_id: DEVICE, job_id: LEASE_JOB,
    beacon: { battery_pct: 66, charging: true, thermal: "fair" },
  });
  check("beacon reports lease renewed", beacon.body?.lease_renewed === true, JSON.stringify(beacon.body));
  await sleep(1000);
  const held = await json("POST", "/jobs/sweep");
  check("renewed lease survives the sweep", !held.body?.requeued?.includes(LEASE_JOB), JSON.stringify(held.body));
  check("job still claimed after renewal", (await json("GET", `/jobs/${LEASE_JOB}`)).body?.status === "claimed");

  // Now the runner dies: beacons stop, the lease lapses, the sweep requeues it.
  // Comfortably past the renewed four-second deadline, for the same reason.
  await sleep(5000);
  const swept = await json("POST", "/jobs/sweep");
  check("sweep requeues the expired claim", swept.body?.requeued?.includes(LEASE_JOB), JSON.stringify(swept.body));
  const requeued = await json("GET", `/jobs/${LEASE_JOB}`);
  check(
    "requeued job is claimable again, claimant cleared",
    requeued.body?.status === "queued" && requeued.body?.claimed_by === null && requeued.body?.lease_deadline === null,
    JSON.stringify(requeued.body),
  );
  check("requeue records why", /lease expired/.test(requeued.body?.last_error ?? ""), requeued.body?.last_error);

  // A beacon for a job nobody holds tells the runner to give up.
  const orphan = await json("POST", "/results", {
    schema: 1, kind: "beacon", device_id: DEVICE, job_id: LEASE_JOB,
    beacon: { battery_pct: 65, charging: true, thermal: "fair" },
  });
  check("beacon on an unclaimed job reports no renewal", orphan.body?.lease_renewed === false, JSON.stringify(orphan.body));

  // Second (and last) attempt: another device picks it up and dies the same way.
  const reclaim = await json("GET", `/devices/${DEVICE}/next-job`);
  check("requeued job is handed out again", reclaim.body?.job_id === LEASE_JOB, JSON.stringify(reclaim.body));
  check("retry counts as a second attempt", (await json("GET", `/jobs/${LEASE_JOB}`)).body?.attempts === 2);

  // Past the four-second lease again; the reclaim reset the deadline.
  await sleep(5000);
  const final = await json("POST", "/jobs/sweep");
  // Assert the OUTCOME, not this particular sweep's return value. The collector
  // runs its own sweep every SWEEP_MS, so it frequently gets there first and
  // this call correctly reports nothing left to do -- which made the check fail
  // on a job that had already been failed exactly as intended. A test that goes
  // red when the system worked is the fastest way to teach people to ignore it.
  const exhausted = final.body?.failed?.includes(LEASE_JOB) === true
    || (await json("GET", `/jobs/${LEASE_JOB}`)).body?.status === "failed";
  check("sweep fails the job once attempts run out", exhausted, JSON.stringify(final.body));
  const dead = await json("GET", `/jobs/${LEASE_JOB}`);
  check(
    "exhausted job ends failed, not requeued",
    dead.body?.status === "failed" && dead.body?.attempts === 2 && !!dead.body?.finished_at,
    JSON.stringify(dead.body),
  );
}

// 10. lease defaults: long-running workloads get hours, bad TTLs are rejected.
// Pool nobody is in, so this queued job never interferes with later runs.
{
  const r = await json("POST", "/jobs", {
    schema: 1, job_id: DRAIN_JOB, workload: "drain", executor: "device",
    targets: { pool: `smoke-unclaimable-${run}` },
  });
  check("drain job enqueues without an explicit lease", r.status === 201, JSON.stringify(r));
  const job = await json("GET", `/jobs/${DRAIN_JOB}`);
  check(
    "drain defaults to a multi-hour lease",
    job.body?.lease_ttl_s === 14400 && job.body?.max_attempts === 3,
    JSON.stringify(job.body),
  );

  const bad = await json("POST", "/jobs", {
    schema: 1, job_id: `${DRAIN_JOB}-bad`, workload: "benchmark", executor: "device",
    lease: { ttl_s: 0 },
  });
  check("zero-second lease rejected", bad.status === 400, JSON.stringify(bad));
  const tooLong = await json("POST", "/jobs", {
    schema: 1, job_id: `${DRAIN_JOB}-toolong`, workload: "soak", executor: "device",
    lease: { ttl_s: 999999 },
  });
  check("absurd lease rejected", tooLong.status === 400, JSON.stringify(tooLong));
}

// 11. legacy dashboard shows all of it. Server-rendered and build-step-free,
// so it stays the fallback while the SPA grows into parity.
{
  const html = await (await fetch(`${BASE}/dash/legacy`)).text();
  check("dashboard lists device", html.includes(DEVICE));
  check("dashboard lists both jobs", html.includes(BENCH_JOB) && html.includes(UI_JOB));
  check("dashboard shows benchmark summary", html.includes("tok/s"));
  check("dashboard shows ui-test verdict", html.includes("11 passed / 1 failed"));
  check("dashboard explains the lease failure", html.includes(LEASE_JOB) && html.includes("gave up after 2/2 attempts"));
  const bench = await (await fetch(`${BASE}/dash/legacy/bench`)).text();
  check("legacy bench page renders", bench.includes("Fleet Benchmarks"));
}

// 12. fan-out: one child job per pool device, pinned so only that device claims it
{
  const OTHER = `smoke-tab-${run}`;
  await json("POST", "/devices/register", {
    device_id: OTHER,
    descriptor: { model: "Tab", ram_mb: 4096, os: "android-11" },
    pools: ["ml-capable"],
  });
  const r = await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-fan-${run}`, workload: "benchmark", executor: "device",
    backend: "synthetic", fanout: true, targets: { pool: "ml-capable" },
  });
  const created = (r.body?.fanout ?? []) as string[];
  check(
    "fanout creates children for both pool devices",
    r.status === 201 &&
      created.includes(`smoke-fan-${run}--${DEVICE}`) &&
      created.includes(`smoke-fan-${run}--${OTHER}`),
    JSON.stringify(r.body),
  );

  // OTHER may only claim its own pinned child, never the first device's.
  const claimed = await json("GET", `/devices/${OTHER}/next-job`);
  check(
    "fanout child is pinned to its device",
    claimed.status === 200 && claimed.body?.targets?.device_id === OTHER,
    JSON.stringify(claimed.body),
  );
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: claimed.body.job_id, device_id: OTHER, iter: 0, final: true, ok: true,
  });
  // Drain DEVICE's own pinned child so later sections see an empty queue.
  const mine = await json("GET", `/devices/${DEVICE}/next-job`);
  check("first device claims its own child", mine.status === 200 && mine.body?.job_id === `smoke-fan-${run}--${DEVICE}`);
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: mine.body.job_id, device_id: DEVICE, iter: 0, final: true, ok: true,
  });
}

// 13. exclusive locks: a host lock starves the device agent until released
{
  const LOCK_JOB = `smoke-lock-${run}`;
  const grant = await json("POST", "/locks/acquire", { job_id: LOCK_JOB, device_ids: [DEVICE] });
  check("host acquires device lock", grant.status === 200 && grant.body?.granted?.includes(DEVICE));
  const contested = await json("POST", "/locks/acquire", { job_id: "someone-else", device_ids: [DEVICE] });
  check("second job is denied the lock", contested.body?.denied?.includes(DEVICE), JSON.stringify(contested.body));

  await json("POST", "/jobs", {
    schema: 1, job_id: `${LOCK_JOB}-starved`, workload: "benchmark", executor: "device",
    backend: "synthetic", targets: { device_id: DEVICE },
  });
  const denied = await json("GET", `/devices/${DEVICE}/next-job`);
  check("locked device is not handed work", denied.status === 204, `status=${denied.status}`);

  await json("POST", "/locks/release", { job_id: LOCK_JOB });
  const after = await json("GET", `/devices/${DEVICE}/next-job`);
  check("released device claims work again", after.status === 200 && after.body?.job_id === `${LOCK_JOB}-starved`);
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: `${LOCK_JOB}-starved`, device_id: DEVICE, iter: 0, final: true, ok: true,
  });
}

// 14. scheduler: an every-minute schedule fires on tick, once per minute
{
  const SCHED = `smoke-sched-${run}`;
  const bad = await json("POST", "/schedules", { id: SCHED, cron: "not a cron", template: {} });
  check("invalid cron rejected", bad.status === 400);
  const r = await json("POST", "/schedules", {
    id: SCHED, cron: "* * * * *", enabled: true,
    // Pinned to a device that never exists so the fired job stays queued and
    // later sections' claim order is undisturbed.
    template: { schema: 1, workload: "benchmark", executor: "device", backend: "synthetic",
                targets: { device_id: "smoke-nonexistent-device" } },
  });
  check("schedule created", r.status === 201, JSON.stringify(r.body));
  const tick = await json("POST", "/schedules/tick");
  const fired = (tick.body?.fired ?? []) as string[];
  check("tick fires the schedule", fired.some((j) => j.startsWith(SCHED)), JSON.stringify(tick.body));
  const tick2 = await json("POST", "/schedules/tick");
  check(
    "same minute does not double-fire",
    !((tick2.body?.fired ?? []) as string[]).some((j) => j.startsWith(SCHED)),
    JSON.stringify(tick2.body),
  );
  const off = await json("PATCH", `/schedules/${SCHED}`, { enabled: false });
  check("schedule disables", off.status === 200 && off.body?.enabled === false);
}

// 15. CI statuses are recorded but never posted while the integration is off
{
  const CI_JOB = `smoke-ci-${run}`;
  await json("POST", "/jobs", {
    schema: 1, job_id: CI_JOB, workload: "benchmark", executor: "device",
    backend: "synthetic", targets: { device_id: DEVICE },
    report_to: { github_status: "addisdev/example@deadbeef" },
  });
  const claimed = await json("GET", `/devices/${DEVICE}/next-job`);
  check("ci job claimed", claimed.status === 200 && claimed.body?.job_id === CI_JOB);
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: CI_JOB, device_id: DEVICE, iter: 0, final: true, ok: false,
  });
  const reports = await json("GET", "/status-reports");
  const row = ((reports.body ?? []) as { job_id: string; state: string; posted: number; detail: string }[])
    .find((r) => r.job_id === CI_JOB);
  check("status recorded as failure", row?.state === "failure", JSON.stringify(row));
  check("status NOT posted (CI off)", row?.posted === 0 && (row?.detail ?? "").includes("dry run"), JSON.stringify(row));
}

// 16. pipeline event rails: publish/poll with a cursor
{
  const TOPIC = `smoke-topic-${run}`;
  const e1 = await json("POST", `/events/${TOPIC}`, { prompt: "first" });
  const e2 = await json("POST", `/events/${TOPIC}`, { prompt: "second" });
  check("events publish", e1.status === 201 && e2.status === 201 && e2.body.id > e1.body.id);
  const p1 = await json("GET", `/events/${TOPIC}/poll?after=0`);
  check("poll returns first event", p1.status === 200 && p1.body?.payload?.prompt === "first");
  const p2 = await json("GET", `/events/${TOPIC}/poll?after=${p1.body.id}`);
  check("cursor advances to second event", p2.status === 200 && p2.body?.payload?.prompt === "second");
}

// 17. targets.match: descriptor expressions gate claims and fan-out
{
  const BIG = `smoke-big-${run}`, SMALL = `smoke-small-${run}`;
  await json("POST", "/devices/register", { device_id: BIG, descriptor: { model: "Big", ram_mb: 8000, os: "android-14" }, pools: [MATCH_POOL] });
  await json("POST", "/devices/register", { device_id: SMALL, descriptor: { model: "Small", ram_mb: 2000, os: "android-11" }, pools: [MATCH_POOL] });
  const bad = await json("POST", "/jobs", { schema: 1, job_id: `smoke-match-bad-${run}`, workload: "benchmark", executor: "device", targets: { match: "ram_mb >>> 4" } });
  check("invalid match expression rejected", bad.status === 400, JSON.stringify(bad.body));
  const fan = await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-match-${run}`, workload: "benchmark", executor: "device", backend: "synthetic",
    fanout: true, targets: { pool: MATCH_POOL, match: "ram_mb >= 4000 && os ~ 'android'" },
  });
  const kids = (fan.body?.fanout ?? []) as string[];
  check("fanout honors match (only the big device)", kids.length === 1 && kids[0].endsWith(BIG), JSON.stringify(fan.body));
  await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-match-claim-${run}`, workload: "benchmark", executor: "device", backend: "synthetic",
    targets: { pool: MATCH_POOL, match: "ram_mb < 3000" },
  });
  const bigClaim = await json("GET", `/devices/${BIG}/next-job`);
  check("big device claims only its fanout child, not the <3000 job", bigClaim.status === 200 && bigClaim.body?.job_id === kids[0], JSON.stringify(bigClaim.body));
  await json("POST", "/results", { schema: 1, kind: "result", job_id: kids[0], device_id: BIG, iter: 0, final: true, ok: true });
  const bigAgain = await json("GET", `/devices/${BIG}/next-job`);
  check("match excludes big device from the <3000 job", bigAgain.status === 204, `status=${bigAgain.status}`);
  const smallClaim = await json("GET", `/devices/${SMALL}/next-job`);
  check("small device claims the <3000 job", smallClaim.status === 200 && smallClaim.body?.job_id === `smoke-match-claim-${run}`, JSON.stringify(smallClaim.body));
  await json("POST", "/results", { schema: 1, kind: "result", job_id: `smoke-match-claim-${run}`, device_id: SMALL, iter: 0, final: true, ok: true });
}

// --- dashboard API (plan D0) ---

// 18. the read API answers for every screen, with UTC-marked timestamps
{
  const health = await json("GET", "/api/health");
  check("api health ok", health.status === 200 && health.body?.ok === true, JSON.stringify(health.body));
  check("api health carries an instance id", typeof health.body?.instance === "string");

  const ov = await json("GET", "/api/overview?fresh=1");
  const o = ov.body;
  check("overview returns", ov.status === 200, JSON.stringify(ov).slice(0, 200));
  check("overview counts the smoke devices", (o?.devices?.total ?? 0) >= 2, JSON.stringify(o?.devices));
  check("overview counts closed jobs", (o?.queue?.done_24h ?? 0) >= 1, JSON.stringify(o?.queue));
  check("overview lists the failed lease job", (o?.recent_failures ?? []).some((f: any) => f.job_id === LEASE_JOB));
  check("overview surfaces schedules", typeof o?.schedules?.total === "number", JSON.stringify(o?.schedules));
  // SQLite stores "YYYY-MM-DD HH:MM:SS" in UTC with no zone marker; every
  // timestamp leaving the API must be unambiguous or the browser shifts it.
  check("overview timestamps are UTC-marked", /Z$/.test(o?.generated_at ?? ""), o?.generated_at);

  const devices = await json("GET", "/api/devices");
  const dev = (devices.body?.devices ?? []).find((d: any) => d.device_id === DEVICE);
  check("device list includes the smoke device", !!dev, JSON.stringify(devices.body?.devices?.length));
  check("device carries derived status", ["online", "stale", "offline"].includes(dev?.status), dev?.status);
  check("device carries parsed descriptor + pools", dev?.descriptor?.model === "Pixel 4a" && dev?.pools?.includes("ml-capable"));
  check("device beacon is flattened", dev?.beacon?.thermal === "fair" || dev?.beacon?.thermal === "nominal", JSON.stringify(dev?.beacon));
  check("device list exposes the pool facet", (devices.body?.pools ?? []).includes("android-ui"));
  check("device timestamps are UTC-marked", /Z$/.test(dev?.last_seen ?? ""), dev?.last_seen);

  const detail = await json("GET", `/api/devices/${DEVICE}`);
  check("device detail returns", detail.status === 200 && detail.body?.device_id === DEVICE);
  check("device detail lists its jobs", (detail.body?.jobs ?? []).some((j: any) => j.job_id === BENCH_JOB));
  check("device detail lists its benchmarks", (detail.body?.benchmarks ?? []).length >= 1);
  check("unknown device 404s", (await json("GET", "/api/devices/no-such-device")).status === 404);

  const beacons = await json("GET", `/api/devices/${DEVICE}/beacons?hours=24`);
  check("beacon history returns samples", (beacons.body?.samples ?? []).length >= 1, JSON.stringify(beacons.body?.count));
  check("beacon samples are chronological", (() => {
    const ts = (beacons.body?.samples ?? []).map((s: any) => s.ts);
    return ts.every((t: string, i: number) => i === 0 || t >= ts[i - 1]);
  })());

  const jobs = await json("GET", "/api/jobs?per_page=200");
  check("job list returns", jobs.status === 200 && Array.isArray(jobs.body?.jobs));
  check("job list paginates", typeof jobs.body?.total === "number" && jobs.body?.page === 1);
  check("job list reports status facets", typeof jobs.body?.status_counts?.done === "number", JSON.stringify(jobs.body?.status_counts));
  check("job list reports workload + pool facets for the filter UI",
    (jobs.body?.workloads ?? []).includes("ui-test") && (jobs.body?.pools ?? []).includes("android-ui"),
    JSON.stringify({ workloads: jobs.body?.workloads, pools: jobs.body?.pools }));
  const byPool = await json("GET", "/api/jobs?pool=android-ui");
  check("job filter narrows by pool", (byPool.body?.jobs ?? []).length > 0 && (byPool.body?.jobs ?? []).every((j: any) => j.pool === "android-ui"));
  const byDevice = await json("GET", `/api/jobs?device=${DEVICE}`);
  check("job filter narrows by device", (byDevice.body?.jobs ?? []).some((j: any) => j.job_id === BENCH_JOB));
  const filtered = await json("GET", "/api/jobs?status=failed");
  check(
    "job filter narrows to failed",
    (filtered.body?.jobs ?? []).length > 0 && (filtered.body?.jobs ?? []).every((j: any) => j.status === "failed"),
    JSON.stringify((filtered.body?.jobs ?? []).map((j: any) => j.status)),
  );
  const byWorkload = await json("GET", "/api/jobs?workload=ui-test");
  check("job filter narrows by workload", (byWorkload.body?.jobs ?? []).every((j: any) => j.workload === "ui-test"));
  const searched = await json("GET", `/api/jobs?q=${encodeURIComponent(BENCH_JOB)}`);
  check("job search finds by id", (searched.body?.jobs ?? []).some((j: any) => j.job_id === BENCH_JOB));

  const jobDetail = await json("GET", `/api/jobs/${BENCH_JOB}`);
  check("job detail returns the spec", jobDetail.body?.spec?.model?.name === "smoke-model", JSON.stringify(jobDetail.body?.spec));
  check("job detail includes result rows", (jobDetail.body?.results ?? []).length >= 3, String((jobDetail.body?.results ?? []).length));
  check("job detail resolves input artifacts", (jobDetail.body?.artifacts ?? []).some((a: any) => a.role === "input" && a.in_store));
  check("job detail derives a timeline", (jobDetail.body?.derived_timeline ?? []).length >= 2);
  check("unknown job 404s", (await json("GET", "/api/jobs/no-such-job")).status === 404);

  // Fan-out children must resolve to their parent even though the parent id
  // itself contains no separator ambiguity by luck alone.
  const child = await json("GET", `/api/jobs/smoke-fan-${run}--${DEVICE}`);
  check("fanout child names its parent", child.body?.parent === `smoke-fan-${run}`, JSON.stringify(child.body?.parent));

  const results = await json("GET", `/api/results?job=${BENCH_JOB}`);
  check("results endpoint filters by job", (results.body?.results ?? []).every((r: any) => r.job_id === BENCH_JOB));
  const bench = await json("GET", "/api/results/bench");
  const configs = (bench.body?.configs ?? []) as any[];
  check("bench view groups by configuration", configs.length > 0, JSON.stringify(configs.map((c: any) => c.config)));
  // Find the configuration this run's real benchmark landed in — other smoke
  // sections close benchmark jobs with no metrics at all, and those are
  // legitimately their own (empty) configurations.
  const entry = configs
    .flatMap((c: any) => (c.devices ?? []).map((d: any) => ({ config: c.config, ...d })))
    .find((d: any) => d.latest?.job_id === BENCH_JOB);
  check("bench view includes the smoke benchmark", !!entry, JSON.stringify(configs.map((c: any) => c.config)));
  check("bench config names model, quant and backend", /smoke-model Q4_K_M · llama\.cpp/.test(entry?.config ?? ""), entry?.config);
  check("bench view keeps prefill and decode separate", entry?.latest?.decode_tok_s != null && entry?.latest?.prefill_tok_s != null, JSON.stringify(entry?.latest));
  check("bench view labels the memory method", entry?.latest?.mem_method === "pss", JSON.stringify(entry?.latest));
  // The host executor posts a ui-test verdict the way it actually does: the
  // per-device row carries the test outcome and is NOT final, and a separate
  // host:<name> row is final and carries no test data. Filtering the matrix on
  // `final` therefore selected exactly the rows with nothing in them, and every
  // real executor-driven run was invisible.
  const EXEC_UI = `smoke-exec-ui-${run}`;
  await json("POST", "/jobs", {
    schema: 1, job_id: EXEC_UI, workload: "ui-test", executor: "host",
    app: { name: "fleet-runner", build: "exec-shape" },
    suite: { kind: "maestro", flows: "fleetrunner/smoke.yaml" },
    targets: { pool: `smoke-unclaimable-${run}` },
  });
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: EXEC_UI, device_id: DEVICE, iter: 0,
    ok: true, test: { passed: 3, failed: 0, artifacts: [] },
  });
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: EXEC_UI, device_id: "host:smoke-exec", iter: 0, final: true, ok: true,
  });

  const ui = await json("GET", "/api/results/ui");
  const execRun = (ui.body?.runs ?? []).find((r: any) => r.job_id === EXEC_UI && r.device_id === DEVICE);
  check("a non-final per-device verdict still reaches the ui view", !!execRun && execRun.passed === 3, JSON.stringify(execRun));
  check("the executor's own host: summary is not treated as a device", !(ui.body?.devices ?? []).includes("host:smoke-exec"), JSON.stringify(ui.body?.devices));
  check("that run appears in the build x device matrix", (ui.body?.matrix ?? []).some((m: any) => m.build.includes("exec-shape") && m.cells.some((c: any) => c.device === DEVICE && c.latest)), "executor-shaped run missing from the matrix");
  check("ui results carry the verdict", (ui.body?.runs ?? []).some((r: any) => r.job_id === UI_JOB && r.ok === false && r.failed === 1));

  const sys = await json("GET", "/api/system");
  check("system reports db counts", (sys.body?.db?.counts?.jobs ?? 0) > 0, JSON.stringify(sys.body?.db?.counts));
  check("system reports artifact usage", (sys.body?.artifacts?.files ?? 0) >= 1);
  check("system reports CI as unarmed", sys.body?.ci?.armed === false, JSON.stringify(sys.body?.ci));

  const scheds = await json("GET", "/api/schedules");
  const sched = (scheds.body?.schedules ?? []).find((s: any) => s.id === `smoke-sched-${run}`);
  check("schedule view computes the next run", !!sched && typeof sched.next_run === "string", JSON.stringify(sched));
  check("disabled schedule is not reported missed", sched?.missed === false, JSON.stringify(sched));

  const arts = await json("GET", "/api/artifacts");
  check("artifact list reports on-disk state", (arts.body?.artifacts ?? []).some((a: any) => a.on_disk === true));
  check("artifact list counts references", (arts.body?.artifacts ?? []).some((a: any) => a.references > 0), JSON.stringify(arts.body?.artifacts?.[0]));

  const topics = await json("GET", "/api/events");
  check("event topics are listed", (topics.body?.topics ?? []).some((t: any) => t.topic === `smoke-topic-${run}`));
  const tail = await json("GET", `/api/events/smoke-topic-${run}?limit=5`);
  check("event tail returns payloads", (tail.body?.events ?? []).some((e: any) => e.payload?.prompt === "second"));

  const locks = await json("GET", "/api/locks");
  check("locks endpoint answers", locks.status === 200 && Array.isArray(locks.body?.locks));

  const notFound = await json("GET", "/api/nope");
  check("unknown api path returns JSON, not HTML", notFound.status === 404 && typeof notFound.body?.error === "string", JSON.stringify(notFound));
}

// 19. the live stream pushes fleet changes as they happen
{
  const SSE_JOB = `smoke-sse-${run}`;
  const ac = new AbortController();
  const res = await fetch(`${BASE}/api/stream`, { headers: { accept: "text/event-stream" }, signal: ac.signal });
  check("stream connects as text/event-stream", res.status === 200 && (res.headers.get("content-type") ?? "").includes("text/event-stream"), String(res.status));

  const seen: string[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const pump = (async () => {
    // Give up rather than hang the suite if nothing ever arrives.
    const deadline = Date.now() + 8000;
    let buffer = "";
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      seen.push(buffer);
      if (buffer.includes("hello") && buffer.includes(SSE_JOB)) break;
    }
    return buffer;
  })();

  await sleep(300);
  // A job enqueued now must show up on the already-open stream.
  await json("POST", "/jobs", {
    schema: 1, job_id: SSE_JOB, workload: "benchmark", executor: "device",
    backend: "synthetic", targets: { pool: `smoke-unclaimable-${run}` },
  });

  const buffer = await pump;
  ac.abort();
  check("stream sends the hello handshake", /event: hello/.test(buffer), buffer.slice(0, 120));
  check("stream pushes a job event", /event: job/.test(buffer) && buffer.includes(SSE_JOB), buffer.slice(-200));
}

// 20. the SPA is served at /dash without shadowing the API or escaping dist
{
  const dash = await fetch(`${BASE}/dash`);
  const html = await dash.text();
  check("/dash serves html", dash.status === 200 && (dash.headers.get("content-type") ?? "").includes("text/html"));
  // Either the built shell or the build-me placeholder — both are valid states
  // for a checkout, and both must be HTML rather than a 404.
  check("/dash is the SPA shell or its placeholder", /id="app"/.test(html) || /Dashboard not built/.test(html), html.slice(0, 120));

  // Unknown client-side routes fall through to the shell, not to a 404.
  const deep = await fetch(`${BASE}/dash/jobs/${BENCH_JOB}`);
  check("client routes fall through to the shell", deep.status === 200 && (deep.headers.get("content-type") ?? "").includes("text/html"));

  // Traversal must not escape the dist directory.
  for (const attack of ["../package.json", "..%2Fpackage.json", "../../../../etc/passwd"]) {
    const res = await fetch(`${BASE}/dash/${attack}`);
    const body = await res.text();
    check(
      `traversal blocked: ${attack}`,
      !body.includes("fleet-collector") || /id="app"|Dashboard not built/.test(body),
      body.slice(0, 80),
    );
  }
}

// --- dashboard mutations (plan D2) ---

// 21. cancel: a queued job stops, and a claimed one tells its runner to stop
{
  const CANCEL_Q = `smoke-cancel-q-${run}`;
  await json("POST", "/jobs", {
    schema: 1, job_id: CANCEL_Q, workload: "benchmark", executor: "device",
    backend: "synthetic", targets: { pool: `smoke-unclaimable-${run}` },
  });
  const c1 = await json("POST", `/api/jobs/${CANCEL_Q}/cancel`, { reason: "smoke" });
  check("queued job cancels", c1.status === 200 && c1.body?.was === "queued", JSON.stringify(c1.body));
  const after = await json("GET", `/api/jobs/${CANCEL_Q}`);
  check("cancelled is its own status, not failed", after.body?.status === "cancelled", after.body?.status);
  check("cancellation records the reason", after.body?.last_error === "smoke", after.body?.last_error);
  const again = await json("POST", `/api/jobs/${CANCEL_Q}/cancel`);
  check("cancelling a closed job is refused", again.status === 409, JSON.stringify(again.body));

  // Cancelled jobs must not count as failures: alerts and the overview's
  // failed-24h tile are built on that distinction.
  const failedList = await json("GET", "/api/jobs?status=failed&per_page=200");
  check("cancelled job is absent from the failed list", !(failedList.body?.jobs ?? []).some((j: any) => j.job_id === CANCEL_Q));
  const cancelledList = await json("GET", "/api/jobs?status=cancelled");
  check("cancelled is filterable", (cancelledList.body?.jobs ?? []).some((j: any) => j.job_id === CANCEL_Q));

  // A claimed job: the runner finds out through the beacon it already sends.
  const CANCEL_C = `smoke-cancel-c-${run}`;
  await json("POST", "/jobs", {
    schema: 1, job_id: CANCEL_C, workload: "benchmark", executor: "device",
    backend: "synthetic", targets: { device_id: DEVICE },
  });
  const claim = await json("GET", `/devices/${DEVICE}/next-job`);
  check("cancel test job is claimed", claim.body?.job_id === CANCEL_C, JSON.stringify(claim.body));
  const live = await json("POST", "/results", {
    schema: 1, kind: "beacon", device_id: DEVICE, job_id: CANCEL_C,
    beacon: { battery_pct: 80, charging: true, thermal: "nominal" },
  });
  check("beacon renews before cancellation", live.body?.lease_renewed === true);

  const c2 = await json("POST", `/api/jobs/${CANCEL_C}/cancel`);
  check("claimed job cancels", c2.status === 200 && c2.body?.was === "claimed", JSON.stringify(c2.body));
  const dead = await json("POST", "/results", {
    schema: 1, kind: "beacon", device_id: DEVICE, job_id: CANCEL_C,
    beacon: { battery_pct: 80, charging: true, thermal: "nominal" },
  });
  check("cancelled job stops renewing the runner's lease", dead.body?.lease_renewed === false, JSON.stringify(dead.body));
  check("cancelling released the device lock", (c2.body?.locks_released ?? 0) >= 1, JSON.stringify(c2.body));
  // The sweep must leave it alone: a cancelled job is closed, not lapsed.
  const swept = await json("POST", "/jobs/sweep");
  check("sweep does not requeue a cancelled job", !((swept.body?.requeued ?? []) as string[]).includes(CANCEL_C));
}

// 22. retry clones the spec under a fresh id, leaving the original on the record
{
  const r1 = await json("POST", `/api/jobs/${UI_JOB}/retry`, {});
  check("retry enqueues a new job", r1.status === 201 && r1.body?.job_id === `${UI_JOB}-r2`, JSON.stringify(r1.body));
  const clone = await json("GET", `/api/jobs/${UI_JOB}-r2`);
  check("retry carries the original spec", clone.body?.spec?.suite?.kind === "maestro", JSON.stringify(clone.body?.spec));
  check("retry starts fresh", clone.body?.status === "queued" && clone.body?.attempts === 0);
  const original = await json("GET", `/api/jobs/${UI_JOB}`);
  check("original job is untouched by the retry", original.body?.status === "failed");
  const r2 = await json("POST", `/api/jobs/${UI_JOB}-r2/retry`, {});
  check("a second retry does not collide", r2.status === 201 && r2.body?.job_id === `${UI_JOB}-r3`, JSON.stringify(r2.body));
  await json("POST", `/api/jobs/${UI_JOB}-r2/cancel`);
  await json("POST", `/api/jobs/${UI_JOB}-r3/cancel`);
}

// 23. priority reorders the queue without falsifying created_at
{
  const LOW = `smoke-prio-low-${run}`, HIGH = `smoke-prio-high-${run}`;
  const POOL = `smoke-prio-pool-${run}`;
  const PRIO_DEV = `smoke-prio-dev-${run}`;
  await json("POST", "/devices/register", { device_id: PRIO_DEV, descriptor: { model: "Prio" }, pools: [POOL] });
  // LOW is enqueued first, so age alone would hand it out first.
  await json("POST", "/jobs", { schema: 1, job_id: LOW, workload: "benchmark", executor: "device", backend: "synthetic", targets: { pool: POOL } });
  await json("POST", "/jobs", { schema: 1, job_id: HIGH, workload: "benchmark", executor: "device", backend: "synthetic", targets: { pool: POOL } });
  const bump = await json("PATCH", `/api/jobs/${HIGH}`, { priority: 5 });
  check("priority updates", bump.status === 200 && bump.body?.priority === 5, JSON.stringify(bump.body));

  const first = await json("GET", `/devices/${PRIO_DEV}/next-job`);
  check("higher priority is claimed first despite being newer", first.body?.job_id === HIGH, JSON.stringify(first.body?.job_id));
  await json("POST", "/results", { schema: 1, kind: "result", job_id: HIGH, device_id: PRIO_DEV, iter: 0, final: true, ok: true });
  const second = await json("GET", `/devices/${PRIO_DEV}/next-job`);
  check("the older low-priority job follows", second.body?.job_id === LOW);
  await json("POST", "/results", { schema: 1, kind: "result", job_id: LOW, device_id: PRIO_DEV, iter: 0, final: true, ok: true });
}

// 24. target preview agrees with what fan-out actually does
{
  const pv = await json("POST", "/api/jobs/preview-targets", { targets: { pool: MATCH_POOL, match: "ram_mb >= 4000" } });
  check("preview counts matching devices", (pv.body?.count ?? 0) >= 1, JSON.stringify(pv.body));
  check("preview names them", (pv.body?.devices ?? []).every((d: any) => typeof d.device_id === "string"));
  const bad = await json("POST", "/api/jobs/preview-targets", { targets: { match: "ram_mb >>> 4" } });
  check("preview rejects an invalid match expression", bad.status === 400, JSON.stringify(bad.body));

  // The preview's promise has to hold: fan out with the same targets and
  // compare the child count.
  const FAN = `smoke-preview-fan-${run}`;
  const fan = await json("POST", "/api/jobs", {
    schema: 1, job_id: FAN, workload: "benchmark", executor: "device", backend: "synthetic",
    fanout: true, targets: { pool: MATCH_POOL, match: "ram_mb >= 4000" },
  });
  check(
    "fan-out enqueues exactly what the preview promised",
    (fan.body?.fanout ?? []).length === pv.body?.count,
    `preview=${pv.body?.count} fanout=${(fan.body?.fanout ?? []).length}`,
  );
  for (const child of (fan.body?.fanout ?? []) as string[]) {
    const c = await json("GET", `/api/jobs/${child}`);
    check(`fan-out child records its parent (${child.slice(-12)})`, c.body?.parent === FAN, JSON.stringify(c.body?.parent));
    await json("POST", `/api/jobs/${child}/cancel`);
  }
}

// 25. device edits: an override the runner cannot clobber
{
  const EDIT_POOL = `smoke-override-${run}`;
  const patch = await json("PATCH", `/api/devices/${DEVICE}`, {
    name: "shelf top left", notes: "USB hub port 3", pools: [EDIT_POOL],
  });
  check("device edit accepted", patch.status === 200, JSON.stringify(patch.body));
  const dev = await json("GET", `/api/devices/${DEVICE}`);
  check("name and notes persist", dev.body?.name === "shelf top left" && dev.body?.notes === "USB hub port 3");
  check("effective pools use the override", JSON.stringify(dev.body?.pools) === JSON.stringify([EDIT_POOL]), JSON.stringify(dev.body?.pools));
  check("the runner's own pools remain visible", (dev.body?.pools_reported ?? []).includes("ml-capable"), JSON.stringify(dev.body?.pools_reported));

  // The whole point of a separate column: re-registration must not erase it.
  await json("POST", "/devices/register", {
    device_id: DEVICE,
    descriptor: { model: "Pixel 4a", soc: "SD730G", ram_mb: 5793, os: "android-13" },
    pools: ["ml-capable", "android-ui"],
  });
  const after = await json("GET", `/api/devices/${DEVICE}`);
  check("re-registration does not clobber the override", JSON.stringify(after.body?.pools) === JSON.stringify([EDIT_POOL]), JSON.stringify(after.body?.pools));
  check("re-registration does not clobber the name", after.body?.name === "shelf top left");

  // And the queue must honour the override, not the reported pools.
  const OVERRIDE_JOB = `smoke-override-job-${run}`;
  await json("POST", "/jobs", {
    schema: 1, job_id: OVERRIDE_JOB, workload: "benchmark", executor: "device",
    backend: "synthetic", targets: { pool: EDIT_POOL },
  });
  const claimed = await json("GET", `/devices/${DEVICE}/next-job`);
  check("the queue claims through the overridden pool", claimed.body?.job_id === OVERRIDE_JOB, JSON.stringify(claimed.body?.job_id));
  await json("POST", "/results", { schema: 1, kind: "result", job_id: OVERRIDE_JOB, device_id: DEVICE, iter: 0, final: true, ok: true });

  const cleared = await json("PATCH", `/api/devices/${DEVICE}`, { pools: null });
  check("clearing the override restores the reported pools", cleared.status === 200);
  const restored = await json("GET", `/api/devices/${DEVICE}`);
  check("effective pools fall back to the runner's", (restored.body?.pools ?? []).includes("ml-capable"), JSON.stringify(restored.body?.pools));
}

// 26. templates round-trip through the composer's store
{
  const TPL = `smoke-tpl-${run}`;
  const bad = await json("POST", "/api/templates", { id: TPL, spec: { schema: 1, job_id: "nope", workload: "benchmark" } });
  check("template with a job_id is rejected", bad.status === 400, JSON.stringify(bad.body));
  const ok = await json("POST", "/api/templates", {
    id: TPL, name: "smoke template",
    spec: { schema: 1, workload: "benchmark", executor: "device", backend: "synthetic" },
  });
  check("template saved", ok.status === 201, JSON.stringify(ok.body));
  const list = await json("GET", "/api/templates");
  check("template listed with its spec parsed", (list.body?.templates ?? []).some((t: any) => t.id === TPL && t.spec?.backend === "synthetic"));
  check("template delete works", (await json("DELETE", `/api/templates/${TPL}`)).status === 200);
  check("deleting a missing template 404s", (await json("DELETE", `/api/templates/${TPL}`)).status === 404);
}

// 27. forgetting a device keeps its measurements
{
  const GONE = `smoke-gone-${run}`;
  await json("POST", "/devices/register", { device_id: GONE, descriptor: { model: "Gone" }, pools: [] });
  await json("POST", "/results", { schema: 1, kind: "beacon", device_id: GONE, beacon: { battery_pct: 50, charging: false, thermal: "nominal" } });
  // A host-executor job is claimed by the executor, not the device, so only the
  // lock reveals that this device is mid-test. Deleting it anyway would drop
  // the lock and let the device's own agent start work on top of a running
  // UI test.
  await json("POST", "/locks/acquire", { job_id: `smoke-holding-${run}`, device_ids: [GONE] });
  const busy = await json("DELETE", `/api/devices/${GONE}`);
  check("forgetting a host-locked device is refused", busy.status === 409, JSON.stringify(busy.body));
  check("still locked after the refusal", (await json("GET", "/api/locks")).body?.locks?.some((l: any) => l.device_id === GONE));
  await json("POST", "/locks/release", { job_id: `smoke-holding-${run}` });

  const del = await json("DELETE", `/api/devices/${GONE}`);
  check("device forgotten once the lock is gone", del.status === 200, JSON.stringify(del.body));
  check("forgetting an unknown device 404s", (await json("DELETE", `/api/devices/${GONE}`)).status === 404);
  const beacons = await json("GET", `/api/devices/${GONE}/beacons`);
  check("beacon history survives the device row", (beacons.body?.samples ?? []).length >= 1, JSON.stringify(beacons.body?.count));
}

// 28. a device with no battery telemetry is not a low battery
{
  // Asserted by name, not by arithmetic on a global count. Only devices that
  // are still 'online' are counted, so any earlier run's device crossing the
  // staleness threshold mid-measurement would move a total this test never
  // touched — which is exactly the flake an absolute or delta check produced.
  const lowBattery = async () =>
    ((await json("GET", "/api/overview?fresh=1")).body?.devices?.low_battery_devices ?? []) as string[];

  // iOS simulators report -1 for battery: "no battery telemetry", not "1%".
  const SIM = `smoke-sim-${run}`;
  await json("POST", "/devices/register", { device_id: SIM, descriptor: { model: "iPhone 16 Simulator", os: "ios-18.4" }, pools: [] });
  await json("POST", "/results", {
    schema: 1, kind: "beacon", device_id: SIM,
    beacon: { battery_pct: -1, charging: false, thermal: "nominal" },
  });
  // A genuinely flat device, so the check distinguishes "-1 is ignored" from
  // "the list is simply empty".
  const FLAT = `smoke-flat-${run}`;
  await json("POST", "/devices/register", { device_id: FLAT, descriptor: { model: "Flat" }, pools: [] });
  await json("POST", "/results", {
    schema: 1, kind: "beacon", device_id: FLAT,
    beacon: { battery_pct: 7, charging: false, thermal: "nominal" },
  });

  const low = await lowBattery();
  check("a -1 battery is not counted as low", !low.includes(SIM), JSON.stringify(low));
  check("a real flat battery is counted as low", low.includes(FLAT), JSON.stringify(low));
}

// 29b. results views (plan D3)
{
  const drain = await json("GET", "/api/results/drain");
  check("drain view answers", drain.status === 200 && Array.isArray(drain.body?.runs));

  // A drain run reporting the named field must be read straight, and one using
  // the old decode_tok_s slot must still be read — but flagged, because a
  // battery figure stored under a name meaning tokens/second is not a thing to
  // present as a measurement.
  const NAMED = `smoke-drain-named-${run}`, LEGACY = `smoke-drain-legacy-${run}`;
  for (const [id, metrics] of [
    [NAMED, { battery_start_pct: 90, battery_end_pct: 60, drain_pct_per_h: 15 }],
    [LEGACY, { battery_start_pct: 90, battery_end_pct: 60, decode_tok_s: 15 }],
  ] as const) {
    await json("POST", "/jobs", {
      schema: 1, job_id: id, workload: "drain", executor: "host",
      params: { app_id: "com.taylab.fleetrunner" }, targets: { pool: `smoke-unclaimable-${run}` },
    });
    await json("POST", "/results", { schema: 1, kind: "result", job_id: id, device_id: DEVICE, iter: 0, ok: true, metrics });
  }
  const drain2 = await json("GET", "/api/results/drain");
  const named = (drain2.body?.runs ?? []).find((r: any) => r.job_id === NAMED)?.devices?.[0];
  const legacy = (drain2.body?.runs ?? []).find((r: any) => r.job_id === LEGACY)?.devices?.[0];
  check("drain reads the named field straight", named?.pct_per_h === 15 && named?.pct_per_h_inferred === false, JSON.stringify(named));
  check("drain still reads a legacy row, but flags it", legacy?.pct_per_h === 15 && legacy?.pct_per_h_inferred === true, JSON.stringify(legacy));
  for (const id of [NAMED, LEGACY]) await json("POST", `/api/jobs/${id}/cancel`, {});
  const soak = await json("GET", "/api/results/soak");
  check("soak view answers", soak.status === 200 && Array.isArray(soak.body?.runs));
  const vision = await json("GET", "/api/results/vision");
  check("vision view answers", vision.status === 200 && Array.isArray(vision.body?.runs));
  const ui = await json("GET", "/api/results/ui");
  check("ui view builds a build x device matrix", Array.isArray(ui.body?.matrix) && Array.isArray(ui.body?.devices), JSON.stringify(ui.body?.devices));
  // The executor's own `host:<name>` summary row is not a device and must not
  // become a column in the matrix.
  check("ui matrix excludes the host executor row", !(ui.body?.devices ?? []).some((d: string) => d.startsWith("host:")), JSON.stringify(ui.body?.devices));

  // A device named by the fleet's own simulator convention must be flagged, or
  // it lands in a hardware comparison.
  const SIMDEV = `iphone-sim-${run}`;
  await json("POST", "/devices/register", { device_id: SIMDEV, descriptor: { model: "arm64", os: "ios-18.4" }, pools: [] });
  const devs = await json("GET", "/api/devices");
  const simRow = (devs.body?.devices ?? []).find((d: any) => d.device_id === SIMDEV);
  check("a -sim- device id is detected as a simulator", simRow?.simulator === true, JSON.stringify(simRow?.simulator));
  const realRow = (devs.body?.devices ?? []).find((d: any) => d.device_id === DEVICE);
  check("a real device is not mistaken for a simulator", realRow?.simulator === false, JSON.stringify(realRow?.simulator));
}

// 30. operations (plan D4): schedules, artifacts GC, retention, executors
{
  const SCHED2 = `smoke-ops-sched-${run}`;
  const up = await json("POST", "/api/schedules", {
    id: SCHED2, cron: "0 3 * * *", enabled: false,
    template: { schema: 1, workload: "benchmark", executor: "device", backend: "synthetic",
                targets: { device_id: `smoke-nobody-${run}` } },
  });
  check("schedule upserts through the guarded route", up.status === 201, JSON.stringify(up.body));
  const on = await json("PATCH", `/api/schedules/${SCHED2}`, { enabled: true });
  check("schedule enables through the guarded route", on.status === 200 && on.body?.enabled === true);

  // Run-now must not consume the cron dedup key, or the schedule would skip
  // its next real firing.
  const fired = await json("POST", `/api/schedules/${SCHED2}/run`, {});
  check("run-now enqueues immediately", fired.status === 201 && String(fired.body?.job_id ?? "").includes("-manual-"), JSON.stringify(fired.body));
  const after = await json("GET", "/api/schedules");
  const row = (after.body?.schedules ?? []).find((s: any) => s.id === SCHED2);
  check("run-now leaves the cron dedup key untouched", row?.last_run === null, JSON.stringify(row?.last_run));
  await json("POST", `/api/jobs/${fired.body?.job_id}/cancel`, {});
  check("schedule deletes", (await json("DELETE", `/api/schedules/${SCHED2}`)).status === 200);

  // GC must never offer an artifact a job still points at.
  const gc = await json("GET", "/api/artifacts/gc-candidates?days=0");
  const shas = (gc.body?.candidates ?? []).map((c: any) => c.sha256);
  const bench = await json("GET", `/api/jobs/${BENCH_JOB}`);
  const modelSha = bench.body?.spec?.model?.sha256;
  check("gc lists candidates", gc.status === 200 && typeof gc.body?.count === "number", JSON.stringify(gc.body?.count));
  check("gc never offers a referenced artifact", !shas.includes(modelSha), `${modelSha} was offered for deletion`);
  const refusal = await json("DELETE", `/api/artifacts/${modelSha}`);
  check("deleting a referenced artifact is refused", refusal.status === 409, JSON.stringify(refusal.body));

  // Retention defaults to a dry run: the count comes before the deletion.
  const dry = await json("POST", "/api/system/retention", { beacon_days: 3650, event_days: 3650 });
  check("retention dry-runs by default", dry.body?.dry_run === true && typeof dry.body?.would_delete?.beacons === "number", JSON.stringify(dry.body));
  const bad = await json("POST", "/api/system/retention", { beacon_days: 0 });
  check("retention rejects a zero-day window", bad.status === 400, JSON.stringify(bad.body));

  const sweep = await json("POST", "/api/system/sweep", {});
  check("sweep runs through the guarded route", sweep.status === 200 && Array.isArray(sweep.body?.requeued));

  // The executor registers itself simply by polling, so this needs no new
  // endpoint on the executor side.
  await json("GET", `/executor/next-job?name=smoke-exec-${run}`);
  const execs = await json("GET", "/api/executors");
  const mine = (execs.body?.executors ?? []).find((e: any) => e.name === `smoke-exec-${run}`);
  check("a polling executor is recorded", !!mine, JSON.stringify((execs.body?.executors ?? []).map((e: any) => e.name)));
  check("a just-polled executor reads as polling", mine?.status === "polling", JSON.stringify(mine));
}

// 31. alerts (plan D5): fire, dedup, acknowledge, snooze, resolve
{
  const BATT = `smoke-alert-batt-${run}`;
  await json("POST", "/devices/register", { device_id: BATT, descriptor: { model: "AlertTest" }, pools: [] });
  await json("POST", "/results", {
    schema: 1, kind: "beacon", device_id: BATT,
    beacon: { battery_pct: 6, charging: false, thermal: "nominal" },
  });

  const tick1 = await json("POST", "/api/alerts/tick", {});
  check("alert tick runs", tick1.status === 200, JSON.stringify(tick1.body));
  const list1 = await json("GET", "/api/alerts");
  const batt = (list1.body?.alerts ?? []).find((a: any) => a.rule === "low-battery" && a.subject === BATT);
  check("a flat device raises a low-battery alert", !!batt, JSON.stringify((list1.body?.alerts ?? []).map((a: any) => a.rule)));
  check("the failed lease job raises a job-failed alert", (list1.body?.alerts ?? []).some((a: any) => a.rule === "job-failed" && a.subject === LEASE_JOB));
  check("alerts report whether a webhook exists", typeof list1.body?.webhook === "boolean");
  // The Schedules page and the alert rule must call the same schedule late at
  // the same moment, or the banner stays silent while another screen says
  // something is wrong.
  const sysThresh = (await json("GET", "/api/alerts")).body?.thresholds?.scheduleLateS;
  check("the missed-schedule threshold is shared, not duplicated", sysThresh === 300, JSON.stringify(sysThresh));

  // A condition that stays true is one alert, not one per tick — the whole
  // point of storing alerts as state.
  await json("POST", "/api/alerts/tick", {});
  const list2 = await json("GET", "/api/alerts");
  const same = (list2.body?.alerts ?? []).filter((a: any) => a.rule === "low-battery" && a.subject === BATT);
  check("a persisting condition does not duplicate", same.length === 1, `${same.length} rows`);
  check("but it does count the sightings", (same[0]?.seen_count ?? 0) >= 2, JSON.stringify(same[0]?.seen_count));

  const acked = await json("POST", `/api/alerts/${batt.id}/ack`, {});
  check("alert acknowledges", acked.status === 200 && acked.body?.state === "acked", JSON.stringify(acked.body));
  const list3 = await json("GET", "/api/alerts");
  const stillThere = (list3.body?.alerts ?? []).find((a: any) => a.id === batt.id);
  check("an acknowledged alert stays listed", stillThere?.state === "acked", JSON.stringify(stillThere?.state));

  const jobAlert = (list3.body?.alerts ?? []).find((a: any) => a.rule === "job-failed");
  const snoozed = await json("POST", `/api/alerts/${jobAlert.id}/snooze`, { minutes: 30 });
  check("alert snoozes", snoozed.status === 200 && snoozed.body?.state === "snoozed", JSON.stringify(snoozed.body));
  check("snooze rejects a zero window", (await json("POST", `/api/alerts/${jobAlert.id}/snooze`, { minutes: 0 })).status === 400);

  // The condition clearing is the only thing that resolves an alert.
  await json("POST", "/results", {
    schema: 1, kind: "beacon", device_id: BATT,
    beacon: { battery_pct: 90, charging: true, thermal: "nominal" },
  });
  await json("POST", "/api/alerts/tick", {});
  const list4 = await json("GET", "/api/alerts?state=open,acked,snoozed,resolved");
  const resolved = (list4.body?.alerts ?? []).find((a: any) => a.id === batt.id);
  check("charging the device resolves its alert", resolved?.state === "resolved", JSON.stringify(resolved?.state));
  check("the resolved alert keeps its history", !!resolved?.first_seen && !!resolved?.resolved_at, JSON.stringify(resolved));
  const openOnly = await json("GET", "/api/alerts?state=open");
  check("resolved alerts drop out of the open list", !(openOnly.body?.alerts ?? []).some((a: any) => a.id === batt.id));
  check("acking an unknown alert 404s", (await json("POST", "/api/alerts/999999/ack", {})).status === 404);
}

// 32. enrolment (adding a device to the fleet)
{
  const enroll = await json("GET", "/api/enroll");
  check("enroll endpoint answers", enroll.status === 200, JSON.stringify(enroll.body).slice(0, 120));
  // The QR has to encode an address a phone can reach. Loopback is a perfectly
  // good URL for the operator and a useless one for a device, so the endpoint
  // reports the host's own non-loopback interfaces rather than echoing back
  // whatever the browser happened to connect on.
  const bases = (enroll.body?.bases ?? []) as { url: string; kind: string }[];
  check("enrol advertises at least one reachable address", bases.length >= 1, JSON.stringify(bases));
  check("no loopback address is ever advertised", !bases.some((b) => /127\.|localhost|::1/.test(b.url)), JSON.stringify(bases));
  check("addresses are classified lan or tailnet", bases.every((b) => b.kind === "lan" || b.kind === "tailnet"), JSON.stringify(bases));
  check("enrol lists already-known devices", Array.isArray(enroll.body?.known_device_ids) && enroll.body.known_device_ids.includes(DEVICE));

  // A phone downloading the runner must get a file Android will offer to
  // install, not a 64-character hash with no extension.
  const apkSha = createHash("sha256").update(`fake-apk-${run}`).digest("hex");
  await fetch(`${BASE}/artifacts`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-artifact-name": `fleet-runner-${run}.apk` },
    body: Buffer.from(`fake-apk-${run}`),
  });
  const enroll2 = await json("GET", "/api/enroll");
  check("enrol offers the newest runner APK", (enroll2.body?.runner_apk?.name ?? "").endsWith(".apk"), JSON.stringify(enroll2.body?.runner_apk));
  check("the APK link carries a filename", String(enroll2.body?.runner_apk?.download ?? "").includes("filename="));

  const named = await fetch(`${BASE}/artifacts/${apkSha}?filename=fleet-runner.apk`);
  check("filename becomes a content-disposition", (named.headers.get("content-disposition") ?? "").includes('filename="fleet-runner.apk"'), named.headers.get("content-disposition") ?? "none");
  const bare = await fetch(`${BASE}/artifacts/${apkSha}`);
  check("no filename means no content-disposition", !bare.headers.get("content-disposition"));

  // The name goes straight into a response header, so it is stripped rather
  // than trusted: a CRLF would let a caller invent headers of their own.
  const evil = await fetch(`${BASE}/artifacts/${apkSha}?filename=${encodeURIComponent('a"\r\nX-Evil: yes')}`);
  check("header injection through the filename is stripped", !evil.headers.get("x-evil"), "an injected header survived");
  check("quotes and CRLF do not reach the header", (evil.headers.get("content-disposition") ?? "").includes('filename="aX-Evilyes"'), evil.headers.get("content-disposition") ?? "none");
  const traversal = await fetch(`${BASE}/artifacts/${apkSha}?filename=${encodeURIComponent("../../etc/passwd")}`);
  check("path separators are stripped from the filename", !(traversal.headers.get("content-disposition") ?? "").includes("/"), traversal.headers.get("content-disposition") ?? "none");
}

// 33. targets.executor routes host jobs to a named executor (plan U0)
{
  const PINNED = `smoke-exec-pinned-${run}`, ANY = `smoke-exec-any-${run}`;
  await json("POST", "/jobs", {
    schema: 1, job_id: PINNED, workload: "install", executor: "host",
    app: { name: "x", build: "1", sha256: "0".repeat(64) },
    targets: { executor: "mac-xcode" }, lease: { ttl_s: 60, max_attempts: 1 },
  });
  await json("POST", "/jobs", {
    schema: 1, job_id: ANY, workload: "install", executor: "host",
    app: { name: "x", build: "1", sha256: "0".repeat(64) },
    lease: { ttl_s: 60, max_attempts: 1 },
  });

  // An executor by another name must not take the pinned job -- it should skip
  // past it and claim the unpinned one instead.
  const other = await json("GET", `/executor/next-job?name=shelf-${run}`);
  check("an unnamed executor skips a job pinned to another", other.body?.job_id === ANY, JSON.stringify(other.body?.job_id));

  const right = await json("GET", `/executor/next-job?name=mac-xcode`);
  check("the named executor claims its pinned job", right.body?.job_id === PINNED, JSON.stringify(right.body?.job_id));
  check("the spec still carries the routing", right.body?.targets?.executor === "mac-xcode");

  const shown = await json("GET", `/api/jobs/${PINNED}`);
  check("the api reports which executor a job wants", shown.body?.wants_executor === "mac-xcode", JSON.stringify(shown.body?.wants_executor));
  for (const j of [PINNED, ANY]) await json("POST", `/api/jobs/${j}/cancel`, {});
}

// 29. the legacy dashboard's own links still resolve to legacy pages
{
  const html = await (await fetch(`${BASE}/dash/legacy`)).text();
  // The whole point of legacy is that it works when the SPA is not built, so a
  // link from it into the SPA shell would strand the operator.
  check("legacy links to the legacy bench page", html.includes('href="/dash/legacy/bench"'), "legacy dash links off to a removed route");
  const bench = await (await fetch(`${BASE}/dash/legacy/bench`)).text();
  check("legacy bench links back to the legacy dash", bench.includes('href="/dash/legacy"'));
}

// 30. the web-test workload: a URL target, no device
{
  const WEB = `smoke-web-${run}`;
  const made = await json("POST", "/jobs", {
    schema: 1, job_id: WEB, workload: "web-test", executor: "host",
    app: { name: "aliquant-web", build: "smoke" },
    suite: { kind: "playwright", flows: "aliquant" },
    params: { browser: "chromium" },
    // No `targets.match`: a browser is not a device, so there is nothing to
    // match against. The URL is the target.
    targets: { executor: `web-${run}`, url: "http://127.0.0.1:4173" },
    lease: { ttl_s: 900, max_attempts: 1 },
  });
  check("a web-test job is accepted", made.status === 201, `status ${made.status} ${JSON.stringify(made.body)}`);

  const claimed = await json("GET", `/executor/next-job?name=web-${run}`);
  check("a host executor claims the web-test job", claimed.body?.job_id === WEB, JSON.stringify(claimed.body?.job_id));
  check("the URL reaches the executor", claimed.body?.targets?.url === "http://127.0.0.1:4173", JSON.stringify(claimed.body?.targets));

  // The two-row shape the dashboard matrix reads: a per-browser verdict that
  // carries the test outcome, and a `final` host summary that closes the job.
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: WEB, device_id: "web:chromium", ok: true,
    test: { passed: 1, failed: 0 },
  });
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: WEB, device_id: `host:web-${run}`, ok: true, final: true,
  });

  const done = await json("GET", `/api/jobs/${WEB}`);
  check("a web-test job completes", done.body?.status === "done", JSON.stringify(done.body?.status));
  const browser = (done.body?.results ?? []).find((r: any) => r.device_id === "web:chromium");
  check("the browser verdict is stored under a web: device id", !!browser, "no web:chromium row");
  check("the browser verdict carries the counts", browser?.payload?.test?.passed === 1 && browser?.payload?.test?.failed === 0, JSON.stringify(browser?.payload?.test));

  // A browser is not a device and must never be enrolled as one — otherwise
  // every nightly would add a permanently-offline "device" to the fleet.
  const devs = await json("GET", "/api/devices?limit=500");
  const ghost = (devs.body?.devices ?? []).some((d: any) => String(d.device_id).startsWith("web:"));
  check("a browser is not enrolled as a device", !ghost, "a web: pseudo-device leaked into the device list");
}

// 30b. the web-shots workload: the capture half of the visual-regression matrix
{
  const SHOTS = `smoke-shots-${run}`;
  const made = await json("POST", "/jobs", {
    schema: 1, job_id: SHOTS, workload: "web-shots", executor: "host",
    suite: { kind: "playwright", flows: "aliquant" },
    targets: { executor: `web-${run}`, url: "http://127.0.0.1:4173" },
    lease: { ttl_s: 600, max_attempts: 1 },
  });
  check("a web-shots job is accepted", made.status === 201, `status ${made.status} ${JSON.stringify(made.body)}`);

  const claimed = await json("GET", `/executor/next-job?name=web-${run}`);
  check("a host executor claims the web-shots job", claimed.body?.job_id === SHOTS, JSON.stringify(claimed.body?.job_id));

  // The row shape the executor posts, following drain: per-page rows at
  // iter 1..N, a per-profile summary at iter 0, and the host row closing it.
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: SHOTS, device_id: "web:chromium", iter: 1, ok: true,
    test: { passed: 1, failed: 0 },
  });
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: SHOTS, device_id: "web:chromium", iter: 0, ok: true,
    test: { passed: 1, failed: 0 },
  });
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: SHOTS, device_id: `host:web-${run}`, ok: true, final: true,
  });
  const done = await json("GET", `/api/jobs/${SHOTS}`);
  check("a web-shots job completes", done.body?.status === "done", JSON.stringify(done.body?.status));
  const rows = (done.body?.results ?? []).filter((r: any) => r.device_id === "web:chromium");
  check("per-page and per-profile rows coexist", rows.length === 2, `${rows.length} web:chromium rows`);
}

// 30c. visual baselines: the mutable pointer into the immutable artifact store
{
  const bytes = `baseline-shot-${run}`;
  const up = (await (await fetch(`${BASE}/artifacts`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-artifact-name": "home.png" },
    body: bytes,
  })).json()) as { sha256: string };

  // A baseline may only point at bytes the store actually holds — a pointer
  // into nothing would fail every diff forever while looking like truth.
  const bogus = await json("POST", "/api/visual/baselines/accept", {
    suite: `smoke-suite-${run}`, page: "home", profile: "chromium",
    sha256: "0".repeat(64),
  });
  check("a baseline for a missing artifact is refused", bogus.status === 404, `status ${bogus.status}`);

  const accepted = await json("POST", "/api/visual/baselines/accept", {
    suite: `smoke-suite-${run}`, page: "home", profile: "chromium",
    sha256: up.sha256, job_id: `smoke-shots-${run}`,
  });
  check("a baseline is accepted", accepted.status === 201, `status ${accepted.status} ${JSON.stringify(accepted.body)}`);

  const listed = await json("GET", `/api/visual/baselines?suite=smoke-suite-${run}`);
  const row = (listed.body?.baselines ?? [])[0];
  check("the baseline lists for its suite", row?.sha256 === up.sha256 && row?.page === "home", JSON.stringify(row));
  check("accepted_at is unambiguous UTC", /Z$/.test(row?.accepted_at ?? ""), JSON.stringify(row?.accepted_at));

  // Accepting again replaces the pointer — the store is immutable, the
  // pointer is not, and (suite, page, profile) must never grow duplicates.
  const up2 = (await (await fetch(`${BASE}/artifacts`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-artifact-name": "home2.png" },
    body: `${bytes}-v2`,
  })).json()) as { sha256: string };
  await json("POST", "/api/visual/baselines/accept", {
    suite: `smoke-suite-${run}`, page: "home", profile: "chromium", sha256: up2.sha256,
  });
  const relisted = await json("GET", `/api/visual/baselines?suite=smoke-suite-${run}`);
  check("re-accepting replaces, not duplicates",
    relisted.body?.baselines?.length === 1 && relisted.body.baselines[0].sha256 === up2.sha256,
    JSON.stringify(relisted.body?.baselines));

  // 30d. the review matrix, assembled from the rows' shot blocks
  const SUITE = `smoke-suite-${run}`;
  const MJOB = `smoke-matrix-${run}`;
  await json("POST", "/jobs", {
    schema: 1, job_id: MJOB, workload: "web-shots", executor: "host",
    suite: { kind: "playwright", flows: SUITE },
    targets: { executor: `web-${run}`, url: "http://127.0.0.1:4173" },
    lease: { ttl_s: 600, max_attempts: 1 },
  });
  await json("GET", `/executor/next-job?name=web-${run}`);
  // One page under two profiles: chromium diverged from the up2 baseline,
  // webkit captured with no baseline at all.
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: MJOB, device_id: "web:chromium", iter: 1, ok: false,
    metrics: { diff_pct: 4.2 }, test: { passed: 0, failed: 1 },
    shot: { suite: SUITE, page: "home", profile: "chromium", sha256: up.sha256, diff_sha256: up2.sha256 },
    error: "4.20% of pixels differ (threshold 0.1%)",
  });
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: MJOB, device_id: "web:webkit", iter: 1, ok: true,
    test: { passed: 1, failed: 0 },
    shot: { suite: SUITE, page: "home", profile: "webkit", sha256: up.sha256 },
    error: "new: no baseline — accept this shot to start diffing",
  });
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: MJOB, device_id: `host:web-${run}`, ok: false, final: true,
  });

  const suites = await json("GET", "/api/visual/suites");
  check("the suite appears in the picker", (suites.body?.suites ?? []).includes(SUITE), JSON.stringify(suites.body?.suites));

  const matrix = await json("GET", `/api/visual/matrix?suite=${SUITE}`);
  const cells = matrix.body?.cells ?? [];
  const chromium = cells.find((c: any) => c.profile === "chromium");
  const webkit = cells.find((c: any) => c.profile === "webkit");
  check("the matrix reads the latest run", matrix.body?.latest?.job_id === MJOB, JSON.stringify(matrix.body?.latest));
  check("a cell over threshold with a baseline is diverged",
    chromium?.status === "diverged" && chromium?.diff_pct === 4.2 && chromium?.baseline_sha256 === up2.sha256,
    JSON.stringify(chromium));
  check("a captured cell with no baseline is new, not failed",
    webkit?.status === "new" && webkit?.baseline_sha256 === null,
    JSON.stringify(webkit));
}

// 30e. the site-health and review workloads are accepted and carry named metrics
for (const [workload, device] of [["web-audit", "web:audit"], ["web-unfurl", "web:unfurl"], ["archive", "web:gsc"], ["digest", "web:digest"]] as const) {
  const JOB = `smoke-${workload}-${run}`;
  const made = await json("POST", "/jobs", {
    schema: 1, job_id: JOB, workload, executor: "host",
    ...(workload === "archive"
      ? { params: { source: "gsc", property: "sc-domain:example.com" }, targets: { executor: `web-${run}` } }
      : workload === "digest"
        ? { params: { days: 7 }, targets: { executor: `web-${run}` } }
        : { suite: { kind: "playwright", flows: "aliquant" }, targets: { executor: `web-${run}`, url: "http://127.0.0.1:4173" } }),
    lease: { ttl_s: 600, max_attempts: 1 },
  });
  check(`a ${workload} job is accepted`, made.status === 201, `status ${made.status} ${JSON.stringify(made.body)}`);
  await json("GET", `/executor/next-job?name=web-${run}`);
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: JOB, device_id: device, iter: 0, ok: true,
    metrics: workload === "archive"
      ? { clicks: 5, impressions: 100, ctr_pct: 5 }
      : workload === "digest"
        ? { reviews_count: 18, clusters: 3, avg_rating: 3.4 }
        : { issues_error: 0, issues_warn: 2 },
  });
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: JOB, device_id: `host:web-${run}`, ok: true, final: true,
  });
  const done = await json("GET", `/api/jobs/${JOB}`);
  check(`a ${workload} job completes with its metrics stored`,
    done.body?.status === "done" && !!(done.body?.results ?? []).find((r: any) => r.device_id === device)?.payload?.metrics,
    JSON.stringify(done.body?.status));
}

// 31. build channels: a nightly asks for the latest build, not a pinned hash
{
  const APP = `smoke-app-${run}`;
  const put = async (bytes: string, build: string) =>
    (await (await fetch(`${BASE}/artifacts`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "x-artifact-name": `${build}.apk`,
        "x-artifact-app": APP,
        "x-artifact-build": build,
        "x-artifact-platform": "android",
      },
      body: bytes,
    })).json()) as { sha256: string };

  const older = await put(`older-${run}`, "1.0.0");
  const newer = await put(`newer-${run}`, "1.1.0");
  check("an artifact can declare which app it is", !!older.sha256 && !!newer.sha256);

  // A schedule that fires with sha256: "latest" must resolve to the newest
  // build for that app -- the whole point is that nobody edits a hash.
  const SCHED = `smoke-latest-${run}`;
  await json("POST", "/schedules", {
    id: SCHED,
    // Every minute, so the tick below always considers it due.
    cron: "* * * * *",
    enabled: true,
    template: {
      schema: 1, workload: "install", executor: "host",
      app: { name: APP, build: "latest", sha256: "latest" },
      targets: { executor: `never-${run}` },
      lease: { ttl_s: 600, max_attempts: 1 },
    },
  });
  const tick = await json("POST", "/schedules/tick", {});
  const jobId = (tick.body?.fired ?? []).find((j: string) => j.startsWith(SCHED));
  check("a schedule with a latest build fires", !!jobId, JSON.stringify(tick.body?.fired));

  const fired = await json("GET", `/api/jobs/${jobId}`);
  const spec = fired.body?.spec ?? {};
  check("latest resolves to the newest build", spec.app?.sha256 === newer.sha256,
    `${spec.app?.sha256} (newer=${newer.sha256} older=${older.sha256})`);
  check("the resolved build string is recorded, not the word 'latest'", spec.app?.build === "1.1.0",
    JSON.stringify(spec.app?.build));

  // A nightly for an app nobody has built yet must be SKIPPED, not failed: a
  // job pinned to a build that does not exist would fail in a way that looks
  // exactly like the app being broken.
  const EMPTY = `smoke-nobuild-${run}`;
  await json("POST", "/schedules", {
    id: EMPTY, cron: "* * * * *", enabled: true,
    template: {
      schema: 1, workload: "install", executor: "host",
      app: { name: `never-built-${run}`, build: "latest", sha256: "latest" },
      targets: { executor: `never-${run}` }, lease: { ttl_s: 600, max_attempts: 1 },
    },
  });
  const tick2 = await json("POST", "/schedules/tick", {});
  const firedEmpty = (tick2.body?.fired ?? []).some((j: string) => j.startsWith(EMPTY));
  check("a nightly with no build is skipped, not failed", !firedEmpty, JSON.stringify(tick2.body?.fired));

  // A revert republishes bytes that already exist, so the insert is ignored and
  // the row keeps its ORIGINAL created_at -- which made `latest` resolve to the
  // build the revert replaced. published_at is what makes this come out right.
  await put(`older-${run}`, "1.2-revert");
  const REVERT = `smoke-revert-${run}`;
  await json("POST", "/jobs", {
    schema: 1, job_id: REVERT, workload: "install", executor: "host",
    app: { name: APP, build: "latest", sha256: "latest" },
    targets: { executor: `never-${run}` }, lease: { ttl_s: 600, max_attempts: 1 },
  });
  const reverted = await json("GET", `/api/jobs/${REVERT}`);
  check("a revert republishing older bytes becomes the latest build",
    reverted.body?.spec?.app?.build === "1.2-revert", JSON.stringify(reverted.body?.spec?.app?.build));

  // `latest` is the documented contract for hand-written and CI jobs too, not
  // a scheduler-only convenience.
  check("POST /jobs resolves latest, never storing the literal string",
    reverted.body?.spec?.app?.sha256 === older.sha256, JSON.stringify(reverted.body?.spec?.app?.sha256));

  const GHOST = `smoke-ghost-${run}`;
  const ghost = await json("POST", "/jobs", {
    schema: 1, job_id: GHOST, workload: "install", executor: "host",
    app: { name: `never-built-${run}`, build: "latest", sha256: "latest" },
    targets: { executor: `never-${run}` }, lease: { ttl_s: 600, max_attempts: 1 },
  });
  check("a job asking for a build nobody has published is rejected", ghost.status === 400,
    `status ${ghost.status}`);

  // A pull request's build never becomes `latest`: the nightly tests what was
  // merged. The PR's own job still names it by hash.
  const putPr = async (bytes: string, build: string, channel: string) =>
    fetch(`${BASE}/artifacts`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream", "x-artifact-name": `${build}.apk`,
        "x-artifact-app": APP, "x-artifact-build": build, "x-artifact-channel": channel,
      },
      body: bytes,
    });
  const prRes = await putPr(`pr-${run}`, "pr-42", "pr");
  const pr = (await prRes.json()) as { sha256: string; channel: string | null };
  check("an upload can say it is a pull request's build", prRes.status === 201 && pr.channel === "pr", JSON.stringify(pr));
  const AFTER_PR = `smoke-after-pr-${run}`;
  await json("POST", "/jobs", {
    schema: 1, job_id: AFTER_PR, workload: "install", executor: "host",
    app: { name: APP, build: "latest", sha256: "latest" },
    targets: { executor: `never-${run}` }, lease: { ttl_s: 600, max_attempts: 1 },
  });
  const afterPr = await json("GET", `/api/jobs/${AFTER_PR}`);
  check("latest skips a pull request's build", afterPr.body?.spec?.app?.sha256 === older.sha256,
    `${afterPr.body?.spec?.app?.sha256} (pr=${pr.sha256} merged=${older.sha256})`);
  const PR_JOB = `smoke-pr-job-${run}`;
  const prJob = await json("POST", "/jobs", {
    schema: 1, job_id: PR_JOB, workload: "install", executor: "host",
    app: { name: APP, build: "pr-42", sha256: pr.sha256 },
    targets: { executor: `never-${run}` }, lease: { ttl_s: 600, max_attempts: 1 },
  });
  check("a job may still name a pull request's build by hash", prJob.status === 201, JSON.stringify(prJob.body));
  const listed = await json("GET", `/api/artifacts?app=${encodeURIComponent(APP)}`);
  check("the artifact list shows the channel",
    (listed.body?.artifacts ?? []).some((a: any) => a.sha256 === pr.sha256 && a.channel === "pr"), JSON.stringify(listed.body?.artifacts?.[0]));
  // The same bytes published again from main come off the channel and lead.
  await putPr(`pr-${run}`, "1.3.0", "");
  const MERGED = `smoke-merged-${run}`;
  await json("POST", "/jobs", {
    schema: 1, job_id: MERGED, workload: "install", executor: "host",
    app: { name: APP, build: "latest", sha256: "latest" },
    targets: { executor: `never-${run}` }, lease: { ttl_s: 600, max_attempts: 1 },
  });
  const merged = await json("GET", `/api/jobs/${MERGED}`);
  check("the same bytes republished from main become latest", merged.body?.spec?.app?.sha256 === pr.sha256,
    JSON.stringify(merged.body?.spec?.app));
  // And a PR build matching bytes main already published leaves that row alone.
  await putPr(`older-${run}`, "pr-43", "pr");
  const STILL = `smoke-still-${run}`;
  await json("POST", "/jobs", {
    schema: 1, job_id: STILL, workload: "install", executor: "host",
    app: { name: APP, build: "latest", sha256: "latest" },
    targets: { executor: `never-${run}` }, lease: { ttl_s: 600, max_attempts: 1 },
  });
  const still = await json("GET", `/api/jobs/${STILL}`);
  check("a PR build matching a merged one neither moves nor demotes it", still.body?.spec?.app?.sha256 === pr.sha256,
    JSON.stringify(still.body?.spec?.app));
  const typo = await putPr(`typo-${run}`, "x", "PR-maybe");
  check("an unknown channel is refused, not published", typo.status === 400, String(typo.status));

  for (const id of [SCHED, EMPTY]) await json("DELETE", `/schedules/${id}`, undefined);
  for (const j of [jobId, REVERT, AFTER_PR, PR_JOB, MERGED, STILL]) if (j) await json("POST", `/api/jobs/${j}/cancel`, {});
}

// 31b. a schedule template's job_id is never used, and the response says so
{
  const ID = `smoke-jobid-${run}`;
  const template = { schema: 1, workload: "install", executor: "host", app: { name: "x", sha256: "latest" }, targets: { executor: `never-${run}` } };
  const refused = await json("POST", "/schedules", { id: ID, cron: "0 3 * * *", enabled: false, template: { ...template, job_id: "mine" } });
  check("a schedule template with a job_id is refused", refused.status === 400, JSON.stringify(refused.body));
  const warned = await json("POST", "/api/schedules", { id: ID, cron: "0 3 * * *", enabled: false, template: { ...template, job_id: "" } });
  check("an empty job_id is dropped with a warning", warned.status === 201 && (warned.body?.warnings ?? []).some((w: string) => w.includes("job_id")), JSON.stringify(warned.body));
  const stored = ((await json("GET", "/schedules")).body as any[]).find((s) => s.id === ID);
  check("and is not stored", stored && !("job_id" in stored.template), JSON.stringify(stored?.template));
  const clean = await json("POST", "/schedules", { id: ID, cron: "0 3 * * *", enabled: false, template });
  check("a clean template has no warnings", clean.status === 201 && clean.body?.warnings === undefined, JSON.stringify(clean.body));
  await json("DELETE", `/schedules/${ID}`, undefined);
}

// 32. xcodebuild test counts: what ran, not what the exit code implied
{
  const log = [
    "Test Suite 'GreeneryUITests' started at 2026-08-19 21:00:00.000",
    "Test Case '-[GreeneryUITests.BloomsUITests testBloomAppears]' passed (1.2 seconds).",
    "Test Case '-[GreeneryUITests.BloomsUITests testBloomDismisses]' failed (0.9 seconds).",
    // An entirely ordinary test name that contains the word "failed". A naive
    // substring count reads this as a failure; it passed.
    "Test Case '-[GreeneryUITests.EULAGateUITests testFailedAcceptShowsBanner]' passed (0.4 seconds).",
    "    XCTAssertTrue failed - the banner never appeared",
    "** TEST FAILED **",
  ].join("\n");
  const c = countXcodebuildTests(log);
  check("xcodebuild passes are counted", c.passed === 2, JSON.stringify(c));
  check("xcodebuild failures are counted", c.failed === 1, JSON.stringify(c));
  check("a test NAMED failed is not counted as a failure", c.passed === 2 && c.failed === 1, JSON.stringify(c));

  // A build failure produces no Test Case lines at all. Reporting 0/0 there
  // would render as a green run that tested nothing.
  const none = countXcodebuildTests("error: no such module 'Supabase'\n** BUILD FAILED **");
  check("a build failure yields no test counts", none.passed === 0 && none.failed === 0, JSON.stringify(none));

  // XCTSkip is how a suite says "I could not test this". greenfolio's iOS UI
  // tests skip every case without a signed-in session, and xcodebuild still
  // exits 0 -- so a suite that tested NOTHING must never look like a pass.
  const allSkipped = [
    "Test Case '-[GreenFolioUITests.BloomsUITests testBloomsRowAppears]' started.",
    "Test Case '-[GreenFolioUITests.BloomsUITests testBloomsRowAppears]' skipped (48.2 seconds).",
    "Test Case '-[GreenFolioUITests.BloomsUITests testComposerReachesTheEditor]' skipped (41.1 seconds).",
  ].join("\n");
  const sk = countXcodebuildTests(allSkipped);
  check("skipped tests are counted separately", sk.skipped === 2 && sk.passed === 0 && sk.failed === 0,
    JSON.stringify(sk));
  check("a started line is not counted as a result", sk.skipped + sk.passed + sk.failed === 2,
    JSON.stringify(sk));

  // The verdict rule the executor applies to those counts, asserted here
  // because it is the part that decides whether a nightly is read or ignored.
  const majoritySkipped = (c: { passed: number; failed: number; skipped: number }) =>
    c.skipped > 0 && c.skipped >= c.passed + c.failed;
  // greenfolio-ios today: 7 pass, 9 skip for want of a signed-in session. More
  // of the suite did not run than did, so this is not a green nightly.
  check("a majority-skipped suite is not a pass", majoritySkipped({ passed: 7, failed: 0, skipped: 9 }));
  // The gradual case the all-or-nothing check missed: fixtures rot, one test
  // survives, and the run would otherwise stay green on that survivor.
  check("one survivor among skips is not a pass", majoritySkipped({ passed: 1, failed: 0, skipped: 15 }));
  // A healthy suite with a couple of legitimately-skipped cases still passes.
  check("a few skips in a healthy suite still pass", !majoritySkipped({ passed: 14, failed: 0, skipped: 2 }));

  // What the failure artifact leads with. Both of these were real defects.
  {
    // Real xcodebuild output echoes source, and `error:` is an ordinary Swift
    // argument label -- so a loose match reads this line as a build error.
    const echoed = "        try? outbox.markFailed(op, error: OutboxDeliveryError.undeliverablePayload,";
    const real = "error: Build input files cannot be found: LeaderboardRepository.swift";
    const d = xcodebuildDiagnostics([echoed, real, "/x/F.swift:9:1: warning: deprecated"].join("\n"));
    check("echoed source is not mistaken for a diagnostic", !d.some((l) => l.includes("markFailed")),
      JSON.stringify(d));
    check("both diagnostic shapes are captured", d.length === 2, JSON.stringify(d));

    // An Xcode build routinely emits hundreds of deprecation warnings. Taking
    // the first N in document order pushes the one error off the end.
    const noisy = [
      ...Array.from({ length: 250 }, (_, i) => `/x/F${i}.swift:1:1: warning: deprecated`),
      real,
    ].join("\n");
    const capped = xcodebuildDiagnostics(noisy);
    check("the error survives a log full of warnings", capped.some((l) => l.startsWith("error:")),
      `kept ${capped.length}, first=${capped[0]?.slice(0, 40)}`);
    check("errors come before warnings", capped[0] === real, capped[0]?.slice(0, 60));

    // A compiler diagnostic carries line:column; an XCTest FAILURE carries
    // only a line. Requiring a column dropped every test failure from the
    // artifact -- the single line most worth reading -- while faithfully
    // preserving a hundred deprecation warnings. Observed on a real device
    // run: 10 passed, 1 failed, artifact reported zero errors.
    const xctestFailure =
      "/Users/x/BloomsUITests.swift:228: error: -[Suite testBloomsRowAppears] : failed - collection did not load";
    const withFailure = xcodebuildDiagnostics([
      "/Users/x/File.swift:90:23: warning: capture of self",
      xctestFailure,
    ].join("\n"));
    check("an XCTest failure line is captured despite having no column",
      withFailure.includes(xctestFailure), JSON.stringify(withFailure));
    check("the test failure still outranks the warning", withFailure[0] === xctestFailure,
      withFailure[0]?.slice(0, 60));

    // Tolerating a missing adb must not also tolerate a BROKEN one. A
    // version-mismatched daemon exits non-zero like any other failure, and
    // swallowing it empties the whole Android shelf with nothing in the log.
    check("a missing adb is not worth reporting", !adbFailureIsWorthReporting("ENOENT"));
    check("a wedged adb is worth reporting", adbFailureIsWorthReporting(undefined));
    check("a non-zero adb exit is worth reporting", adbFailureIsWorthReporting("1"));
  }
}

// 33. shelf presence: a host-driven device exists and reads online
{
  // What the host executor now sends every 60s for each attached device. The
  // descriptor is the point: a device registered without one shows on the
  // dashboard and can never be selected by `os ~ 'android'`, so it would sit
  // there looking healthy and never be given work.
  const SHELF = `smoke-shelf-${run}`;
  const reg = await json("POST", "/devices/register", {
    device_id: SHELF,
    descriptor: { model: "SM-G955U1", os: "android-9", ram_mb: 3800, serial: SHELF, attached_to: `exec-${run}` },
    pools: [],
  });
  check("an executor can register an attached device", reg.status === 200 || reg.status === 201, `status ${reg.status}`);

  const listed = (await json("GET", "/api/devices?limit=500")).body?.devices
    ?.find((d: any) => d.device_id === SHELF);
  // The bug this fixes: a cabled phone read `offline` between jobs because
  // nothing refreshed it -- it has no runner app of its own to beacon.
  check("an attached device reads online", listed?.status === "online", JSON.stringify(listed?.status));

  // And it must be targetable, not merely visible.
  const JOB = `smoke-shelf-job-${run}`;
  const made = await json("POST", "/jobs", {
    schema: 1, job_id: JOB, workload: "ui-test", executor: "host",
    app: { name: "x", build: "1", sha256: "deadbeef" },
    suite: { kind: "maestro", flows: "x.yaml", app_id: "com.x" },
    targets: { match: "os ~ 'android'", executor: `exec-${run}` },
    lease: { ttl_s: 600, max_attempts: 1 },
  });
  check("a host job targeting android is accepted", made.status === 201, `status ${made.status}`);
  const claim = await json("GET", `/executor/next-job?name=exec-${run}`);
  check("an executor-registered device is targetable by match", claim.body?.job_id === JOB,
    JSON.stringify(claim.body?.job_id));
  await json("POST", `/api/jobs/${JOB}/cancel`, {});

  // Re-registering is how presence stays fresh, so it must not duplicate.
  await json("POST", "/devices/register", {
    device_id: SHELF, descriptor: { model: "SM-G955U1", os: "android-9", serial: SHELF }, pools: [],
  });
  const all = (await json("GET", "/api/devices?limit=500")).body?.devices ?? [];
  check("re-registering refreshes rather than duplicates",
    all.filter((d: any) => d.device_id === SHELF).length === 1, "duplicate device row");

  // Which attached things may join the fleet at all.
  {
    const SIMS = {
      "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
        { udid: "AB0637DA-212F-4E29-AE5F-26EA006BC168", name: "fleet-iphone-1" },
        { udid: "A92E6FCA-7A8C-4255-ADA2-AF835850A259", name: "iPhone 16 Pro" },
      ],
    };
    check("a fleet simulator joins", fleetOwned(simulatorName("AB0637DA-212F-4E29-AE5F-26EA006BC168", SIMS)));
    // The Xcode Mac is a working machine. A simulator someone booted for five
    // minutes of debugging must not quietly start taking nightly work.
    check("a scratch simulator does not join",
      !fleetOwned(simulatorName("A92E6FCA-7A8C-4255-ADA2-AF835850A259", SIMS)));
    // Real hardware simctl has never heard of is in: somebody cabled it up.
    check("a cabled phone joins", fleetOwned(simulatorName("0123456789abcdef01", SIMS)));
    check("a phone joins even with no simctl at all", fleetOwned(simulatorName("0123456789abcdef01", null)));

    // The rule has to cover every kind of virtual device. Gating iOS only is
    // exactly what let an emulator named `jerv-test` into the fleet.
    check("an emulator serial is recognised as virtual", isAndroidEmulatorSerial("emulator-5554"));
    check("a phone serial is not", !isAndroidEmulatorSerial("0123456789abcdef01"));
    check("a scratch AVD does not join", !fleetOwned("jerv-test"));

    // Membership must gate JOBS, not only presence. It gated only presence,
    // and the gap was invisible until an aliquant suite pinned to simulators
    // ran on fleet-sim-1 AND on a stray iPhone 17 somebody had booted --
    // reporting both as results. "It cannot be registered" and "it cannot be
    // given work" are different claims.
    const bootedOnTheHost = [
      { udid: "1C733669", name: "fleet-sim-1" },
      { udid: "500582F9", name: "iPhone 17" },
    ];
    const sims = { "com.apple.CoreSimulator.SimRuntime.iOS-26-5": bootedOnTheHost };
    const selectable = bootedOnTheHost.filter((d) => fleetOwned(simulatorName(d.udid, sims)));
    check("a job runs only on fleet-owned simulators", selectable.length === 1,
      JSON.stringify(selectable.map((d) => d.name)));
    check("the stray simulator is the one excluded", selectable[0]?.name === "fleet-sim-1",
      String(selectable[0]?.name));
    check("a fleet AVD joins", fleetOwned("fleet-pixel-8"));
  }

  // Telling a physical iPhone from a simulator, using devicectl's real output
  // shape. This matters because devicectl lists simulators AS devices with no
  // isSimulated flag -- the Xcode Mac reports 25 of them and one real phone.
  {
    const DEVICECTL = [
      // A booted simulator. devicectl calls it a connected iPhone 16.
      { identifier: "AB0637DA", platform: "iOS", transport: "sameMachine", tunnelState: "connected",
        pairingState: "paired", marketingName: "iPhone 16", osVersion: "27.0" },
      // Real hardware on the desk. Note tunnelState -- devicectl reports
      // `disconnected` for a cabled phone that answers instantly, because the
      // tunnel is brought up on demand. Gating on it rejected a working phone.
      { identifier: "09A99EFE", platform: "iOS", transport: "wired", tunnelState: "disconnected",
        pairingState: "paired", name: "MiPhone 12 Pro", productType: "iPhone13,3", osVersion: "18.7.8" },
      // Reached over the network and not currently on it: genuinely unreachable.
      { identifier: "OFFLINE1", platform: "iOS", transport: "localNetwork", tunnelState: "disconnected",
        pairingState: "paired", marketingName: "iPhone 16 Pro", osVersion: "26.6" },
      // On the network and answering.
      { identifier: "NETOK001", platform: "iOS", transport: "localNetwork", tunnelState: "connected",
        pairingState: "paired", marketingName: "iPad Air", osVersion: "18.4" },
      // A paired Apple Watch. It used to be filtered out one line into
      // discovery, along with every Apple TV and Vision Pro, because the
      // filter tested `platform !== "iOS"`. It is a fleet device now -- as a
      // watchos target, which is a different thing from an iOS one.
      { identifier: "WATCH001", platform: "watchOS", transport: "localNetwork", tunnelState: "connected",
        pairingState: "paired", marketingName: "Apple Watch Series 11" },
      // A Mac. Never a target: the executor host appears in its own devicectl
      // listing, and the fleet does not drive itself from outside.
      { identifier: "THISMAC1", platform: "macOS", transport: "wired", tunnelState: "connected",
        pairingState: "paired", marketingName: "MacBook Pro" },
    ];
    const phys = physicalApple(DEVICECTL);
    const ids = phys.map((d) => d.identifier);
    check("a simulator reported by devicectl is not physical hardware",
      !ids.includes("AB0637DA"), JSON.stringify(ids));
    // The one that matters: this exact device, wired and answering, was
    // rejected by a tunnelState check.
    check("a wired phone is reachable even when the tunnel reads disconnected",
      ids.includes("09A99EFE"), JSON.stringify(ids));
    check("a network device that is off the network is not offered",
      !ids.includes("OFFLINE1"), "a job would fail on an unreachable device");
    check("a network device that is on the network is offered", ids.includes("NETOK001"), JSON.stringify(ids));
    // The rule changed here, deliberately. A watch was excluded because
    // discovery only ever looked for iOS; it is now discovered, and what keeps
    // it out of an iPhone's job is the platform on the target rather than its
    // absence from the fleet.
    check("a watch is discovered, as Apple hardware", ids.includes("WATCH001"), JSON.stringify(ids));
    check("a watch is not an iOS target", applePlatform("watchOS") === "watchos");
    check("the host Mac is never one of its own targets", !ids.includes("THISMAC1"), JSON.stringify(ids));
        // Three, not two. The watch is the third, and the count is stated here
    // rather than left implicit because this assertion is what would catch a
    // future filter change silently re-narrowing discovery. The Mac is the
    // one entry in the fixture that must never be counted.
    check("exactly the reachable hardware is returned", phys.length === 3, JSON.stringify(ids));

    // What the executor SAYS about a device it is ignoring. The first version
    // said "is paired but not reachable -- unlock it, trust this Mac" for
    // every case, which was actively wrong once the executor moved hosts:
    // pairing is per-Mac and does not travel with the phone, so it advised
    // unlocking an already-unlocked phone while the real fix went unmentioned.
    const unpaired = {
      identifier: "09A99EFE", platform: "iOS", transport: "wired",
      tunnelState: "disconnected", pairingState: "unpaired", name: "MiPhone 12 Pro",
    };
    const reason = appleNotReadyReason(unpaired) ?? "";
    check("an unpaired phone is told to pair, not to unlock",
      reason.includes("not paired") && reason.includes("Trust"), reason);
    check("the unpaired message does not blame the lock screen",
      !reason.toLowerCase().includes("unlock it, trust"), reason);

    // Paired but off the network is a different problem with different advice.
    const offNetwork = { ...unpaired, identifier: "OFFNET", transport: "localNetwork", pairingState: "paired" };
    const r2 = appleNotReadyReason(offNetwork) ?? "";
    check("a paired but unreachable phone is described as such",
      r2.includes("not reachable") && !r2.includes("not paired"), r2);

    // And a device that is fine gets no complaint at all -- otherwise the log
    // fills with noise about working hardware.
    // An iOS-only Mac has no Android SDK. adbDevices used to throw ENOENT
    // there, listTargets propagated it, and the presence sweep's catch
    // swallowed it -- so the host registered NOTHING, silently, including the
    // iPhone cabled to it. Every other enumerator already tolerated its
    // tooling being absent; this one did not, and it went unnoticed because
    // every host until now happened to have adb.
    //
    // Asserted at the collector: a host that can see only iOS devices must
    // still be able to register them.
    const IOSONLY = `smoke-iosonly-${run}`;
    const regd = await json("POST", "/devices/register", {
      device_id: IOSONLY,
      descriptor: { model: "iPhone 12 Pro", os: "ios-18.7.8", serial: IOSONLY, attached_to: `ios-only-${run}` },
      pools: [],
    });
    check("an iOS-only host can register its phone", regd.status === 200 || regd.status === 201,
      `status ${regd.status}`);
    const seenIt = (await json("GET", "/api/devices?limit=500")).body?.devices
      ?.find((d: any) => d.device_id === IOSONLY);
    check("that phone is online and targetable", seenIt?.status === "online", JSON.stringify(seenIt?.status));

    check("a healthy wired phone produces no message",
      appleNotReadyReason({ ...unpaired, pairingState: "paired" }) === null,
      String(appleNotReadyReason({ ...unpaired, pairingState: "paired" })));
  }
}

// 34. a job can ask for real hardware and get only real hardware
{
  // The two iOS targets the Xcode Mac actually has, described the way the
  // executor describes them.
  const SIM = { model: "fleet-iphone-1", os: "ios-27.0", soc: "simulator", kind: "simulator" };
  const PHONE = { model: "iPhone 12 Pro", os: "ios-18.7.8", soc: "iPhone13,3", kind: "device" };

  // The bug this closes: `match` gated only which EXECUTOR claimed a job. Once
  // claimed, the executor ran on every target it could see -- so a nightly
  // meant for an iOS 18 phone also ran on an iOS 27 simulator and reported
  // both. The same expression must mean the same thing in both places.
  check("a match for ios-18 selects the phone", evalMatch("os ~ 'ios-18'", PHONE));
  check("a match for ios-18 rejects the ios-27 simulator", !evalMatch("os ~ 'ios-18'", SIM));

  // device_kind is the blunt instrument for "real hardware, whatever it is",
  // which no descriptor field states honestly: `kind` describes how a device is
  // attached, not what it is.
  const pick = (kind: string, all: { kind: string }[]) => all.filter((d) => d.kind === kind);
  check("device_kind=device selects only hardware",
    pick("device", [SIM, PHONE]).length === 1 && pick("device", [SIM, PHONE])[0] === PHONE);
  check("device_kind=simulator selects only simulators",
    pick("simulator", [SIM, PHONE]).length === 1 && pick("simulator", [SIM, PHONE])[0] === SIM);

  // A malformed expression must not quietly select everything -- that would
  // turn a typo into a job that runs on the whole shelf.
  let threw = false;
  try { evalMatch("os ~~ ", PHONE); } catch { threw = true; }
  check("a malformed match expression throws rather than matching all", threw);

  // And the collector must accept the new field so a job can express it.
  const KIND = `smoke-kind-${run}`;
  const made = await json("POST", "/jobs", {
    schema: 1, job_id: KIND, workload: "ui-test", executor: "host",
    app: { name: "greenfolio-ios", build: "local" },
    suite: { kind: "xcuitest", project: "/tmp/x.xcodeproj", scheme: "X" },
    targets: { executor: `never-${run}`, device_kind: "device", match: "os ~ 'ios-18'" },
    lease: { ttl_s: 600, max_attempts: 1 },
  });
  check("a job may ask for real hardware", made.status === 201, `status ${made.status}`);
  const back = await json("GET", `/api/jobs/${KIND}`);
  check("device_kind survives the round trip", back.body?.spec?.targets?.device_kind === "device",
    JSON.stringify(back.body?.spec?.targets));
  await json("POST", `/api/jobs/${KIND}/cancel`, {});
}

// 35. UI-test sign-in: names travel, secrets do not
{
  // A job spec is stored, served by the API and rendered on the dashboard, so
  // a password in one is published to everyone on the LAN. The account is not
  // a secret and is genuinely useful to see; the password never leaves the
  // executor host's Keychain.
  const OK = `smoke-cred-${run}`;
  const good = await json("POST", "/jobs", {
    schema: 1, job_id: OK, workload: "ui-test", executor: "host",
    app: { name: "greenfolio-ios", build: "local" },
    suite: {
      kind: "xcuitest", project: "/tmp/x.xcodeproj", scheme: "X",
      credentials: {
        account: "showcase@example.com",
        email_var: "GREENFOLIO_TEST_EMAIL",
        password_var: "GREENFOLIO_TEST_PASSWORD",
      },
    },
    targets: { executor: `never-${run}`, device_kind: "device" },
    lease: { ttl_s: 600, max_attempts: 1 },
  });
  check("a job may name the account it signs in as", good.status === 201, `status ${good.status}`);
  const back = await json("GET", `/api/jobs/${OK}`);
  check("the account survives the round trip",
    back.body?.spec?.suite?.credentials?.account === "showcase@example.com",
    JSON.stringify(back.body?.spec?.suite?.credentials));
  await json("POST", `/api/jobs/${OK}/cancel`, {});

  // Permissions ride the same channel: declared in the spec, applied by the
  // executor (simctl privacy grant) before the tests run, so a suite like
  // jerv's never leaves a location dialog parked on a shared simulator.
  const PERM = `smoke-perm-${run}`;
  const perm = await json("POST", "/jobs", {
    schema: 1, job_id: PERM, workload: "ui-test", executor: "host",
    app: { name: "jerv-ios", build: "local" },
    suite: {
      kind: "xcuitest", project: "/tmp/x.xcodeproj", scheme: "X",
      permissions: [{ service: "location-always", bundle_id: "com.taylab.jerv" }],
    },
    targets: { executor: `never-${run}`, device_kind: "simulator" },
    lease: { ttl_s: 600, max_attempts: 1 },
  });
  check("a job may declare permissions to pre-grant", perm.status === 201, `status ${perm.status}`);
  const permBack = await json("GET", `/api/jobs/${PERM}`);
  check("the permission grant survives the round trip",
    permBack.body?.spec?.suite?.permissions?.[0]?.service === "location-always" &&
      permBack.body?.spec?.suite?.permissions?.[0]?.bundle_id === "com.taylab.jerv",
    JSON.stringify(permBack.body?.spec?.suite?.permissions));
  await json("POST", `/api/jobs/${PERM}/cancel`, {});

  // The guard that matters. Refused outright rather than trusting every future
  // caller to remember where secrets belong.
  for (const bad of [
    { suite: { kind: "xcuitest", password: "hunter2" } },
    { params: { api_key: "sk-live-xyz" } },
    { report_to: { token: "ghp_abc" } },
  ]) {
    const res = await json("POST", "/jobs", {
      schema: 1, job_id: `smoke-secret-${run}-${Math.random().toString(36).slice(2, 8)}`,
      workload: "ui-test", executor: "host",
      app: { name: "x", build: "1" }, targets: { executor: `never-${run}` }, ...bad,
    });
    check(`a spec carrying ${Object.keys(bad)[0]} secrets is refused`, res.status === 400,
      `status ${res.status} for ${JSON.stringify(bad)}`);
  }

  // And whatever the suite prints, the password must not reach the artifact
  // store -- xcodebuild echoes its environment in places, and the log is
  // downloadable from the dashboard.
  const log = "env: TEST_RUNNER_GREENFOLIO_TEST_PASSWORD=s3cr3t-value\nTest Case passed";
  const scrubbed = redact(log, ["s3cr3t-value"]);
  check("a password is scrubbed from the uploaded log", !scrubbed.includes("s3cr3t-value"), scrubbed);
  check("scrubbing leaves the rest of the log intact", scrubbed.includes("Test Case passed"));
  // A short string would match half the log; better to leave it than to redact
  // everything into uselessness.
  check("a too-short secret is not used as a scrub pattern", redact("a b c", ["b"]) === "a b c");

  // A missing item and an unreadable one need opposite remedies -- add the
  // entry, versus unlock the keychain. Telling someone to add an item that
  // already exists is the kind of advice that costs an hour.
  const absent = await keychainPassword(`nobody-${run}@example.invalid`, `fleet-absent-${run}`);
  check("a missing keychain item reports as missing",
    absent.ok === false && absent.reason === "missing", JSON.stringify(absent));
}

// --- capability routing ---

// An agent says what it can run; the queue never hands it anything else. The
// hard part is not the filter, it is that a collector upgrade must not idle a
// shelf of runners that predate the field — so "declared nothing" and "declared
// an empty list" have to mean opposite things, and both are asserted here.
{
  const CAPS_POOL = `smoke-caps-${run}`;
  const MODERN = `smoke-caps-modern-${run}`;
  const LEGACY = `smoke-caps-legacy-${run}`;

  await json("POST", "/devices/register", {
    device_id: MODERN, descriptor: { model: "Modern", ram_mb: 8000, os: "android-15" },
    pools: [CAPS_POOL], capabilities: ["benchmark", "batch:litert"],
  });
  // No capabilities key at all: the shape every runner sent before this landed.
  await json("POST", "/devices/register", {
    device_id: LEGACY, descriptor: { model: "Legacy", ram_mb: 4000, os: "android-11" },
    pools: [CAPS_POOL],
  });

  const badCaps = await json("POST", "/devices/register", {
    device_id: `${MODERN}-bad`, descriptor: {}, pools: [], capabilities: "benchmark",
  });
  check("capabilities must be an array", badCaps.status === 400, JSON.stringify(badCaps.body));

  // A workload the collector ships with, pinned to the agent that declares it.
  await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-caps-bench-${run}`, workload: "benchmark", executor: "device",
    backend: "synthetic", targets: { device_id: MODERN },
  });
  const benchClaim = await json("GET", `/devices/${MODERN}/next-job`);
  check("an agent claims a workload it declares",
    benchClaim.status === 200 && benchClaim.body?.job_id === `smoke-caps-bench-${run}`,
    JSON.stringify(benchClaim.body));
  await json("POST", "/results", { schema: 1, kind: "result", job_id: `smoke-caps-bench-${run}`, device_id: MODERN, iter: 0, final: true, ok: true });

  // pipeline is a shipped workload, so it enqueues; MODERN did not declare it,
  // so MODERN is never offered it.
  await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-caps-undeclared-${run}`, workload: "pipeline", executor: "device",
    targets: { device_id: MODERN },
  });
  const refused = await json("GET", `/devices/${MODERN}/next-job`);
  check("an agent is not offered a workload it did not declare", refused.status === 204, `status=${refused.status}`);

  // The same job, offered to the agent that never mentioned capabilities.
  await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-caps-legacy-${run}`, workload: "pipeline", executor: "device",
    targets: { device_id: LEGACY },
  });
  const legacyClaim = await json("GET", `/devices/${LEGACY}/next-job`);
  check("an agent that declared nothing is still offered everything",
    legacyClaim.status === 200 && legacyClaim.body?.job_id === `smoke-caps-legacy-${run}`,
    JSON.stringify(legacyClaim.body));
  await json("POST", "/results", { schema: 1, kind: "result", job_id: `smoke-caps-legacy-${run}`, device_id: LEGACY, iter: 0, final: true, ok: true });

  // A backend pairing satisfies the workload; the bare workload satisfies any
  // backend. MODERN declares batch:litert but not batch.
  await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-caps-litert-${run}`, workload: "batch", executor: "device",
    backend: "litert", targets: { device_id: MODERN },
  });
  const litert = await json("GET", `/devices/${MODERN}/next-job`);
  check("a workload:backend capability satisfies that backend",
    litert.status === 200 && litert.body?.job_id === `smoke-caps-litert-${run}`, JSON.stringify(litert.body));
  await json("POST", "/results", { schema: 1, kind: "result", job_id: `smoke-caps-litert-${run}`, device_id: MODERN, iter: 0, final: true, ok: true });

  await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-caps-coreml-${run}`, workload: "batch", executor: "device",
    backend: "coreml", targets: { device_id: MODERN },
  });
  const coreml = await json("GET", `/devices/${MODERN}/next-job`);
  check("a workload:backend capability does not satisfy a different backend",
    coreml.status === 204, `status=${coreml.status}`);

  // Re-registering without the key keeps what was declared; sending [] clears
  // it. Without this an older build rolling back would widen itself to all.
  await json("POST", "/devices/register", {
    device_id: MODERN, descriptor: { model: "Modern", ram_mb: 8000, os: "android-15" }, pools: [CAPS_POOL],
  });
  const kept = await json("GET", "/api/devices");
  const modernRow = (kept.body?.devices ?? []).find((d: any) => d.device_id === MODERN);
  check("a re-register that omits capabilities keeps them",
    Array.isArray(modernRow?.capabilities) && modernRow.capabilities.includes("benchmark"),
    JSON.stringify(modernRow?.capabilities));
  const legacyRow = (kept.body?.devices ?? []).find((d: any) => d.device_id === LEGACY);
  check("an agent that never declared reads as null, not empty",
    legacyRow?.capabilities === null, JSON.stringify(legacyRow?.capabilities));

  // A workload the collector has never heard of. Refused while nothing can run
  // it, accepted once an agent claims it — that is the whole point of the
  // change: a new runner adds work without a collector release.
  const orphan = await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-caps-orphan-${run}`, workload: "teleport", executor: "device",
  });
  check("an unknown workload no agent can run is refused at enqueue",
    orphan.status === 422, `status=${orphan.status} ${JSON.stringify(orphan.body)}`);

  const NOVEL = `smoke-caps-novel-${run}`;
  await json("POST", "/devices/register", {
    device_id: NOVEL, descriptor: { model: "Novel", ram_mb: 16000, os: "macos-15" },
    pools: [CAPS_POOL], capabilities: ["teleport"],
  });
  const accepted = await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-caps-novel-${run}`, workload: "teleport", executor: "device",
    targets: { device_id: NOVEL },
  });
  check("an unknown workload an agent declares is accepted",
    accepted.status === 200 || accepted.status === 201, `status=${accepted.status} ${JSON.stringify(accepted.body)}`);
  const novelClaim = await json("GET", `/devices/${NOVEL}/next-job`);
  check("and the declaring agent claims it",
    novelClaim.status === 200 && novelClaim.body?.job_id === `smoke-caps-novel-${run}`,
    JSON.stringify(novelClaim.body));
  await json("POST", "/results", { schema: 1, kind: "result", job_id: `smoke-caps-novel-${run}`, device_id: NOVEL, iter: 0, final: true, ok: true });

  // capabilities is readable from a match expression, so a job can target the
  // toolchain an agent has rather than the hardware it runs on.
  check("match reads capabilities", evalMatch("capabilities ~ 'teleport'", { capabilities: ["teleport", "benchmark"] }));
  check("match does not invent capabilities", !evalMatch("capabilities ~ 'teleport'", { capabilities: ["benchmark"] }));

  // Fan-out and the composer's preview must agree with the claim, or the
  // preview promises devices the queue then refuses.
  const fanCaps = await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-caps-fan-${run}`, workload: "pipeline", executor: "device",
    fanout: true, targets: { pool: CAPS_POOL },
  });
  const capKids = (fanCaps.body?.fanout ?? []) as string[];
  check("fanout skips agents that cannot run the workload",
    capKids.length === 1 && capKids[0].endsWith(LEGACY), JSON.stringify(fanCaps.body));
}

// --- laptop constraints ---

// require_charging and min_battery_pct are enforced by the runner against live
// state. These are enforced here, before the claim, because a laptop that is
// merely on battery or merely busy has not failed at anything — the job should
// wait rather than burn an attempt.
{
  const CONS = `smoke-cons-${run}`;
  const beacon = (extra: Record<string, unknown>) =>
    json("POST", "/results", { schema: 1, kind: "beacon", device_id: CONS, beacon: { battery_pct: 90, charging: false, thermal: "nominal", ...extra } });

  await json("POST", "/devices/register", {
    device_id: CONS, descriptor: { model: "MacBook", os: "macos-15", kind: "laptop" },
    pools: [], capabilities: ["benchmark"],
  });

  await beacon({ on_ac: false, idle_s: 0, load_1m: 8 });
  await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-cons-ac-${run}`, workload: "benchmark", executor: "device", backend: "synthetic",
    targets: { device_id: CONS }, constraints: { require_ac: true },
  });
  const onBattery = await json("GET", `/devices/${CONS}/next-job`);
  check("require_ac holds the job while the machine is on battery", onBattery.status === 204, `status=${onBattery.status}`);

  await beacon({ on_ac: true, idle_s: 600, load_1m: 0.2 });
  const onMains = await json("GET", `/devices/${CONS}/next-job`);
  check("and releases it once the machine is on mains",
    onMains.status === 200 && onMains.body?.job_id === `smoke-cons-ac-${run}`, JSON.stringify(onMains.body));
  await json("POST", "/results", { schema: 1, kind: "result", job_id: `smoke-cons-ac-${run}`, device_id: CONS, iter: 0, final: true, ok: true });

  await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-cons-load-${run}`, workload: "benchmark", executor: "device", backend: "synthetic",
    targets: { device_id: CONS }, constraints: { max_load: 1 },
  });
  await beacon({ on_ac: true, idle_s: 600, load_1m: 9 });
  const busy = await json("GET", `/devices/${CONS}/next-job`);
  check("max_load holds the job while the machine is busy", busy.status === 204, `status=${busy.status}`);
  await beacon({ on_ac: true, idle_s: 600, load_1m: 0.1 });
  const quiet = await json("GET", `/devices/${CONS}/next-job`);
  check("and releases it once the machine is quiet",
    quiet.status === 200 && quiet.body?.job_id === `smoke-cons-load-${run}`, JSON.stringify(quiet.body));
  await json("POST", "/results", { schema: 1, kind: "result", job_id: `smoke-cons-load-${run}`, device_id: CONS, iter: 0, final: true, ok: true });

  // A window that cannot contain now, expressed so it stays false whenever the
  // suite runs: two hours that end before the current hour begins.
  const hour = new Date().getHours();
  const from = (hour + 3) % 24;
  const to = (hour + 5) % 24;
  await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-cons-window-${run}`, workload: "benchmark", executor: "device", backend: "synthetic",
    targets: { device_id: CONS }, constraints: { window: { from, to } },
  });
  const outside = await json("GET", `/devices/${CONS}/next-job`);
  check("a window that excludes now holds the job", outside.status === 204, `status=${outside.status} window=${from}-${to}`);

  // The registry knows where it registered from, which is what tells "offline"
  // apart from "on another network".
  const devs = await json("GET", "/api/devices");
  const row = (devs.body?.devices ?? []).find((d: any) => d.device_id === CONS);
  check("registration records the network it came from", typeof row?.last_net === "string", JSON.stringify(row?.last_net));
}

// --- fan-out: host jobs, and one per distinct OS ---
{
  const OSPOOL = `smoke-os-${run}`;
  const mk = (id: string, os: string) =>
    json("POST", "/devices/register", { device_id: id, descriptor: { model: "P", os, ram_mb: 4000 }, pools: [OSPOOL], capabilities: ["benchmark"] });
  await mk(`${OSPOOL}-a`, "android-13");
  await mk(`${OSPOOL}-b`, "android-13");
  await mk(`${OSPOOL}-c`, "android-15");

  const distinct = await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-os-distinct-${run}`, workload: "benchmark", executor: "device", backend: "synthetic",
    fanout: { distinct: "os" }, targets: { pool: OSPOOL },
  });
  const kids = (distinct.body?.fanout ?? []) as string[];
  check("fanout distinct:os makes one child per OS, not per device",
    kids.length === 2, `${kids.length} children: ${JSON.stringify(kids)}`);

  const badDistinct = await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-os-bad-${run}`, workload: "benchmark", executor: "device",
    fanout: { distinct: 7 }, targets: { pool: OSPOOL },
  });
  check("fanout.distinct must name a field", badDistinct.status === 400, `status=${badDistinct.status}`);

  // Host fan-out used to be refused outright; a host child is pinned the same
  // way a device child is and the executor already honours it.
  const hostFan = await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-os-host-${run}`, workload: "install", executor: "host",
    app: { name: "x", build: "1", sha256: "a".repeat(64) },
    fanout: { distinct: "os" }, targets: { pool: OSPOOL, executor: `never-${run}` },
  });
  check("host jobs can fan out too", (hostFan.body?.fanout ?? []).length === 2, JSON.stringify(hostFan.body));
}

// --- artifact pins ---

// The reference scan reads job specs, results, schedules and templates. It
// cannot see a visual baseline, whose whole purpose is to still exist months
// later to diff against — which is precisely the artifact GC would have eaten.
{
  const body = new TextEncoder().encode(`pin-me-${run}`);
  const sha = createHash("sha256").update(body).digest("hex");
  const up = await fetch(`${BASE}/artifacts`, {
    method: "POST", headers: { "content-type": "application/octet-stream", "x-artifact-name": `pin-${run}.bin` }, body,
  });
  check("artifact uploads for the pin test", up.status === 201, `status=${up.status}`);

  const pin = await json("POST", `/api/artifacts/${sha}/pin`, { pinned: true, reason: "smoke" });
  check("an artifact can be pinned", pin.status === 200 && pin.body?.pinned === true, JSON.stringify(pin.body));

  const del = await json("DELETE", `/api/artifacts/${sha}`);
  check("a pinned artifact refuses deletion", del.status === 409, `status=${del.status} ${JSON.stringify(del.body)}`);

  const gc = await json("GET", "/api/artifacts/gc-candidates?days=0");
  const offered = ((gc.body?.candidates ?? []) as { sha256: string }[]).some((c) => c.sha256 === sha);
  check("and is never offered as a GC candidate", !offered, `${gc.body?.count} candidates`);

  await json("POST", `/api/artifacts/${sha}/pin`, { pinned: false });
  const del2 = await json("DELETE", `/api/artifacts/${sha}`);
  check("unpinning releases it", del2.status === 200, `status=${del2.status} ${JSON.stringify(del2.body)}`);
}

// --- regression alerts ---

// The sweep catches a fleet that stopped working. This catches one still
// working and quietly getting worse, which is the failure a device lab exists
// to find and the only one nothing here looked for.
{
  const REG = `smoke-reg-${run}`;
  await json("POST", "/devices/register", {
    device_id: REG, descriptor: { model: "Regressor", os: "android-14", ram_mb: 8000 },
    pools: [], capabilities: ["benchmark"],
  });

  const post = async (i: number, tokS: number) => {
    const jobId = `smoke-reg-${run}-${i}`;
    await json("POST", "/jobs", {
      schema: 1, job_id: jobId, workload: "benchmark", executor: "device", backend: "synthetic",
      model: { name: "qwen-test", format: "gguf", quant: "Q4_K_M", sha256: "b".repeat(64) },
      targets: { device_id: REG },
    });
    await json("POST", "/results", {
      schema: 1, kind: "result", job_id: jobId, device_id: REG, iter: 0, final: true, ok: true,
      metrics: { decode_tok_s: tokS },
    });
  };
  // Five steady runs, then one that is a third slower on the same device with
  // the same model and quant — the only comparison that means anything.
  for (let i = 0; i < 5; i++) await post(i, 100);
  const before = await json("POST", "/api/alerts/tick");
  const quiet = ((before.body?.opened ?? []) as unknown[]).length;
  await post(5, 66);
  const after = await json("POST", "/api/alerts/tick");

  const alerts = await json("GET", "/api/alerts");
  const list = (alerts.body?.alerts ?? alerts.body ?? []) as { rule?: string; subject?: string }[];
  const found = Array.isArray(list) && list.some((a) => a.rule === "benchmark-regressed" && String(a.subject).startsWith(REG));
  check("a benchmark that falls against its own median raises an alert", found,
    `opened_before=${quiet} opened_after=${JSON.stringify(after.body?.opened)} alerts=${JSON.stringify(list).slice(0, 300)}`);
}

// --- cold-start: parsing what the device actually said ---

// This parser decides what number gets stored, so it is the piece that has to
// be checkable without plugging in a phone. Every sample below is a shape a
// real device emits; the one that matters most is the launch that did not
// happen, because a parser returning 0 there reports an instant launch.
{
  const crlf = (s: string) => s.replace(/\n/g, "\r\n");

  const cold = parseAmStart(crlf(
    "Starting: Intent { act=android.intent.action.MAIN cmp=com.x/.MainActivity }\n" +
    "Status: ok\nLaunchState: COLD\nActivity: com.x/.MainActivity\nTotalTime: 1043\nWaitTime: 1067\nComplete\n",
  ));
  check("am start: a cold launch parses through CRLF", cold.totalMs === 1043 && cold.launchState === "cold", JSON.stringify(cold));
  check("am start: a cold launch is reportable", amStartProblem(cold) === null, String(amStartProblem(cold)));

  const hot = parseAmStart(crlf("Status: ok\nLaunchState: HOT\nTotalTime: 96\nThisTime: 96\nWaitTime: 110\n"));
  check("am start: a hot launch keeps the framework's own verdict", hot.launchState === "hot" && hot.thisMs === 96, JSON.stringify(hot));

  // The case worth the whole module: nothing launched, and most builds print
  // no TotalTime at all.
  const brought = parseAmStart(crlf(
    "Warning: Activity not started, its current task has been brought to the front\nStatus: ok\nComplete\n",
  ));
  check("am start: a task merely brought to the front has no launch time", brought.totalMs === null, JSON.stringify(brought));
  check("am start: and is refused rather than reported as instant",
    (amStartProblem(brought) ?? "").includes("no TotalTime"), String(amStartProblem(brought)));

  const missing = parseAmStart(crlf("Error: Activity class {com.x/.Nope} does not exist.\n"));
  check("am start: an unresolvable intent is an error, not a measurement",
    (amStartProblem(missing) ?? "").includes("does not exist"), String(amStartProblem(missing)));

  // A timeout can still print a TotalTime; the number describes a launch that
  // did not finish, so the status has to win.
  const timedOut = parseAmStart(crlf("Status: timeout\nTotalTime: 9999\n"));
  check("am start: a timeout is refused even with a TotalTime present",
    (amStartProblem(timedOut) ?? "").includes("timeout"), String(amStartProblem(timedOut)));

  // Android 9 prints no LaunchState. Still measurable, just without ground truth.
  const old9 = parseAmStart("Status: ok\nActivity: com.x/.MainActivity\nTotalTime: 512\nWaitTime: 530\n");
  check("am start: a pre-Android-10 launch measures without a LaunchState",
    old9.totalMs === 512 && old9.launchState === null && amStartProblem(old9) === null, JSON.stringify(old9));

  check("am start: empty output is refused", amStartProblem(parseAmStart("")) !== null);
  // A number in prose is not a field.
  const decoy = parseAmStart(crlf("Status: ok\nNote: the TotalTime: 42 shown earlier was wrong\n"));
  check("am start: a TotalTime mid-sentence is not read as a field", decoy.totalMs === null, JSON.stringify(decoy));
}

// --- network shaping: the vocabulary is refused, not defaulted ---

// A typo'd profile that silently runs unshaped turns an offline test into a
// test that proves nothing and still passes, which is the exact failure the
// module exists to prevent.
{
  check("network: offline parses", parseNetworkProfile("offline").kind === "offline");
  const delayed = parseNetworkProfile("offline-after-30s");
  check("network: offline-after-Ns keeps the delay",
    delayed.kind === "offline" && delayed.delayS === 30, JSON.stringify(delayed));
  check("network: 3g parses", parseNetworkProfile("3g").kind === "3g");
  let threw = false;
  try { parseNetworkProfile("slowish"); } catch { threw = true; }
  check("network: an unknown profile throws rather than running unshaped", threw);
}

// --- job chains: depends_on ---

// A build → install → ui-test sequence used to need a script sitting on the
// queue watching for the build to close. The dependency lives on the waiting
// job instead — which is also what makes a broken build stop the chain rather
// than let it test yesterday's APK.
//
// The workload is scoped to this run and declared by one device, so the claims
// below can only ever be offered the jobs this section enqueued: a leftover
// queued job from an earlier section cannot wander into the assertions.
{
  const CHAIN_WL = `smoke-chain-wl-${run}`;
  const CHAIN_DEV = `smoke-chain-dev-${run}`;
  const BUILD = `smoke-chain-build-${run}`;
  const INSTALL = `smoke-chain-install-${run}`;
  const chainJob = (job_id: string, extra: Record<string, unknown> = {}) => ({
    schema: 1, job_id, workload: CHAIN_WL, executor: "device",
    targets: { device_id: CHAIN_DEV }, ...extra,
  });

  await json("POST", "/devices/register", {
    device_id: CHAIN_DEV, descriptor: { model: "Chainlink", os: "android-14", ram_mb: 8000 },
    pools: [], capabilities: [CHAIN_WL],
  });

  const head = await json("POST", "/jobs", chainJob(BUILD));
  check("chain: the head of a chain queues normally", head.body?.status === "queued", JSON.stringify(head.body));

  const waiter = await json("POST", "/jobs", chainJob(INSTALL, {
    depends_on: [BUILD],
    app: { name: "chain-app", build: "smoke", sha256: `\${jobs.${BUILD}.artifact}` },
    params: { budget_s: `\${jobs.${BUILD}.metrics.build_s}` },
  }));
  check("chain: a job whose dependency is unfinished is inserted waiting",
    waiter.status === 201 && waiter.body?.status === "waiting", JSON.stringify(waiter.body));

  // The whole reason 'waiting' is a status rather than a flag: the claim loop
  // asks for 'queued' and so cannot see it.
  const offered = await json("GET", `/devices/${CHAIN_DEV}/next-job`);
  check("chain: the queue offers the dependency, never the waiter",
    offered.body?.job_id === BUILD, JSON.stringify(offered.body?.job_id));
  const parked = await json("GET", `/api/jobs/${INSTALL}`);
  check("chain: the waiter is still waiting", parked.body?.status === "waiting", parked.body?.status);
  check("chain: and says what it waits for",
    JSON.stringify(parked.body?.depends_on) === JSON.stringify([BUILD]), JSON.stringify(parked.body?.depends_on));

  // Finish the build with an artifact and a metric, which is what the waiter's
  // spec is written against.
  const apk = Buffer.from(`chain-apk-${run}`.repeat(50));
  const apkSha = createHash("sha256").update(apk).digest("hex");
  await fetch(`${BASE}/artifacts`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-artifact-name": "chain.apk" },
    body: apk,
  });
  const closed = await json("POST", "/results", {
    schema: 1, kind: "result", job_id: BUILD, device_id: CHAIN_DEV, iter: 0, final: true, ok: true,
    metrics: { build_s: 91 }, test: { passed: 1, failed: 0, artifacts: [apkSha] },
  });
  check("chain: closing the dependency promotes the waiter",
    ((closed.body?.promoted ?? []) as string[]).includes(INSTALL), JSON.stringify(closed.body));

  const promoted = await json("GET", `/api/jobs/${INSTALL}`);
  check("chain: the promoted job is queued", promoted.body?.status === "queued", promoted.body?.status);
  check("chain: ${jobs.<id>.artifact} resolves into the stored spec",
    promoted.body?.spec?.app?.sha256 === apkSha, JSON.stringify(promoted.body?.spec?.app));
  // A metric that is the whole string keeps its type: a budget substituted as
  // the string "91" would compare against numbers wrong for ever after.
  check("chain: ${jobs.<id>.metrics.<key>} resolves and stays a number",
    promoted.body?.spec?.params?.budget_s === 91, JSON.stringify(promoted.body?.spec?.params));
  check("chain: a promoted job is claimable",
    (await json("GET", `/devices/${CHAIN_DEV}/next-job`)).body?.job_id === INSTALL);
  await json("POST", `/api/jobs/${INSTALL}/cancel`);

  // A dependency that fails takes its waiter with it. Leaving the waiter in
  // 'waiting' would be worse than failing it: nothing will ever close that
  // dependency again, so it would sit there until someone noticed.
  const FAIL_DEP = `smoke-chain-faildep-${run}`, FAIL_WAIT = `smoke-chain-failwait-${run}`;
  await json("POST", "/jobs", chainJob(FAIL_DEP));
  await json("POST", "/jobs", chainJob(FAIL_WAIT, { depends_on: [FAIL_DEP] }));
  const broke = await json("POST", "/results", {
    schema: 1, kind: "result", job_id: FAIL_DEP, device_id: CHAIN_DEV, iter: 0, final: true, ok: false,
    error: "compile error",
  });
  check("chain: a failed dependency fails its waiter",
    ((broke.body?.failed ?? []) as string[]).includes(FAIL_WAIT), JSON.stringify(broke.body));
  const failedWaiter = await json("GET", `/api/jobs/${FAIL_WAIT}`);
  check("chain: and the waiter's error names the dependency",
    failedWaiter.body?.status === "failed" && String(failedWaiter.body?.last_error).includes(FAIL_DEP),
    JSON.stringify(failedWaiter.body?.last_error));

  // Cancelling is not failing, but it is just as final: nothing behind a
  // cancelled job will ever be satisfied, and the cascade runs the whole way
  // down rather than stopping at the first link.
  const CA = `smoke-chain-ca-${run}`, CB = `smoke-chain-cb-${run}`, CC = `smoke-chain-cc-${run}`;
  await json("POST", "/jobs", chainJob(CA));
  await json("POST", "/jobs", chainJob(CB, { depends_on: [CA] }));
  await json("POST", "/jobs", chainJob(CC, { depends_on: [CB] }));
  const cancelled = await json("POST", `/api/jobs/${CA}/cancel`, { reason: "smoke" });
  check("chain: cancelling a job cascades to everything queued behind it",
    ((cancelled.body?.cascaded ?? []) as string[]).includes(CB) &&
      ((cancelled.body?.cascaded ?? []) as string[]).includes(CC),
    JSON.stringify(cancelled.body));
  const cb = await json("GET", `/api/jobs/${CB}`);
  const cc = await json("GET", `/api/jobs/${CC}`);
  check("chain: the direct waiter names the cancellation",
    cb.body?.status === "failed" && String(cb.body?.last_error).includes("cancelled"), JSON.stringify(cb.body?.last_error));
  check("chain: and the link beyond it goes too",
    cc.body?.status === "failed" && String(cc.body?.last_error).includes(CB), JSON.stringify(cc.body?.last_error));

  // Refusals, all at enqueue: a chain that is wrong should never become a row.
  const cyc = await json("POST", "/jobs", chainJob(`smoke-chain-self-${run}`, {
    depends_on: [`smoke-chain-self-${run}`],
  }));
  check("chain: a cycle is refused at enqueue",
    cyc.status === 400 && String(cyc.body?.error).includes("cycle"), JSON.stringify(cyc));
  const ghost = await json("POST", "/jobs", chainJob(`smoke-chain-ghost-${run}`, {
    depends_on: [`smoke-chain-nobody-${run}`],
  }));
  check("chain: a dependency that does not exist is refused at enqueue",
    ghost.status === 400 && String(ghost.body?.error).includes("does not exist"), JSON.stringify(ghost));
  const stray = await json("POST", "/jobs", chainJob(`smoke-chain-stray-${run}`, {
    depends_on: [BUILD],
    app: { name: "chain-app", build: "smoke", sha256: `\${jobs.${FAIL_DEP}.artifact}` },
  }));
  check("chain: a reference to a job outside depends_on is refused",
    stray.status === 400 && String(stray.body?.error).includes(FAIL_DEP), JSON.stringify(stray));

  // Dependencies already satisfied get no promotion event, so the substitution
  // promotion would have done has to happen at enqueue instead.
  const LATE = `smoke-chain-late-${run}`;
  const late = await json("POST", "/jobs", chainJob(LATE, {
    depends_on: [BUILD],
    app: { name: "chain-app", build: "smoke", sha256: `\${jobs.${BUILD}.artifact}` },
  }));
  check("chain: a dependency already done queues straight away", late.body?.status === "queued", JSON.stringify(late.body));
  const lateRow = await json("GET", `/api/jobs/${LATE}`);
  check("chain: and its references were filled in at enqueue",
    lateRow.body?.spec?.app?.sha256 === apkSha, JSON.stringify(lateRow.body?.spec?.app));
  await json("POST", `/api/jobs/${LATE}/cancel`);
}

// --- honest green: a skip is its own status --------------------------------

// A runner that could not run a job says `ok: true, error: "skipped: ..."`.
// That used to close the job as `done`, and the job list, the status counts
// and the digest counted it as a pass: two nightlies "passed" in two seconds a
// night for two weeks while testing nothing.
{
  const WL = `smoke-skip-wl-${run}`;
  const DEV = `smoke-skip-dev-${run}`;
  const EXEC = `smoke-skip-exec-${run}`;
  const devJob = (job_id: string, extra: Record<string, unknown> = {}) => ({
    schema: 1, job_id, workload: WL, executor: "device", targets: { device_id: DEV }, ...extra,
  });
  const hostJob = (job_id: string) => ({
    schema: 1, job_id, workload: "install", executor: "host",
    app: { name: "x", build: "1", sha256: "0".repeat(64) },
    targets: { executor: EXEC }, lease: { ttl_s: 60, max_attempts: 1 },
  });
  await json("POST", "/devices/register", {
    device_id: DEV, descriptor: { model: "Skipper", os: "android-14" }, pools: [], capabilities: [WL],
  });

  // The plain case: the runner's final row says why nothing ran.
  const SKIP = `smoke-skip-plain-${run}`;
  await json("POST", "/jobs", devJob(SKIP));
  const closed = await json("POST", "/results", {
    schema: 1, kind: "result", job_id: SKIP, device_id: DEV, iter: 0, final: true, ok: true,
    error: "skipped: no Roku developer password on this host",
  });
  check("skip: a skipped result closes the job as skipped, not done", closed.body?.status === "skipped", JSON.stringify(closed.body));
  const row = await json("GET", `/api/jobs/${SKIP}`);
  check("skip: the job row says skipped", row.body?.status === "skipped", row.body?.status);
  check("skip: and its last_error carries the reason",
    row.body?.last_error === "skipped: no Roku developer password on this host", JSON.stringify(row.body?.last_error));
  const listed = await json("GET", `/api/jobs?status=skipped&q=${encodeURIComponent(SKIP)}`);
  check("skip: /api/jobs filters on it",
    (listed.body?.jobs ?? []).some((j: { job_id: string }) => j.job_id === SKIP), JSON.stringify(listed.body?.jobs?.length));
  check("skip: and the status facet counts it", (listed.body?.status_counts?.skipped ?? 0) >= 1, JSON.stringify(listed.body?.status_counts));
  const v1 = await json("GET", `/api/v1/jobs?status=skipped&q=${encodeURIComponent(SKIP)}`);
  check("skip: /api/v1/jobs filters on it",
    (v1.body?.items ?? []).some((j: { job_id: string; status: string }) => j.job_id === SKIP && j.status === "skipped"),
    JSON.stringify(v1.body).slice(0, 300));
  const sum = await json("GET", `/api/v1/jobs/${SKIP}/summary`);
  check("skip: the summary agrees (status skipped, verdict skipped, finished)",
    sum.body?.status === "skipped" && sum.body?.verdict === "skipped" && sum.body?.finished === true, JSON.stringify(sum.body).slice(0, 300));
  const ov = await json("GET", "/api/overview");
  check("skip: the overview counts skips on their own", (ov.body?.queue?.skipped_24h ?? 0) >= 1, JSON.stringify(ov.body?.queue));

  // A host job whose every device skipped, under a plain ok:true host row --
  // the shape a ui-test takes when no phone has the app installed.
  const ALL = `smoke-skip-allhost-${run}`;
  await json("POST", "/jobs", hostJob(ALL));
  await json("POST", "/results", { schema: 1, kind: "result", job_id: ALL, device_id: DEV, iter: 0, ok: true, error: "skipped: com.example not installed" });
  const allClosed = await json("POST", "/results", { schema: 1, kind: "result", job_id: ALL, device_id: `host:${EXEC}`, iter: 0, final: true, ok: true });
  check("skip: every device skipping under an ok host row is a skip", allClosed.body?.status === "skipped", JSON.stringify(allClosed.body));

  // One device ran: the job ran.
  const MIXED = `smoke-skip-mixed-${run}`;
  await json("POST", "/jobs", hostJob(MIXED));
  await json("POST", "/results", { schema: 1, kind: "result", job_id: MIXED, device_id: DEV, iter: 0, ok: true, error: "skipped: device locked by another job" });
  await json("POST", "/results", { schema: 1, kind: "result", job_id: MIXED, device_id: `${DEV}-b`, iter: 0, ok: true, test: { passed: 1, failed: 0 } });
  const mixedClosed = await json("POST", "/results", { schema: 1, kind: "result", job_id: MIXED, device_id: `host:${EXEC}`, iter: 0, final: true, ok: true });
  check("skip: one device that ran makes the job done", mixedClosed.body?.status === "done", JSON.stringify(mixedClosed.body));

  // A failure says why on the job row, from the failing device when the host
  // row has nothing of its own.
  const FAIL = `smoke-skip-fail-${run}`;
  await json("POST", "/jobs", hostJob(FAIL));
  await json("POST", "/results", { schema: 1, kind: "result", job_id: FAIL, device_id: DEV, iter: 0, ok: false, error: 'smoke: Assertion is false: "Fleet Runner" is visible' });
  await json("POST", "/results", { schema: 1, kind: "result", job_id: FAIL, device_id: `host:${EXEC}`, iter: 0, final: true, ok: false });
  const failRow = await json("GET", `/api/jobs/${FAIL}`);
  check("fail: a failed job's last_error names the failing device and step",
    failRow.body?.status === "failed" && failRow.body?.last_error === `${DEV}: smoke: Assertion is false: "Fleet Runner" is visible`,
    JSON.stringify(failRow.body?.last_error));

  // Dependencies: a skipped dependency produced nothing, so its waiters skip
  // -- the whole way down -- rather than run against nothing or fail.
  const DA = `smoke-skip-da-${run}`, DB = `smoke-skip-db-${run}`, DC = `smoke-skip-dc-${run}`;
  await json("POST", "/jobs", devJob(DA));
  await json("POST", "/jobs", devJob(DB, { depends_on: [DA] }));
  await json("POST", "/jobs", devJob(DC, { depends_on: [DB] }));
  const depClosed = await json("POST", "/results", {
    schema: 1, kind: "result", job_id: DA, device_id: DEV, iter: 0, final: true, ok: true, error: "skipped: no build for this device",
  });
  check("chain: a skipped dependency skips its waiter and the link beyond",
    ((depClosed.body?.skipped ?? []) as string[]).includes(DB) && ((depClosed.body?.skipped ?? []) as string[]).includes(DC),
    JSON.stringify(depClosed.body));
  const dbRow = await json("GET", `/api/jobs/${DB}`);
  check("chain: the waiter says which dependency skipped",
    dbRow.body?.status === "skipped" && dbRow.body?.last_error === `dependency ${DA} skipped`, JSON.stringify(dbRow.body?.last_error));
  const dbSum = await json("GET", `/api/v1/jobs/${DB}/summary`);
  check("chain: and its summary is a skip, not a pass or a failure", dbSum.body?.verdict === "skipped", JSON.stringify(dbSum.body?.verdict));
  const lateDep = await json("POST", "/jobs", devJob(`smoke-skip-late-${run}`, { depends_on: [DA] }));
  check("chain: a job enqueued behind an already-skipped job is skipped on arrival",
    lateDep.status === 201 && lateDep.body?.status === "skipped", JSON.stringify(lateDep.body));
  check("chain: and a dry run says so first",
    ((await json("POST", "/api/v1/jobs/validate", devJob(`smoke-skip-dry-${run}`, { depends_on: [DA] }))).body?.warnings ?? [])
      .some((w: string) => w.includes("already skipped")));

  // suite.skip_marker: the flow ran and stopped itself on purpose. The rows are
  // the ones the executor posts for it (src/junit.ts reportVerdict): the device
  // row ok:true with skip_marker, its error left as Maestro wrote it, and a
  // plain ok:true host row.
  const MARK = 'IGSKIP:[^"]*';
  const uiJob = (job_id: string, suite: Record<string, unknown> = {}) => ({
    schema: 1, job_id, workload: "ui-test", executor: "host",
    app: { name: "skipper", build: `marker-${run}`, sha256: "0".repeat(64) },
    suite: { kind: "maestro", flows: "social-phone/ig-follow.yaml", skip_marker: MARK, ...suite },
    targets: { executor: EXEC }, lease: { ttl_s: 60, max_attempts: 1 },
  });
  const v1ok = await json("POST", "/api/v1/jobs/validate", uiJob(`smoke-mark-valid-${run}`));
  check("marker: a maestro ui-test with a skip_marker validates", v1ok.body?.valid === true, JSON.stringify(v1ok.body).slice(0, 300));
  const v1all = await json("POST", "/api/v1/jobs/validate", uiJob(`smoke-mark-all-${run}`, { skip_marker: ".*" }));
  check("marker: one that matches the empty string is refused",
    v1all.body?.valid === false && /empty string/.test(v1all.body?.error?.message ?? ""), JSON.stringify(v1all.body).slice(0, 300));
  const v1bad = await json("POST", "/api/v1/jobs/validate", uiJob(`smoke-mark-bad-${run}`, { skip_marker: "IGSKIP:(" }));
  check("marker: one that does not compile is refused", v1bad.body?.valid === false, JSON.stringify(v1bad.body).slice(0, 300));
  const v1kind = await json("POST", "/api/v1/jobs/validate", uiJob(`smoke-mark-kind-${run}`, { kind: "xcuitest" }));
  check("marker: on anything but a maestro ui-test it is refused",
    v1kind.body?.valid === false && /maestro/.test(v1kind.body?.error?.message ?? ""), JSON.stringify(v1kind.body).slice(0, 300));
  const legacyBad = await json("POST", "/jobs", uiJob(`smoke-mark-legacy-${run}`, { skip_marker: "" }));
  check("marker: and the older enqueue route refuses it too", legacyBad.status === 400, JSON.stringify(legacyBad.body));

  const MSKIP = `smoke-mark-skip-${run}`;
  const igError = 'growth-instagram-x-04-follow: Assertion is false: "IGSKIP:already-following" is visible';
  await json("POST", "/jobs", uiJob(MSKIP));
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: MSKIP, device_id: DEV, iter: 0, ok: true,
    skip_marker: "IGSKIP:already-following", error: igError, test: { passed: 0, failed: 0, skipped: 1, artifacts: [] },
  });
  const mClosed = await json("POST", "/results", { schema: 1, kind: "result", job_id: MSKIP, device_id: `host:${EXEC}`, iter: 0, final: true, ok: true });
  check("marker: a device that stopped on its marker closes the job as skipped", mClosed.body?.status === "skipped", JSON.stringify(mClosed.body));
  const mRow = await json("GET", `/api/jobs/${MSKIP}`);
  check("marker: the job's last_error is the marker", mRow.body?.last_error === "skipped: IGSKIP:already-following", JSON.stringify(mRow.body?.last_error));
  const mSum = await json("GET", `/api/v1/jobs/${MSKIP}/summary`);
  const mDev = (mSum.body?.devices ?? [])[0] ?? {};
  check("marker: the summary's verdict is skipped -- not passed, not failed",
    mSum.body?.verdict === "skipped" && mSum.body?.counts?.skipped === 1 && mSum.body?.counts?.passed === 0 && mSum.body?.counts?.failed === 0,
    JSON.stringify(mSum.body).slice(0, 400));
  // What a consumer that already reads markers out of `error` relies on: the
  // row is not a nothing-ran skip, its error is Maestro's, and it says which.
  check("marker: the device row says which marker, keeps Maestro's error, and is not a nothing-ran skip",
    mDev.skip_marker === "IGSKIP:already-following" && mDev.skipped === false && mDev.ok === true && mDev.error === igError,
    JSON.stringify(mDev));
  const mFails = await json("GET", `/api/v1/results?job=${MSKIP}&ok=false`);
  check("marker: failures-only leaves it out", mFails.body?.total === 0, JSON.stringify(mFails.body).slice(0, 300));
  const mAll = await json("GET", `/api/v1/results?job=${MSKIP}`);
  check("marker: the results list carries skip_marker",
    (mAll.body?.items ?? []).some((r: { device_id: string; skip_marker: string | null; ok: boolean }) => r.device_id === DEV && r.skip_marker === "IGSKIP:already-following" && r.ok === true),
    JSON.stringify(mAll.body?.items).slice(0, 300));

  // The same build and device, once failing for real and once skipping: one
  // real verdict and one non-verdict is not flaky.
  const MFAIL = `smoke-mark-fail-${run}`;
  await json("POST", "/jobs", uiJob(MFAIL));
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: MFAIL, device_id: DEV, iter: 0, ok: false,
    error: "growth-instagram-x-05-follow: Element not found", test: { passed: 0, failed: 1, artifacts: [] },
  });
  const fClosed = await json("POST", "/results", { schema: 1, kind: "result", job_id: MFAIL, device_id: `host:${EXEC}`, iter: 0, final: true, ok: false });
  check("marker: a real failure under the same spec still fails", fClosed.body?.status === "failed", JSON.stringify(fClosed.body));
  const mUi = await json("GET", "/api/results/ui");
  const mCell = (mUi.body?.matrix ?? []).find((m: { build: string }) => m.build === `skipper marker-${run}`)
    ?.cells?.find((c: { device: string }) => c.device === DEV);
  check("marker: a skip beside a failure is not flaky", !!mCell && mCell.runs === 2 && mCell.flaky === false, JSON.stringify(mCell));
  check("marker: the ui view names the skip",
    (mUi.body?.runs ?? []).some((r: { job_id: string; skip_marker: string | null }) => r.job_id === MSKIP && r.skip_marker === "IGSKIP:already-following"));

  // Without the field nothing changes: the same marker failure is a failure.
  const MOLD = `smoke-mark-old-${run}`;
  const oldSpec = uiJob(MOLD);
  delete (oldSpec.suite as Record<string, unknown>).skip_marker;
  await json("POST", "/jobs", oldSpec);
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: MOLD, device_id: DEV, iter: 0, ok: false, error: igError, test: { passed: 0, failed: 1, artifacts: [] },
  });
  const oClosed = await json("POST", "/results", { schema: 1, kind: "result", job_id: MOLD, device_id: `host:${EXEC}`, iter: 0, final: true, ok: false });
  const oSum = await json("GET", `/api/v1/jobs/${MOLD}/summary`);
  check("marker: a job without skip_marker fails on a marker exactly as before",
    oClosed.body?.status === "failed" && oSum.body?.verdict === "failed" && (oSum.body?.devices ?? [])[0]?.skip_marker === null,
    JSON.stringify(oSum.body).slice(0, 300));

  // The artifact a person reaches for at /api/artifacts/<sha> -- where DELETE
  // and /pin already live -- used to answer "no such endpoint".
  const blob = Buffer.from(`junit-${run}`.repeat(20));
  const blobSha = createHash("sha256").update(blob).digest("hex");
  await fetch(`${BASE}/artifacts`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-artifact-name": "junit.xml" }, body: blob });
  const redir = await fetch(`${BASE}/api/artifacts/${blobSha}`, { redirect: "manual" });
  check("artifact: GET /api/artifacts/<sha> points at the bytes",
    redir.status === 308 && redir.headers.get("location") === `/api/v1/artifacts/${blobSha}/content`, `${redir.status} ${redir.headers.get("location")}`);
  const followed = await fetch(`${BASE}/api/artifacts/${blobSha}`);
  check("artifact: and following it gets them", followed.ok && Buffer.from(await followed.arrayBuffer()).equals(blob), String(followed.status));
  const unknown = await json("GET", `/api/artifacts/${"e".repeat(64)}`);
  check("artifact: an unknown one is a plain 404 that says so", unknown.status === 404 && /no artifact/.test(String(unknown.body?.error)), JSON.stringify(unknown));

  // Registry hygiene: a Roku first seen by address, then by serial, is one row.
  const ip = `10.${run % 200}.${Math.floor(run / 200) % 200}.7`;
  const ipId = `roku-ip-${ip.replace(/\./g, "-")}`;
  await json("POST", "/devices/register", { device_id: ipId, descriptor: { model: "roku", os: "roku", ip, kind: "device" }, pools: [] });
  check("roku: the IP-named row exists first", (await json("GET", `/api/devices/${ipId}`)).status === 200);
  await json("POST", "/devices/register", {
    device_id: `roku-SMOKE${run}`, pools: [],
    descriptor: { platform: "roku", model: "Roku Express 4K+", os: "roku-15.3.4", serial: `SMOKE${run}`, ip, kind: "device" },
  });
  check("roku: the serial-named registration retires the IP-named duplicate", (await json("GET", `/api/devices/${ipId}`)).status === 404);
  const roku = await json("GET", `/api/devices/roku-SMOKE${run}`);
  check("roku: and the Roku reads as platform roku", roku.body?.platform === "roku", JSON.stringify(roku.body?.platform));
  const swept = await json("POST", "/jobs/sweep");
  check("sweep: reports the simulators it forgot", Array.isArray(swept.body?.forgotten), JSON.stringify(swept.body));
}

// --- preemption: a long job stands aside for higher-priority work ---

// The collector never kills anything. It answers a beacon with preempt:true and
// the runner decides when to stop; the job goes back on the queue with its
// progress and without the attempt, because being interrupted by the operator's
// own priorities is not evidence that a job is flaky.
{
  const PRE_WL = `smoke-preempt-wl-${run}`;
  const PRE_DEV = `smoke-preempt-dev-${run}`;
  const LONG = `smoke-preempt-long-${run}`;
  const PEER = `smoke-preempt-peer-${run}`;
  const URGENT = `smoke-preempt-urgent-${run}`;
  const beacon = () => json("POST", "/results", {
    schema: 1, kind: "beacon", device_id: PRE_DEV, job_id: LONG,
    beacon: { battery_pct: 90, charging: true, thermal: "nominal" },
  });

  await json("POST", "/devices/register", {
    device_id: PRE_DEV, descriptor: { model: "Marathon", os: "android-14", ram_mb: 8000 },
    pools: [], capabilities: [PRE_WL],
  });
  await json("POST", "/jobs", {
    schema: 1, job_id: LONG, workload: PRE_WL, executor: "device",
    preemptible: true, params: { hours: 6 }, targets: { device_id: PRE_DEV },
  });
  const claim = await json("GET", `/devices/${PRE_DEV}/next-job`);
  check("preempt: the long job is claimed", claim.body?.job_id === LONG, JSON.stringify(claim.body?.job_id));
  check("preempt: preemptible survives the round trip into the claimed spec", claim.body?.preemptible === true);

  const quiet = await beacon();
  check("preempt: with nothing queued above it the beacon says carry on",
    quiet.body?.lease_renewed === true && quiet.body?.preempt === false, JSON.stringify(quiet.body));

  // Equal priority is not a reason to throw away work in progress; two jobs
  // trading a device back and forth is worse than either finishing late.
  await json("POST", "/jobs", {
    schema: 1, job_id: PEER, workload: PRE_WL, executor: "device", targets: { device_id: PRE_DEV },
  });
  const peered = await beacon();
  check("preempt: an equal-priority job does not interrupt anything",
    peered.body?.preempt === false, JSON.stringify(peered.body));

  await json("POST", "/jobs", {
    schema: 1, job_id: URGENT, workload: PRE_WL, executor: "device", priority: 9,
    targets: { device_id: PRE_DEV },
  });
  const asked = await beacon();
  check("preempt: a strictly higher-priority job asks the runner to stand aside",
    asked.body?.preempt === true, JSON.stringify(asked.body));

  // A job that never said it could be interrupted is never asked to be.
  const STUBBORN = `smoke-preempt-stubborn-${run}`;
  const STUB_DEV = `smoke-preempt-stubborn-dev-${run}`;
  const STUB_WL = `smoke-preempt-stubborn-wl-${run}`;
  await json("POST", "/devices/register", {
    device_id: STUB_DEV, descriptor: { model: "Stubborn", os: "android-14" }, pools: [], capabilities: [STUB_WL],
  });
  await json("POST", "/jobs", {
    schema: 1, job_id: STUBBORN, workload: STUB_WL, executor: "device", targets: { device_id: STUB_DEV },
  });
  await json("GET", `/devices/${STUB_DEV}/next-job`);
  await json("POST", "/jobs", {
    schema: 1, job_id: `${STUBBORN}-jumper`, workload: STUB_WL, executor: "device", priority: 9,
    targets: { device_id: STUB_DEV },
  });
  const stubborn = await json("POST", "/results", {
    schema: 1, kind: "beacon", device_id: STUB_DEV, job_id: STUBBORN,
    beacon: { battery_pct: 90, charging: true, thermal: "nominal" },
  });
  check("preempt: a job that is not preemptible is never asked to stand aside",
    stubborn.body?.lease_renewed === true && stubborn.body?.preempt === false, JSON.stringify(stubborn.body));

  // The runner checkpoints and posts a final row saying so.
  const ckpt = Buffer.from(`preempt-checkpoint-${run}`.repeat(50));
  const ckptSha = createHash("sha256").update(ckpt).digest("hex");
  await fetch(`${BASE}/artifacts`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-artifact-name": "checkpoint.bin" },
    body: ckpt,
  });
  const before = await json("GET", `/api/jobs/${LONG}`);
  const stood = await json("POST", "/results", {
    schema: 1, kind: "result", job_id: LONG, device_id: PRE_DEV, iter: 0, final: true, ok: true,
    preempted: true, artifacts: [ckptSha], metrics: { hours_done: 2 },
  });
  check("preempt: a preempted final requeues instead of closing the job",
    stood.body?.preempted === true && stood.body?.resume_from === ckptSha, JSON.stringify(stood.body));

  const after = await json("GET", `/api/jobs/${LONG}`);
  check("preempt: the job is queued again, not failed", after.body?.status === "queued", after.body?.status);
  check("preempt: the attempt is handed back",
    after.body?.attempts === (before.body?.attempts ?? 0) - 1,
    `before=${before.body?.attempts} after=${after.body?.attempts}`);
  check("preempt: the checkpoint is recorded for the resumed run",
    after.body?.spec?.params?.resume_from === ckptSha, JSON.stringify(after.body?.spec?.params));
  check("preempt: standing aside is not a failure in the failed list",
    !((await json("GET", "/api/jobs?status=failed&per_page=200")).body?.jobs ?? []).some((j: any) => j.job_id === LONG));

  // And the device is free for the job that displaced it.
  const next = await json("GET", `/devices/${PRE_DEV}/next-job`);
  check("preempt: the higher-priority job goes first now", next.body?.job_id === URGENT, JSON.stringify(next.body?.job_id));
  for (const id of [URGENT, LONG, PEER, STUBBORN, `${STUBBORN}-jumper`]) await json("POST", `/api/jobs/${id}/cancel`);
}

// --- energy accounting and the evals pivot ---

// Both are pure over their inputs, so they are exercised here for the same
// reason the match language and the am-start parser are: the interesting
// mistakes (integrating across a gap, dividing a shared plug's draw, dropping
// a row instead of reporting it excluded) are arithmetic, not HTTP.
runPowerChecks(check);
runEvalChecks(check);

// --- device workloads: parsing what the phone actually said ---
//
// Same reason as the am-start parser above: these decide whether a number is
// stored at all, and the shapes that matter (a tool that printed a warning
// instead of data, an empty crash buffer versus an unreachable device) only
// ever appear on real hardware.
runDeviceParserChecks(check);

// --- ephemeral agents ---
//
// A browser tab that was closed and a CI runner whose job finished are not
// offline devices somebody should go looking for. They said how long to
// remember them; past that they leave the shelf, and their result rows stay.
{
  const EPH = `smoke-ephemeral-${run}`;
  const PERM = `smoke-permanent-${run}`;
  const bad = await json("POST", "/devices/register", {
    device_id: EPH, descriptor: { model: "Tab", os: "web" }, pools: [], ttl_s: 0,
  });
  check("a ttl of zero is refused", bad.status === 400, JSON.stringify(bad.body));
  const tooLong = await json("POST", "/devices/register", {
    device_id: EPH, descriptor: { model: "Tab", os: "web" }, pools: [], ttl_s: 999_999,
  });
  check("a ttl beyond a day is refused", tooLong.status === 400, JSON.stringify(tooLong.body));

  // One second, so the window has certainly closed by the time it is checked.
  await json("POST", "/devices/register", {
    device_id: EPH,
    descriptor: { model: "Chrome", os: "web", platform: "web", kind: "browser" },
    pools: ["web"], capabilities: ["benchmark"], ttl_s: 1,
  });
  // A permanent device registered at the same moment, as the control: whatever
  // hides the ephemeral one must not touch this.
  await json("POST", "/devices/register", {
    device_id: PERM, descriptor: { model: "Pixel", os: "android-14" }, pools: ["web"],
  });

  const fresh = await json("GET", "/api/devices");
  const freshIds = (fresh.body?.devices ?? []).map((d: any) => d.device_id);
  check("an ephemeral agent is listed while its window is open",
    freshIds.includes(EPH), JSON.stringify(freshIds.slice(0, 8)));

  await new Promise((r) => setTimeout(r, 2200));

  const after = await json("GET", "/api/devices");
  const afterIds = (after.body?.devices ?? []).map((d: any) => d.device_id);
  check("an expired ephemeral agent leaves the shelf", !afterIds.includes(EPH), JSON.stringify(afterIds.slice(0, 8)));
  check("a permanent device is untouched by expiry", afterIds.includes(PERM), JSON.stringify(afterIds.slice(0, 8)));

  const shown = await json("GET", "/api/devices?expired=true");
  const shownIds = (shown.body?.devices ?? []).map((d: any) => d.device_id);
  check("an expired agent is still there when asked for", shownIds.includes(EPH), JSON.stringify(shownIds.slice(0, 8)));

  // The row is kept, so the device it describes stays resolvable -- which is
  // what keeps the results it posted attributable rather than orphaned.
  const detail = await json("GET", `/api/devices/${EPH}`);
  check("an expired agent's row survives", detail.status === 200 && detail.body?.expired === true,
    JSON.stringify({ status: detail.status, expired: detail.body?.expired }));

  // The overview must agree with the shelf. Hiding an expired agent from the
  // device list while still counting it on the front page just moves the ghost
  // problem to the screen most people read first: fifty CI runs would add fifty
  // offline devices nobody can click on.
  const ov = await json("GET", "/api/overview");
  const totalCounted = ov.body?.devices?.total ?? -1;
  const listed = ((await json("GET", "/api/devices")).body?.devices ?? []).length;
  check("the overview counts the same devices the shelf lists",
    totalCounted === listed, `overview ${totalCounted} vs devices ${listed}`);

  // And it can no longer vouch for a workload. This is the one that matters:
  // POST /jobs accepts a workload because some agent declares it, and a ghost
  // declaring `benchmark` would keep the door open forever.
  const GHOST = `ghost-workload-${run}`;
  await json("POST", "/devices/register", {
    device_id: `smoke-ghost-${run}`, descriptor: { model: "Gone", os: "web" },
    pools: [], capabilities: [GHOST], ttl_s: 1,
  });
  await new Promise((r) => setTimeout(r, 2200));
  const refused = await json("POST", "/jobs", {
    schema: 1, job_id: `smoke-ghost-job-${run}`, workload: GHOST, executor: "device",
  });
  check("an expired agent cannot vouch for a workload", refused.status === 422, JSON.stringify(refused.body));
}

// --- discovery: what is attached, and what it is ---
//
// Every platform this fleet gained after the phones came in through these
// functions, and each one is a place where a wrong answer is silent: a booted
// Apple TV simulator labelled "ios" does not fail, it just lands in a table
// beside iPhones. The recorded simctl and devicectl responses below are the
// only way the tvOS, watchOS and visionOS paths are ever exercised, since no
// machine here is guaranteed to have one booted.
//
// runDriverChecks returns a promise: its last assertion drives a driver that
// throws, to prove one broken driver cannot empty the shelf.
await runDriverChecks(check);
runDescriptorChecks(check);
await runDevicectlFolderChecks(check);

// --- reading a build's size ---
//
// An APK is a zip and an iOS artifact is a zip of a .app, so size-report is a
// zip reader. The three numbers it produces -- archive, download, installed --
// differ by a lot and quoting one when somebody meant another is the usual way
// a size report misleads, so the arithmetic is pinned against archives built
// here, and against the real APK when the Android runner has been built.
runZipChecks(check);

// --- who is on the other end, when the other end is elsewhere ---
//
// Every case in here is a way the gate could fail OPEN. A boundary that
// wrongly refuses is noticed within the minute by whoever's laptop stopped
// working; one that wrongly admits is noticed never.
runTailnetChecks(check);

// --- environment knobs that used to be a bare Number() ---
runConfigChecks(check);

// The database layer itself: transactions, the open/close lifecycle, the

// 40. an unpinned host job goes to the executor that holds a matching device
{
  // Two executors, each with one device attached. The bug: an unpinned host job
  // went to whichever executor polled first, so a job for a phone cabled to one
  // Mac was claimed by the other, found nothing, and was skipped.
  const A = `route-a-${run}`, B = `route-b-${run}`;
  await json("POST", "/devices/register", {
    device_id: `route-s9-${run}`, pools: [],
    descriptor: { model: "SM-G960U1", os: "android-10", kind: "device", attached_to: A },
  });
  await json("POST", "/devices/register", {
    device_id: `route-iphone-${run}`, pools: [],
    descriptor: { model: "iPhone 12 Pro", os: "ios-18.7.8", kind: "device", attached_to: B },
  });
  const ANDROID = `route-android-${run}`, IOS = `route-ios-${run}`, NOBODY = `route-nobody-${run}`;
  const mk = (job_id: string, match: string) => json("POST", "/jobs", {
    schema: 1, job_id, workload: "install", executor: "host",
    app: { name: "x", build: "1", sha256: "0".repeat(64) },
    targets: { match }, lease: { ttl_s: 60, max_attempts: 1 },
  });
  await mk(ANDROID, `device_id == 'route-s9-${run}'`);
  await mk(IOS, `device_id == 'route-iphone-${run}'`);

  // B polls first. It must skip past the Android job it cannot run and take the
  // iOS one -- the same "skip past" the pinned-executor test relies on, which
  // proves the routing without waiting out a 25-second empty poll.
  const b = await json("GET", `/executor/next-job?name=${B}`);
  check("an executor without the matching device skips past the job", b.body?.job_id === IOS,
    JSON.stringify(b.body?.job_id));
  const a = await json("GET", `/executor/next-job?name=${A}`);
  check("and the executor holding the phone claims it", a.body?.job_id === ANDROID, JSON.stringify(a.body?.job_id));

  // A match nobody holds is claimable by anyone, so it ends in a prompt
  // "no targets" skip rather than sitting in the queue for a device that is
  // not coming.
  await mk(NOBODY, "os ~ 'webos'");
  const any = await json("GET", `/executor/next-job?name=${B}`);
  check("a job no executor can serve is still claimable", any.body?.job_id === NOBODY, JSON.stringify(any.body?.job_id));

  // --- a skip posts no GitHub status ----------------------------------------
  const STATUS = `route-status-${run}`;
  await json("POST", "/jobs", {
    schema: 1, job_id: STATUS, workload: "install", executor: "host",
    app: { name: "x", build: "1", sha256: "0".repeat(64) },
    targets: { executor: A }, lease: { ttl_s: 60, max_attempts: 1 },
    report_to: { github_status: "addisdev/example@deadbeef" },
  });
  await json("GET", `/executor/next-job?name=${A}`);
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: STATUS, device_id: `host:${A}`, iter: 0, final: true, ok: true,
    error: "skipped: no android targets matched this job",
  });
  await sleep(300);
  const reports = ((await json("GET", "/status-reports")).body ?? []) as { job_id: string; detail: string; posted: number }[];
  const mine = reports.find((r) => r.job_id === STATUS);
  check("a skipped job records its status as not posted", !!mine && mine.posted === 0 && /nothing ran/.test(mine.detail),
    JSON.stringify(mine));

  for (const j of [ANDROID, IOS, NOBODY, STATUS]) await json("POST", `/api/jobs/${j}/cancel`, {});
}

// 41. a reserved device is offered only to the job that holds it, by name
{
  // The growth pilot's phone: signed in to a real account and cabled to an
  // executor that also takes `os ~ 'android'` work. Fan-out, pools, unpinned
  // matches and executor routing must all pass it by; only a job carrying the
  // label AND pinning its id may have it.
  const PHONE = `res-phone-${run}`, SPARE = `res-spare-${run}`, AGENT = `res-agent-${run}`;
  const EXEC_P = `res-exec-p-${run}`, EXEC_S = `res-exec-s-${run}`, NEVER = `res-never-${run}`;
  const POOL = `res-pool-${run}`, AGENT_POOL = `res-agent-pool-${run}`, MODEL = `SM-RES-${run}`;
  const LABEL = `growth-${run}`;

  const pre = await json("POST", `/api/v1/devices/${PHONE}/reserve`, { label: LABEL, note: "smoke" });
  check("a device can be reserved before it has ever registered",
    pre.status === 200 && pre.body?.reserved_for === LABEL && pre.body?.registered === false && pre.body?.note === "smoke",
    JSON.stringify(pre.body));
  const again = await json("POST", `/api/v1/devices/${PHONE}/reserve`, { label: LABEL });
  check("reserving again with the same label is fine", again.status === 200, JSON.stringify(again.body));
  const clash = await json("POST", `/api/v1/devices/${PHONE}/reserve`, { label: `other-${run}` });
  check("a different label is a conflict until unreserved", clash.status === 409 && clash.body?.error?.code === "conflict",
    JSON.stringify(clash.body));
  const badLabel = await json("POST", `/api/v1/devices/${PHONE}/reserve`, { label: "two words" });
  check("a label with a space is refused", badLabel.status === 400, JSON.stringify(badLabel.body));

  for (const [id, exec] of [[PHONE, EXEC_P], [SPARE, EXEC_S]])
    await json("POST", "/devices/register", {
      device_id: id, pools: [POOL],
      descriptor: { model: MODEL, os: "android-9", kind: "device", serial: id, attached_to: exec },
    });
  const listed = (await json("GET", `/api/v1/devices?q=res-&per_page=500`)).body?.items as { device_id: string; reserved_for: string | null }[] | undefined;
  check("the shelf says which device is reserved, and for what",
    listed?.find((d) => d.device_id === PHONE)?.reserved_for === LABEL &&
      listed?.find((d) => d.device_id === SPARE)?.reserved_for === null,
    JSON.stringify(listed));

  const host = (job_id: string, extra: Record<string, unknown>) => ({
    schema: 1, job_id, workload: "install", executor: "host",
    app: { name: "x", build: "1", sha256: "0".repeat(64) }, lease: { ttl_s: 60, max_attempts: 1 }, ...extra,
  });

  // Fan-out over the pool, with and without the label: the phone is skipped
  // both times, because neither names it.
  const fan = await json("POST", "/jobs", host(`res-fan-${run}`, { fanout: true, targets: { pool: POOL, executor: NEVER } }));
  check("fan-out skips a reserved device", fan.status === 201 &&
    JSON.stringify(fan.body?.fanout) === JSON.stringify([`res-fan-${run}--${SPARE}`]), JSON.stringify(fan.body));
  const fanL = await json("POST", "/jobs", host(`res-fanl-${run}`, {
    fanout: true, reservation: LABEL, targets: { pool: POOL, executor: NEVER },
  }));
  check("fan-out carrying the label still skips it: the label alone is not a pin",
    JSON.stringify(fanL.body?.fanout) === JSON.stringify([`res-fanl-${run}--${SPARE}`]), JSON.stringify(fanL.body));

  // The dry run says why the phone is missing.
  const dry = await json("POST", "/api/v1/jobs/validate", host(`res-dry-${run}`, { targets: { pool: POOL, executor: NEVER } }));
  check("validate names the reserved device it left out",
    dry.body?.valid === true && (dry.body?.warnings ?? []).some((w: string) => w.includes(PHONE) && w.includes(LABEL)),
    JSON.stringify(dry.body?.warnings));

  // Pinning it without the label is refused at the door, on both routes.
  const pinV1 = await json("POST", "/api/v1/jobs", host(`res-pin-${run}`, { targets: { match: `device_id == '${PHONE}'`, executor: NEVER } }));
  check("a match that pins a reserved device without the label is refused with device_reserved",
    pinV1.status === 409 && pinV1.body?.error?.code === "device_reserved", JSON.stringify(pinV1.body));
  const pinLegacy = await json("POST", "/jobs", host(`res-pin2-${run}`, { targets: { device_id: PHONE, executor: NEVER } }));
  check("so is a targets.device_id pin on the older route", pinLegacy.status === 409, JSON.stringify(pinLegacy.body));
  const wrongLabel = await json("POST", "/api/v1/jobs", host(`res-pin3-${run}`, {
    reservation: `other-${run}`, targets: { device_id: PHONE, executor: NEVER },
  }));
  check("and so is a pin carrying someone else's label", wrongLabel.body?.error?.code === "device_reserved", JSON.stringify(wrongLabel.body));
  const badField = await json("POST", "/api/v1/jobs", host(`res-bad-${run}`, { reservation: "no spaces allowed", targets: { executor: NEVER } }));
  check("a malformed reservation is an invalid spec", badField.status === 400, JSON.stringify(badField.body));

  // Routing. An unpinned job matching both phones must go to the executor
  // holding the spare, not the one holding the reserved phone; the growth job
  // goes to the phone's executor. EXEC_P polls first and must skip past the
  // unpinned job to take its own.
  const UNPINNED = `res-unpinned-${run}`, GROWTH = `res-growth-${run}`;
  const u = await json("POST", "/jobs", host(UNPINNED, { priority: 100, targets: { match: `model == '${MODEL}'` } }));
  const g = await json("POST", "/api/v1/jobs", host(GROWTH, {
    priority: 100, reservation: LABEL, targets: { match: `device_id == '${PHONE}'`, exclusive: true },
  }));
  check("the growth job (label + pin) is accepted", u.status === 201 && g.status === 201, JSON.stringify([u.body, g.body]));
  const p = await json("GET", `/executor/next-job?name=${EXEC_P}`);
  check("the reserved phone's executor is not handed the unpinned job, only the growth job",
    p.body?.job_id === GROWTH, JSON.stringify(p.body?.job_id));
  check("and the claim carries the reservations for the executor's own device selection",
    p.body?.reserved_devices?.[PHONE] === LABEL && p.body?.reservation === LABEL, JSON.stringify(p.body?.reserved_devices));
  const sp = await json("GET", `/executor/next-job?name=${EXEC_S}`);
  check("the unpinned job goes to the executor holding the unreserved phone", sp.body?.job_id === UNPINNED,
    JSON.stringify(sp.body?.job_id));

  // A device-executor agent: same rule at its own claim.
  await json("POST", "/devices/register", { device_id: AGENT, pools: [AGENT_POOL], descriptor: { model: "Res", os: "android-14" } });
  await json("POST", `/api/v1/devices/${AGENT}/reserve`, { label: LABEL });
  const POOLED = `res-pooled-${run}`, MINE = `res-mine-${run}`;
  const bench = (job_id: string, extra: Record<string, unknown>) => ({
    schema: 1, job_id, workload: "benchmark", executor: "device", backend: "synthetic", priority: 100, ...extra,
  });
  await json("POST", "/jobs", bench(POOLED, { targets: { pool: AGENT_POOL } }));
  await json("POST", "/jobs", bench(MINE, { reservation: LABEL, targets: { device_id: AGENT } }));
  const a1 = await json("GET", `/devices/${AGENT}/next-job`);
  check("a reserved agent passes over pool work and claims the job that holds it", a1.body?.job_id === MINE,
    JSON.stringify(a1.body?.job_id));
  await json("POST", "/results", { schema: 1, kind: "result", job_id: MINE, device_id: AGENT, iter: 0, final: true, ok: true });

  const un = await json("POST", `/api/v1/devices/${AGENT}/unreserve`);
  check("unreserve says what it was", un.status === 200 && un.body?.was === LABEL, JSON.stringify(un.body));
  const a2 = await json("GET", `/devices/${AGENT}/next-job`);
  check("and the device takes ordinary work again", a2.body?.job_id === POOLED, JSON.stringify(a2.body?.job_id));
  const none = await json("POST", `/api/v1/devices/never-reserved-${run}/unreserve`);
  check("unreserving a device that was not reserved is not an error", none.status === 200 && none.body?.was === null,
    JSON.stringify(none.body));

  for (const j of [GROWTH, UNPINNED, POOLED, `res-fan-${run}--${SPARE}`, `res-fanl-${run}--${SPARE}`])
    await json("POST", `/api/jobs/${j}/cancel`, {});
  await json("POST", `/api/v1/devices/${PHONE}/unreserve`);
}


// driver's error codes, and the migration path a fresh database never takes.
runDbChecks(check);

// Which devices are worth waking somebody for. Both cases are rows that filled
// the live brain's alert list with noise nobody could act on.
runAlertChecks(check);

// Honest green: how a job closes (done, failed, skipped), every failure saying
// why, and the registry keeping to real things.
runSkipChecks(check);
runPeerProxyChecks(check);
runNetworkShapeChecks(check);
await runReservationChecks(check);
await runReasonChecks(check);
// Web sign-in: the manifest and the job agree before a browser launches.
runWebSigninChecks(check);
runRegistryHygieneChecks(check);

// An iPhone cabled to one Mac and seen over Wi-Fi by another stays with the
// cable, through the real route (heldByWiredHost covers the rule itself).
{
  const PHONE = `smoke-wired-phone-${run}`;
  const base = { model: "iPhone 16 Pro", os: "ios-27.2.1", soc: "iPhone17,1", kind: "device" };
  const owner = async () => (await json("GET", `/api/v1/devices/${PHONE}`)).body?.descriptor?.attached_to;
  await json("POST", "/devices/register", {
    device_id: PHONE, descriptor: { ...base, attached_to: "smoke-ultra", attached_host: "ultra", transport: "wired" },
  });
  const wifi = await json("POST", "/devices/register", {
    device_id: PHONE, descriptor: { ...base, attached_to: "smoke-laptop", attached_host: "MacBookPro", transport: "localNetwork" },
  });
  check("wired: a Wi-Fi report is answered ok and names the host that keeps the phone",
    wifi.status === 200 && wifi.body?.ok === true && wifi.body?.held_by === "smoke-ultra", JSON.stringify(wifi.body));
  check("wired: and the row still routes to the cabled host", (await owner()) === "smoke-ultra");
  await json("POST", "/devices/register", {
    device_id: PHONE, descriptor: { ...base, attached_to: "smoke-laptop", attached_host: "MacBookPro", transport: "wired" },
  });
  check("wired: a cable on the other Mac moves it", (await owner()) === "smoke-laptop");
  await json("DELETE", `/api/devices/${PHONE}`);
}

// Where a host's Playwright lives and which Chromium it drives: the two
// things a released executor on macOS 12 needed to run web work at all.
await runBrowserChecks(check);

// What an Apple target is when simctl could not say, and a job that found
// nothing to run on being a skip rather than a failure.
await runDescribeChecks(check);

// The shared-Mac rule, kept by the executor: no heavy work under pressure.
runPressureChecks(check);

// The enrol workload's refusals, against a fake context. Every path that
// decides NOT to enrol, which is where it earns its keep -- the launch itself
// needs a device and is not covered anywhere.
await runEnrolChecks(check);

// The tvloop workload's decisions -- steps, refusals, locks and redaction --
// against a fake context and a step runner that only returns exit codes.
await runTvloopChecks(check);

// cold-start's refusals and its iOS rows, against a fake context.
await runColdStartChecks(check);
await runAtlasChecks(check);
await runAtlasNightChecks(check);

// The night-QA findings store, decisions first: dedupe, the issue cap, the
// armed GitHub path and the digest timer, against a temp database of its own.
await runFindingsChecks(check);
// A verdict given under an earlier fingerprint still holds.
await runFindingGroupStoreChecks(check);

// The ui-test side of regression tests: which app, a stored flow made
// runnable, the crash-buffer judgement, and what each run reports.
await runRegressionChecks(check);

// Where a Maestro flow's screenshots end up: the 2.x output tree, ui-test's
// upload names, and runFlow against a fake Maestro.
await runFlowChecks(check);
runDeviceChecks(check);
runBuildCheckChecks(check);

// --- night-QA findings, over HTTP ---
//
// What the explore workload's executor will actually do: post findings, post
// them again, and be refused for the ones it should never have sent. The app
// name is per run, so a second run against the same collector starts clean
// rather than inheriting the first run's precision table and issue cap.
{
  const APP = `smoke-qa-${run}`;
  const sha = (c: string) => c.repeat(64);
  const finding = (over: Record<string, unknown> = {}) => ({
    fingerprint: `${APP}-fp-1`, app: APP, build: "1.0 (1)", platform: "android", device_id: DEVICE,
    job_id: `smoke-explore-${run}`, mission_id: "add-a-plant", check: "frozen", severity: "medium",
    title: "Save does nothing", detail: "No change for 20 s after Save.", screen: "scr-1", screen_name: "Add plant",
    steps: ["Open the app", "Tap Add", "Tap Save"],
    replay: { kind: "maestro", sha256: sha("a"), attempts: 2, reproduced: 2 },
    artifacts: { shot: sha("b"), sheet: sha("c") },
    ...over,
  });

  const first = await json("POST", "/findings", finding());
  check("findings: a new finding is 201 with its id", first.status === 201 && first.body?.new === true &&
    first.body?.seen_count === 1 && Number.isInteger(first.body?.id), JSON.stringify(first.body));
  const id = first.body?.id as number;
  const again = await json("POST", "/findings", finding({ build: "1.0 (2)", title: "Reworded" }));
  check("findings: the same fingerprint is 200, same id, counted", again.status === 200 && again.body?.id === id &&
    again.body?.new === false && again.body?.seen_count === 2, JSON.stringify(again.body));

  const zero = await json("POST", "/findings", finding({
    fingerprint: `${APP}-fp-0`, replay: { kind: "maestro", sha256: null, attempts: 2, reproduced: 0 },
  }));
  check("findings: reproduced 0 times is refused with 422 and a reason",
    zero.status === 422 && /0 of 2/.test(zero.body?.error ?? ""), JSON.stringify(zero));
  const noReplay = await json("POST", "/findings", finding({ fingerprint: `${APP}-fp-nr`, replay: null }));
  check("findings: no replay is 422 unless it is a crash", noReplay.status === 422);
  const crash = await json("POST", "/findings", finding({
    fingerprint: `${APP}-fp-crash`, check: "crash", severity: "high", replay: null, title: "Crash on save",
  }));
  check("findings: a crash with no replay is accepted", crash.status === 201, JSON.stringify(crash.body));
  const badCheck = await json("POST", "/findings", finding({ fingerprint: `${APP}-fp-x`, check: "vibes" }));
  check("findings: an unknown check name is 400", badCheck.status === 400 && /vibes/.test(badCheck.body?.error ?? ""));
  const { fingerprint: _drop, ...noFp } = finding();
  check("findings: a missing fingerprint is 400", (await json("POST", "/findings", noFp)).status === 400);
  check("findings: an oversized title is 400",
    (await json("POST", "/findings", finding({ fingerprint: `${APP}-fp-big`, title: "x".repeat(400) }))).status === 400);
  const huge = await json("POST", "/findings", finding({ fingerprint: `${APP}-fp-huge`, detail: "x".repeat(200_000) }));
  check("findings: a body past the route's limit is refused", huge.status === 413, `status=${huge.status}`);

  const list = await json("GET", `/api/findings?app=${APP}&status=open`);
  check("findings: the list shows both, newest sighting first",
    list.status === 200 && list.body?.findings?.length === 2 && list.body.counts?.open === 2, JSON.stringify(list.body?.counts));
  const one = await json("GET", `/api/findings/${id}`);
  check("findings: the detail keeps the first title and lists both builds",
    one.body?.title === "Save does nothing" && one.body?.builds_seen?.length === 2 && one.body?.check === "frozen" &&
    one.body?.replay_label === "reproduced 2/2" && one.body?.status === "open", JSON.stringify(one.body));
  check("findings: an unknown id is 404", (await json("GET", "/api/findings/999999999")).status === 404);
  check("findings: a bad status filter is 400", (await json("GET", "/api/findings?status=maybe")).status === 400);

  const v = await json("POST", `/api/findings/${id}/verdict`, { verdict: "real", note: "seen it myself" });
  check("findings: a verdict is recorded", v.status === 200 && v.body?.finding?.verdict === "real" &&
    v.body.finding.status === "triaged", JSON.stringify(v.body));
  const dup = await json("POST", `/api/findings/${crash.body?.id}/verdict`, { verdict: "duplicate", duplicate_of: id });
  check("findings: a duplicate records what it duplicates", dup.body?.finding?.duplicate_of === id);
  check("findings: a bad verdict is 400", (await json("POST", `/api/findings/${id}/verdict`, { verdict: "meh" })).status === 400);
  check("findings: triaged leaves the open list",
    (await json("GET", `/api/findings?app=${APP}&status=open`)).body?.findings?.length === 0);

  // Precision over HTTP: 10 judged "visual" findings, 2 real -> 20%, switched off.
  for (let i = 0; i < 10; i++) {
    const r = await json("POST", "/findings", finding({ fingerprint: `${APP}-vis-${i}`, check: "visual" }));
    await json("POST", `/api/findings/${r.body?.id}/verdict`, {
      verdict: i < 2 ? "real" : i < 7 ? "not_a_bug" : "agent_mistake",
    });
  }
  const p = await json("GET", `/api/findings/precision?app=${APP}`);
  const vis = p.body?.classes?.find((c: { check: string }) => c.check === "visual");
  check("findings: precision is real over judged", vis?.judged === 10 && Math.abs(vis.precision - 0.2) < 1e-9, JSON.stringify(vis));
  check("findings: a class under 30% with 10 judged is switched off",
    vis?.disabled === true && p.body?.disabled?.some((d: { check: string }) => d.check === "visual"));
  const frozen = p.body?.classes?.find((c: { check: string }) => c.check === "frozen");
  check("findings: one real out of one is not switched off", frozen?.precision === 1 && frozen.disabled === false);

  const digest = await json("GET", "/api/findings/digest?hours=12");
  check("findings: the digest names the app and the link", digest.status === 200 &&
    digest.body?.text?.includes(`${APP}:`) && /\/dash\/findings/.test(digest.body.text), digest.body?.text);

  // Built dark: nothing here is armed, so every issue is a dry run, and the
  // throwaway collector maps no repo for a per-run app name.
  const issues = await json("GET", "/api/findings/issues");
  type IssueRow = { app: string; issue: { dry_run: boolean; state: string; body: string; labels: string[] } };
  const mine = ((issues.body?.issues ?? []) as IssueRow[]).filter((r) => r.app === APP);
  check("findings: issues are not armed on a collector nobody armed", issues.body?.armed === false);
  check("findings: every composed issue is a dry run", mine.length > 0 && mine.every((r) => r.issue.dry_run === true),
    JSON.stringify(mine.map((r) => r.issue.state)));
  check("findings: the issue body is composed for audit",
    mine.some((r) => r.issue.body.includes("Tap Save") && r.issue.labels.includes("night-qa")));

  // A finding becomes a regression test, over HTTP: the flow is uploaded the
  // way the workload uploads it, real keeps it, fixed activates it, the
  // nightly's pull sees it, and a reproduced run reopens the finding.
  const flowText = `appId: com.example.smoke\nname: "smoke ${run}"\n---\n- launchApp:\n    clearState: true\n`;
  const upFlow = await fetch(`${BASE}/artifacts`, {
    method: "POST", headers: { "content-type": "application/octet-stream", "x-artifact-name": `explore-finding-${run}.yaml` }, body: flowText,
  });
  const flowSha = ((await upFlow.json()) as { sha256: string }).sha256;
  const rf = await json("POST", "/findings", finding({
    fingerprint: `${APP}-fp-reg`, check: "crash", replay: { kind: "maestro", sha256: flowSha, attempts: 2, reproduced: 2 },
    artifacts: { replay: flowSha },
  }));
  const rid = rf.body?.id;
  const tooSoon = await json("POST", `/api/findings/${rid}/verdict`, { verdict: "fixed" });
  check("regressions: fixed before real is 409 on the dashboard's route too", tooSoon.status === 409, JSON.stringify(tooSoon.body));
  const real = await json("POST", `/api/findings/${rid}/verdict`, { verdict: "real" });
  check("regressions: real keeps the uploaded flow as a candidate", real.body?.regression?.state === "candidate" &&
    real.body.regression.flow === flowText, JSON.stringify(real.body?.regression));
  const fixed = await json("POST", `/api/findings/${rid}/verdict`, { verdict: "fixed", note: "PR #1" });
  check("regressions: fixed activates it", fixed.status === 200 && fixed.body?.regression?.state === "active");
  const pulled = await json("GET", `/findings/regressions?app=${APP}`);
  check("regressions: GET /findings/regressions is what the nightly pulls",
    pulled.status === 200 && pulled.body?.regressions?.length === 1 && pulled.body.regressions[0].flow === flowText, JSON.stringify(pulled.body));
  check("regressions: a bad state filter is 400", (await json("GET", "/findings/regressions?state=maybe")).status === 400);
  const runBody = { job_id: `smoke-ui-${run}`, device_id: DEVICE, build: "9.9 (1)", outcome: "reproduced", detail: "crashed again" };
  const rep = await json("POST", `/findings/${rid}/regression`, runBody);
  check("regressions: a reproduced run reopens the finding", rep.status === 200 && rep.body?.reopened === true, JSON.stringify(rep.body));
  const after = await json("GET", `/api/findings/${rid}`);
  check("regressions: reopened, counted, with the build and a history line",
    after.body?.verdict === null && after.body?.builds_seen?.includes("9.9 (1)") &&
      after.body?.history?.at(-1)?.event === "regressed" && /regressed on build 9\.9 \(1\)/.test(after.body.history.at(-1).note), JSON.stringify(after.body?.history));
  check("regressions: a bad run body is 400", (await json("POST", `/findings/${rid}/regression`, { ...runBody, outcome: "meh" })).status === 400);
  check("regressions: a run for a finding with no test is 404", (await json("POST", "/findings/999999999/regression", runBody)).status === 404);
}

// --- the synthetic backend's reference digest ---
//
// The conformance suite recomputes the synthetic block from the written spec
// so a runner can be checked against the specification rather than against a
// shared library. That only works while the reference itself is right, and a
// reference nobody checks is a reference that can drift into agreeing with a
// bug. So it is pinned here, to a constant computed independently.
//
// If this fails, do NOT update the constant to match. Every benchmark row the
// fleet has ever stored was produced by the arithmetic this digest describes;
// a change here means the arithmetic changed, and the stored rows are no longer
// comparable with the new ones.
{
  const D1000 = "d7e8b70dfb48593edebc84967a969e78429f9ac6da8d0c681a4b57a2fe078a84";
  check("the synthetic reference digest is unchanged after 1000 rounds",
    referenceDigest(1000) === D1000, referenceDigest(1000));
  // Zero rounds is the untouched block, which is what a runner attesting
  // before doing any work would produce -- a distinct value, so the check
  // cannot pass by both sides being empty.
  check("zero rounds is not the same digest as a thousand",
    referenceDigest(0) !== D1000, "the fold is doing nothing");
}

// --- live mirror ---

// Nothing here is persisted, so the assertions are about the states a viewer
// can be in rather than about stored rows. The one that matters is the first:
// a job with no producer must 404 rather than open a stream that never paints,
// because an <img> that never paints is indistinguishable from a device with a
// black screen.
{
  const MJOB = `smoke-mirror-${run}`;
  const before = await json("GET", `/api/jobs/${MJOB}/mirror/status`);
  check("no stream before a frame arrives", before.body?.streaming === false, JSON.stringify(before.body));

  const viewer = await fetch(`${BASE}/api/jobs/${MJOB}/mirror`);
  check("a viewer on a job with no producer gets 404", viewer.status === 404, `status=${viewer.status}`);
  await viewer.body?.cancel().catch(() => {});

  // The smallest thing that is still a JPEG.
  const frame = Buffer.from(
    "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==",
    "base64",
  );
  const post = await fetch(`${BASE}/api/jobs/${MJOB}/mirror`, {
    method: "POST", headers: { "content-type": "image/jpeg" }, body: frame,
  });
  check("a frame is accepted", post.status === 204, `status=${post.status}`);

  const after = await json("GET", `/api/jobs/${MJOB}/mirror/status`);
  check("the stream exists once a frame has arrived", after.body?.streaming === true, JSON.stringify(after.body));

  // A frame past the cap is refused rather than truncated: half a JPEG renders
  // as a corrupt image and reads as a broken device.
  //
  // Two outcomes are both correct, and which one happens is a race. Fastify
  // rejects as soon as the body passes bodyLimit and closes the connection,
  // while the client may still be writing the rest of it -- so the client
  // either reads the 413 or gets its write reset. Node 24 surfaces the second
  // as an uncaught `fetch failed / EPIPE`, which failed CI on one run and
  // passed on the next. Asserting only on the 413 was asserting on who won a
  // race.
  //
  // What the test is actually about is that the frame was not accepted, so
  // both are a pass -- and the check below is what makes that safe, by
  // proving the collector refused rather than fell over.
  let refused = false;
  let how = "";
  try {
    const huge = await fetch(`${BASE}/api/jobs/${MJOB}/mirror`, {
      method: "POST", headers: { "content-type": "image/jpeg" }, body: Buffer.alloc(3 * 1024 * 1024),
    });
    refused = huge.status === 413;
    how = `status=${huge.status}`;
  } catch (e) {
    const cause = (e as { cause?: { code?: string } }).cause;
    const code = cause?.code ?? "";
    refused = code === "EPIPE" || code === "ECONNRESET" || code === "UND_ERR_SOCKET";
    how = `write refused mid-body (${code || (e as Error).message})`;
  }
  check("an oversized frame is refused", refused, how);

  // And the collector is still serving, with the earlier frame intact: a
  // rejection that took the process or the stream down with it would satisfy
  // the check above and be a much worse bug than accepting the frame.
  const alive = await json("GET", `/api/jobs/${MJOB}/mirror/status`);
  check(
    "refusing an oversized frame leaves the stream up",
    alive.status === 200 && alive.body?.streaming === true,
    JSON.stringify(alive.body),
  );

  const empty = await fetch(`${BASE}/api/jobs/${MJOB}/mirror`, {
    method: "POST", headers: { "content-type": "image/jpeg" }, body: Buffer.alloc(0),
  });
  check("an empty frame is refused", empty.status === 400, `status=${empty.status}`);
}

// --- handing a claim back, and knowing about other brains -----------------
//
// The multi-homing pair. `POST /jobs/:id/release` is what closes the race two
// brains create; `/api/peers` is how a dashboard shows more than one fleet.
{
  const DEV = `smoke-release-${Date.now()}`;
  const JOB = `smoke-release-job-${Date.now()}`;
  await json("POST", "/devices/register", {
    device_id: DEV,
    descriptor: { model: "release-test", os: "linux", platform: "linux", kind: "ci" },
    pools: ["smoke-release"],
    capabilities: ["benchmark"],
  });
  await json("POST", "/jobs", {
    schema: 1, job_id: JOB, workload: "benchmark", executor: "device", backend: "synthetic",
    params: { prompt_tokens: 8, gen_tokens: 4, measure_iters: 1 },
    targets: { device_id: DEV },
  });

  // Not claimed yet: releasing is a 409 rather than a quiet success, because a
  // release that "worked" on a queued job would hide a real bug in an agent.
  const early = await json("POST", `/jobs/${JOB}/release`);
  check("releasing a job nobody claimed is refused", early.status === 409, `status=${early.status}`);

  const claimed = await json("GET", `/devices/${DEV}/next-job`);
  check("the device claims it", claimed.status === 200 && claimed.body?.job_id === JOB, `status=${claimed.status}`);
  const afterClaim = await json("GET", `/jobs/${JOB}`);
  check("one attempt has been spent", afterClaim.body?.attempts === 1, String(afterClaim.body?.attempts));

  // Somebody else's device must not be able to hand back this claim. On an
  // unauthenticated API that would be a denial of service with one curl.
  const impostor = await json("POST", `/jobs/${JOB}/release`, { device_id: "somebody-else" });
  check("only the claimant may release it", impostor.status === 409, `status=${impostor.status}`);

  const released = await json("POST", `/jobs/${JOB}/release`, { device_id: DEV });
  check("the claimant may release it", released.status === 200, JSON.stringify(released.body));
  const afterRelease = await json("GET", `/jobs/${JOB}`);
  check("a released job is queued again", afterRelease.body?.status === "queued", String(afterRelease.body?.status));
  // The point of the whole endpoint. Being handed a job you could not take is
  // not evidence the job is flaky, and charging for it would retire a perfectly
  // good job after three races.
  check(
    "and the attempt is handed back with it",
    afterRelease.body?.attempts === 0,
    String(afterRelease.body?.attempts),
  );
  check("with a reason recorded", /released by/.test(afterRelease.body?.last_error ?? ""), afterRelease.body?.last_error);

  const reclaimed = await json("GET", `/devices/${DEV}/next-job`);
  check("a released job is immediately claimable again", reclaimed.body?.job_id === JOB, String(reclaimed.status));

  // Once a result exists it is no longer a release, it is an abandonment.
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: JOB, device_id: DEV, iter: 1, metrics: { decode_tok_s: 1 },
  });
  const tooLate = await json("POST", `/jobs/${JOB}/release`, { device_id: DEV });
  check("a job that has reported cannot be released", tooLate.status === 409, `status=${tooLate.status}`);
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: JOB, device_id: DEV, iter: 0, final: true, ok: true, metrics: {},
  });

  const missing = await json("POST", "/jobs/no-such-job-at-all/release");
  check("releasing a job that does not exist is a 404", missing.status === 404, `status=${missing.status}`);
}

// --- a device busy for another brain is not offered work ------------------
{
  const DEV = `smoke-busy-${Date.now()}`;
  const JOB = `smoke-busy-job-${Date.now()}`;
  await json("POST", "/devices/register", {
    device_id: DEV,
    descriptor: { model: "busy-test", os: "linux", platform: "linux", kind: "ci" },
    pools: ["smoke-busy"],
    capabilities: ["benchmark"],
  });
  // The beacon says this device is working for a collector that is not this one.
  await json("POST", "/results", {
    schema: 1, kind: "beacon", device_id: DEV,
    beacon: { battery_pct: 100, charging: true, busy: { job_id: "elsewhere-1", collector: "0123456789abcdef" } },
  });
  await json("POST", "/jobs", {
    schema: 1, job_id: JOB, workload: "benchmark", executor: "device", backend: "synthetic",
    params: { prompt_tokens: 8, gen_tokens: 4, measure_iters: 1 },
    targets: { device_id: DEV },
  });
  const offered = await json("GET", `/devices/${DEV}/next-job`);
  check(
    "a device busy for another brain is not offered work",
    offered.status === 204,
    `status=${offered.status} body=${JSON.stringify(offered.body)}`,
  );
  check("and the job stays queued rather than failing", (await json("GET", `/jobs/${JOB}`)).body?.status === "queued");

  const shown = await json("GET", `/api/devices/${DEV}`);
  // Visible on the device row, because "busy elsewhere" and "idle and nothing
  // is offering it work" look identical otherwise and are opposite problems.
  check(
    "the dashboard can see who it is busy for",
    shown.body?.beacon?.busy?.collector === "0123456789abcdef",
    JSON.stringify(shown.body?.beacon?.busy),
  );

  // And it becomes claimable the moment it says it is free.
  await json("POST", "/results", {
    schema: 1, kind: "beacon", device_id: DEV, beacon: { battery_pct: 100, charging: true },
  });
  const nowOffered = await json("GET", `/devices/${DEV}/next-job`);
  check("and is offered work again once it is free", nowOffered.body?.job_id === JOB, `status=${nowOffered.status}`);
  await json("POST", "/results", {
    schema: 1, kind: "result", job_id: JOB, device_id: DEV, iter: 0, final: true, ok: true, metrics: {},
  });
}

// --- peers ---------------------------------------------------------------
{
  const peers = await json("GET", "/api/peers");
  check("the peers endpoint answers", peers.status === 200, `status=${peers.status}`);
  check("and names this brain", /^[0-9a-f]{16}$/.test(peers.body?.self?.id ?? ""), JSON.stringify(peers.body?.self));
  // None configured in the smoke run, which is the default and the common case.
  check("with no peers configured, the list is empty", Array.isArray(peers.body?.peers) && peers.body.peers.length === 0);

  const notAPeer = await json("GET", "/api/peers/0000000000000000/overview");
  check("an unknown peer id is a 404 rather than a fetch", notAPeer.status === 404, `status=${notAPeer.status}`);
  // The allow-list is what stops the next endpoint somebody adds being exposed
  // by default, so it is checked in the refusing direction.
  const notProxyable = await json("GET", "/api/peers/0000000000000000/stream");
  check("a non-proxyable path is refused before any peer lookup", notProxyable.status === 403, `status=${notProxyable.status}`);
}

console.log(failures === 0 ? "\nsmoke: ALL PASS" : `\nsmoke: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
