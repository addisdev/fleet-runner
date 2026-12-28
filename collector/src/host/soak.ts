/** The `soak` and `app-soak` workloads: hold an app open, sample it, report what grew. */
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { exec, NoTargetsError, postResult, log, NAME, postBeacon } from "../fleet-client.js";
import { parseMeminfo, parseGfxinfo, parseCrashLogcat, parseSimCrashLog } from "../soak-samples.js";
import { processAlive, ADB, hasApp, batteryPct } from "../workloads/device.js";
import { resolveFlow, runFlow } from "../workloads/flows.js";
import type { Target } from "../workloads/types.js";
import { selectTargets, listTargets } from "../attached.js";
import type { Job } from "../executor.js";
import { relaunchApp, sleep } from "./capture.js";

// ---------------------------------------------------------------------------
// app-soak
// ---------------------------------------------------------------------------

/** One interval's worth of what the device will tell us about the app. */
type SoakSample = {
  alive: boolean;
  pssMb: number | null;
  jankPct: number | null;
  /** Crashes observed IN THIS INTERVAL, not cumulatively. */
  crashes: number;
  /** Everything that could not be measured, named. Never silently a zero. */
  problems: string[];
  signatures: string[];
};

/**
 * Sample one Android device: PSS, janky frames, and crashes since the last look.
 *
 * `gfxinfo <pkg> reset` is issued AFTER reading, so each sample's jank figure
 * covers the interval that just ended rather than the whole run -- a
 * since-boot average flattens the one bad minute a soak exists to find. The
 * first sample of a run is the exception and covers process start to now, which
 * is stated on the row rather than smoothed over.
 *
 * The crash count is a delta against a running total read from the crash
 * BUFFER, which is never cleared. Clearing it would be the obvious way to get
 * per-interval numbers and would also destroy evidence belonging to whatever
 * else runs on this phone. The buffer can roll over under a very chatty device,
 * which shows up as a total that went down; that is clamped to zero and
 * under-counts rather than reporting a negative crash count.
 */
async function sampleAndroid(
  t: Target, appId: string, crashTotal: { seen: number },
): Promise<SoakSample> {
  const problems: string[] = [];
  const alive = await processAlive(t, appId);

  let pssMb: number | null = null;
  try {
    const { stdout } = await exec(ADB, ["-s", t.id, "shell", "dumpsys", "meminfo", appId],
      { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
    const m = parseMeminfo(stdout);
    if (m.problem) problems.push(`pss: ${m.problem}`);
    else pssMb = Math.round((m.pssKb! / 1024) * 10) / 10;
  } catch (e) {
    problems.push(`pss: dumpsys meminfo failed (${(e as Error).message.slice(0, 120)})`);
  }

  let jankPct: number | null = null;
  try {
    const { stdout } = await exec(ADB, ["-s", t.id, "shell", "dumpsys", "gfxinfo", appId],
      { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
    const g = parseGfxinfo(stdout);
    if (g.problem) problems.push(`jank: ${g.problem}`);
    else jankPct = Math.round(g.jankPct! * 100) / 100;
    await exec(ADB, ["-s", t.id, "shell", "dumpsys", "gfxinfo", appId, "reset"], { timeout: 30_000 }).catch(() => {});
  } catch (e) {
    problems.push(`jank: dumpsys gfxinfo failed (${(e as Error).message.slice(0, 120)})`);
  }

  let crashes = 0;
  const signatures: string[] = [];
  try {
    // -t bounds the read; crashes are rare and 4000 lines is far more than an
    // interval produces, while an unbounded read of a busy buffer can outgrow
    // maxBuffer and turn a sample into an exception.
    const { stdout } = await exec(ADB, ["-s", t.id, "logcat", "-b", "crash", "-d", "-t", "4000"],
      { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    const c = parseCrashLogcat(stdout, appId);
    if (c.problem) problems.push(`crashes: ${c.problem}`);
    else {
      crashes = Math.max(0, c.count - crashTotal.seen);
      crashTotal.seen = c.count;
      if (crashes > 0) signatures.push(...c.signatures.slice(-crashes));
    }
  } catch (e) {
    problems.push(`crashes: logcat failed (${(e as Error).message.slice(0, 120)})`);
  }

  return { alive, pssMb, jankPct, crashes, problems, signatures };
}

/**
 * Sample one iOS simulator.
 *
 * `windowS` is the time since this device was last sampled, and it has to be
 * exactly that. An over-long window re-counts the previous window's crash and
 * turns one crash into a rising tally; a short one drops crashes on the floor.
 * The caller stamps the clock immediately before this runs and uses that stamp
 * as the next window's start, so consecutive windows abut rather than overlap.
 *
 * Crashes only, and the two missing numbers are named on every row rather than
 * filled in. There is no honest PSS for a simulated app: it is an ordinary
 * process on this Mac, so the only figure available is the host process's RSS,
 * which counts shared pages Android's PSS deliberately does not and would sit
 * in a field the schema documents as proportional set size. Two numbers filed
 * under one name is the failure the metrics schema was written to stop, and a
 * memory comparison between a phone and a simulator is not one anybody should
 * be able to draw by accident. Jank has no simulator equivalent at all --
 * nothing renders on a real display pipeline.
 */
async function sampleIosSim(t: Target, appId: string, windowS: number): Promise<SoakSample> {
  const problems = [
    "pss: not measurable on a simulator (the app is a host process; its RSS is not a device PSS and must not be filed as one)",
    "jank: not measurable on a simulator (no on-device display pipeline to miss a deadline)",
  ];
  const alive = await processAlive(t, appId);
  let crashes = 0;
  const signatures: string[] = [];
  try {
    const { stdout } = await exec(
      "xcrun",
      ["simctl", "spawn", t.id, "log", "show", "--style", "syslog",
       "--last", `${Math.max(1, Math.ceil(windowS))}s`,
       "--predicate", 'process == "ReportCrash" OR eventMessage CONTAINS[c] "crash"'],
      { timeout: 90_000, maxBuffer: 32 * 1024 * 1024 },
    );
    const c = parseSimCrashLog(stdout, appId);
    if (c.problem) problems.push(`crashes: ${c.problem}`);
    else {
      // The window is the interval, so this is already a per-interval count.
      crashes = c.count;
      signatures.push(...c.signatures);
    }
  } catch (e) {
    problems.push(`crashes: simctl log show failed (${(e as Error).message.slice(0, 120)})`);
  }
  return { alive, pssMb: null, jankPct: null, crashes, problems, signatures };
}

/**
 * app-soak: keep the app working for hours and watch what happens to it.
 *
 * Without `params.flow` this is the original soak and nothing more: launch the
 * app and prove it is still running at every check, which is the whole
 * measurement for OEM-task-killer survival. The `soak` workload name still
 * routes here and behaves exactly as it did.
 *
 * With `params.flow` it becomes the thing a memory leak actually shows up in: a
 * Maestro flow looped for the duration while PSS, janky frames and crashes are
 * sampled between passes. A leak is a rising pss_mb across hundreds of rows, a
 * regression is a jank_pct that climbs as the heap fills, and neither is
 * visible in a run that only asks whether the process exists.
 *
 * A crash is a RESULT, not a reason to stop. The app is relaunched and the loop
 * continues, because "it crashed twice in six hours" is the number somebody
 * ships or does not ship on, and a run that stopped at the first crash can only
 * ever report "at least one".
 */
export async function runAppSoak(job: Job) {
  const appId = (job.params?.app_id as string | undefined) ?? job.suite?.app_id;
  if (!appId) throw new Error("app-soak needs params.app_id");
  const durationS = Number(job.params?.duration_s ?? 3600);
  const intervalS = Number(job.params?.interval_s ?? 60);
  const flowName = job.params?.flow as string | undefined;
  const flow = flowName ? resolveFlow(flowName) : null;
  const platform = job.app?.platform ?? "android";
  const targets = await selectTargets(job, (await listTargets()).filter((t) => t.platform === platform));
  if (targets.length === 0) throw new NoTargetsError(`no ${platform} targets matched this job`);

  const flowCwd = mkdtempSync(path.join(os.tmpdir(), "fleet-soak-"));

  const eligible: Target[] = [];
  const unsupported = new Map<string, string>();
  for (const t of targets) {
    if (t.platform === "ios" && t.kind === "device") {
      // devicectl has no meminfo, no gfxinfo and no crash-log access, and the
      // on-device crash reports are not readable from here. Saying so beats a
      // row of nulls that looks like a healthy app.
      unsupported.set(t.id,
        "app-soak cannot sample a physical iPhone: devicectl exposes no memory, frame or crash-report " +
        "access, so a run here would report an app that never used memory and never crashed");
      continue;
    }
    if (!(await hasApp(t, appId))) {
      await postResult({ job_id: job.job_id, device_id: t.id, iter: 0, ok: true, error: `skipped: ${appId} not installed` });
      continue;
    }
    await relaunchApp(t, appId).catch(() => {});
    eligible.push(t);
  }
  for (const [id, why] of unsupported) {
    await postResult({ job_id: job.job_id, device_id: id, iter: 0, ok: false, error: why });
    log(`app-soak on ${id}: unsupported -- ${why}`);
  }
  if (eligible.length === 0) {
    await postResult({
      job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true,
      ok: unsupported.size === 0,
      error: unsupported.size > 0 ? "no target could be sampled" : undefined,
    });
    return;
  }

  const crashTotals = new Map(eligible.map((t) => [t.id, { seen: 0 }]));
  // Read the crash buffer once before anything runs so pre-existing crashes --
  // yesterday's, or another job's -- are not attributed to this soak.
  for (const t of eligible.filter((t) => t.platform === "android")) {
    await sampleAndroid(t, appId, crashTotals.get(t.id)!).catch(() => {});
  }

  // When each device was last sampled, so an iOS log window abuts the previous
  // one instead of overlapping it and counting the same crash twice.
  const lastSampledAt = new Map(eligible.map((t) => [t.id, Date.now()]));
  const survived = new Map(eligible.map((t) => [t.id, true]));
  const crashCount = new Map(eligible.map((t) => [t.id, 0]));
  const flowFailures = new Map(eligible.map((t) => [t.id, 0]));
  const firstSignature = new Map<string, string>();
  const t0 = Date.now();
  const deadline = t0 + durationS * 1000;
  let iter = 0;

  while (Date.now() < deadline) {
    iter += 1;
    if (!flow) await sleep(Math.min(intervalS * 1000, deadline - Date.now()));
    for (const t of eligible) {
      let flowError: string | null = null;
      if (flow) {
        // One pass of the flow IS this interval. Bounded by the interval so a
        // wedged flow cannot swallow the whole soak, and by at least 30s so a
        // short interval does not guarantee a timeout.
        const budget = Math.max(30_000, Math.min(intervalS * 1000, deadline - Date.now()));
        flowError = await runFlow(t, flow, flowCwd, { APP_ID: appId }, budget);
        if (flowError) flowFailures.set(t.id, (flowFailures.get(t.id) ?? 0) + 1);
      }

      const sampledAt = Date.now();
      const windowS = (sampledAt - (lastSampledAt.get(t.id) ?? sampledAt)) / 1000;
      lastSampledAt.set(t.id, sampledAt);
      const s = t.platform === "android"
        ? await sampleAndroid(t, appId, crashTotals.get(t.id)!)
        : await sampleIosSim(t, appId, windowS);

      if (s.crashes > 0) {
        crashCount.set(t.id, (crashCount.get(t.id) ?? 0) + s.crashes);
        if (!firstSignature.has(t.id) && s.signatures.length > 0) firstSignature.set(t.id, s.signatures[0]);
      }
      if (!s.alive) survived.set(t.id, false);

      const battery = await batteryPct(t);
      await postBeacon(job.job_id, t.id, {
        process_alive: { [appId]: s.alive },
        ...(battery !== null ? { battery_pct: battery } : {}),
      });

      const notes = [
        ...(flowError ? [`flow failed: ${flowError.slice(-200)}`] : []),
        ...(s.alive ? [] : [`${appId} was not running at check ${iter}`]),
        ...s.problems,
      ];
      await postResult({
        job_id: job.job_id, device_id: t.id, iter,
        // A crash is recorded, not fatal: the row is red so the curve shows
        // where it happened, and the loop carries on.
        ok: s.alive && s.crashes === 0,
        metrics: {
          elapsed_s: Math.round((Date.now() - t0) / 1000),
          crashes: s.crashes,
          ...(s.pssMb !== null ? { pss_mb: s.pssMb } : {}),
          ...(s.jankPct !== null ? { jank_pct: s.jankPct } : {}),
          ...(battery !== null ? { battery_end_pct: battery } : {}),
        },
        error: notes.length > 0 ? notes.join("; ").slice(0, 480) : undefined,
      });
      log(
        `app-soak ${appId} on ${t.id} check ${iter}: ${s.alive ? "alive" : "DEAD"}` +
        (s.pssMb !== null ? ` · ${s.pssMb} MB` : "") +
        (s.jankPct !== null ? ` · ${s.jankPct}% jank` : "") +
        (s.crashes > 0 ? ` · ${s.crashes} CRASH` : ""),
      );

      // Relaunch after a death or a crash and keep going. This is the point of
      // the workload: the count is the deliverable, so the run must be able to
      // reach a second one.
      if (!s.alive || s.crashes > 0) {
        await relaunchApp(t, appId).catch((e) => log(`app-soak: relaunching ${appId} on ${t.id} failed: ${(e as Error).message}`));
      }
    }
  }

  let allOk = unsupported.size === 0;
  for (const t of eligible) {
    const crashes = crashCount.get(t.id) ?? 0;
    const failures = flowFailures.get(t.id) ?? 0;
    const ok = crashes === 0 && (survived.get(t.id) ?? false) && failures === 0;
    if (!ok) allOk = false;
    const why = [
      ...(crashes > 0 ? [`${crashes} crash(es)${firstSignature.has(t.id) ? `, first: ${firstSignature.get(t.id)}` : ""}`] : []),
      ...((survived.get(t.id) ?? false) ? [] : [`${appId} was found dead at least once`]),
      ...(failures > 0 ? [`${failures} flow pass(es) failed`] : []),
    ].join("; ");
    await postResult({
      job_id: job.job_id, device_id: t.id, iter: 0, ok,
      metrics: { crashes, elapsed_s: Math.round((Date.now() - t0) / 1000) },
      error: ok ? undefined : why,
    });
    log(`app-soak ${appId} on ${t.id}: ${iter} checks, ${crashes} crash(es)${ok ? "" : ` -- ${why}`}`);
  }
  await postResult({ job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok: allOk });
}
