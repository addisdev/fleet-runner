// Host executor: claims executor:"host" jobs and drives attached Android
// devices from outside via adb + Maestro. Runs on the Mac next to the
// collector (iOS support arrives in Phase 3 via devicectl/XCUITest).
import { pathToFileURL } from "node:url";
import {
  BASE, NAME, log, postResult, postBeacon, fetchArtifact, uploadArtifact, leaseBudgetS,
  NoTargetsError,
} from "./fleet-client.js";
import { runWebUnfurl } from "./web/unfurl.js";
import { runWebAudit } from "./web/audit.js";
import { pressureReason, readPressure } from "./pressure.js";
import { runArchive } from "./web/archive/index.js";
import { runDigest } from "./web/digest.js";
import { execFailureReason } from "./result-reason.js";
import { DRIVERS } from "./drivers/index.js";
import { rokuDevPassword } from "./drivers/roku.js";
import { redact } from "./secrets.js";
// Moved out so a workload directory can run a flow without importing the
// executor, which would start a second poll loop. Same move device.ts made.
import { FLOWS_DIR } from "./workloads/flows.js";
import { discoverWorkloads, resolveRun, type LoadedWorkload } from "./workloads/registry.js";
import { bundledNames } from "./workloads/static.js";
import type { Target, WorkloadCtx } from "./workloads/types.js";
import {
  selectTargets, listTargets, acquireLocks, releaseLocks, restoreDevicesOnStartup,
  reportAttached,
} from "./attached.js";
import { runA11yAudit } from "./host/a11y-audit.js";
import { runLocaleShots } from "./host/locale-shots.js";
import { runAppSoak } from "./host/soak.js";
import { resolveCredentials } from "./host/credentials.js";
import { runDrain } from "./host/drain.js";
import { runUiTest } from "./host/ui-test.js";
import { runWebShots } from "./web/shots.js";
import { runWebTest } from "./web/web-test.js";

// Tests and callers know these by this name.
export { selectTargets, describeTarget } from "./attached.js";

export type Job = {
  job_id: string;
  workload: string;
  // ML workloads name the model artifact; digest forwards it into the batch
  // jobs it enqueues.
  model?: Record<string, unknown>;
  // Open, matching the job schema: the installer is chosen by the target's
  // driver, so a platform this executor can reach is a platform it can install
  // onto without a type here being widened first.
  // Open, matching the job schema. Which installer runs is decided by the
  // target's driver rather than by a branch on this value, so a platform this
  // executor can reach is one it can install onto without a type here being
  // widened first.
  app?: { name: string; build: string; sha256: string; platform?: string };
  suite?: {
    kind: string; flows?: string; app_id?: string; asserts?: string[];
    // Maestro only: a regular expression. A failing flow whose failure text
    // matches it stopped itself on purpose and is recorded as a skip, not a
    // failure (src/skip.ts, markerOf). Validated at enqueue.
    skip_marker?: string;
    // An app repo running its OWN XCUITest suite rather than the generic
    // FleetRunner bundle: which project, which scheme, which tests.
    project?: string; scheme?: string; only?: string;
    // How the suite signs in. NAMES only -- the account (an email, not a
    // secret) and which env vars the suite reads. The password is resolved on
    // the executor host and never travels in a job spec, because specs are
    // stored, served by the API and rendered on the dashboard.
    credentials?: { account: string; email_var?: string; password_var?: string };
    // TCC permissions to pre-grant on simulator targets before the tests run
    // (`xcrun simctl privacy grant <service> <bundle>`). A permission dialog a
    // suite does not handle is worse than a failure: it sits on the shared
    // simulator blocking every job after this one. `service` is whatever
    // simctl accepts (location, location-always, photos, ...); `bundle_id`
    // defaults to the suite's app_id. Simulators only -- a physical device has
    // no simctl, so a suite that runs on devices still needs an interruption
    // monitor.
    permissions?: { service: string; bundle_id?: string }[];
  };
  targets?: {
    pool?: string; exclusive?: boolean; executor?: string; url?: string;
    // Honoured HERE as well as at claim time -- see selectTargets.
    match?: string; device_id?: string; device_kind?: "device" | "simulator";
  };
  params?: Record<string, unknown>;
  lease?: { ttl_s?: number };
  // The device reservation this job holds, and every reservation on the
  // fleet (device id to label) as the brain sent it with the claim. See
  // src/reserved.ts and selectTargets.
  reservation?: string;
  reserved_devices?: Record<string, string>;
};

// One definition, in workloads/types.ts, so a handler that has moved out and a
// handler that has not are talking about the same thing. Re-exported because
// src/web/* and the workload directories import their types from here.
export type { Target };

// ---------------------------------------------------------------------------
// The workload loader
// ---------------------------------------------------------------------------

/**
 * The one ctx, built once from the real collector client.
 *
 * This object is the entire reason a moved handler is testable: it is the only
 * route a workload has to the collector, the artifact store, the device list
 * and the Keychain, so a test can hand the same handler a different one and
 * watch what it posts. Nothing here is new behaviour — every field is the
 * function the handlers were already calling as a module-level import.
 */
const CTX: WorkloadCtx = {
  host: NAME,
  log,
  postResult,
  postBeacon,
  fetchArtifact,
  uploadArtifact,
  // Wrapped rather than passed by reference: listTargets takes an optional
  // pre-fetched devicectl list, which only reportAttached has a reason to
  // supply. A workload asking "what is attached" should not have to know that.
  listTargets: () => listTargets(),
  selectTargets,
  leaseBudgetS,
  locks: { acquire: acquireLocks, release: releaseLocks },
  secrets: { credentialsFor: resolveCredentials, redact, rokuDevPassword },
};

/**
 * The workload directories, scanned once at startup.
 *
 * At startup rather than per job so that a stranger who mistypes a manifest
 * hears about it when they restart the executor, instead of at 3am when the
 * nightly that needed it fails. `log` is passed in so the complaints appear in
 * this executor's log with everything else.
 */
const LOADED = discoverWorkloads(log);

/**
 * Send a job to whoever handles it.
 *
 * A lookup on the loaded directories first, then the if/else below for the
 * handlers in src/host/ and src/web/, which have no manifest yet. The fallback is not a transitional
 * embarrassment to be tidied away quickly — it is what lets a handler move on
 * its own, verified on its own, while the other eleven keep running exactly as
 * they did. When the chain is empty the chain goes; until then, a workload is
 * dispatched by whichever of the two knows it, and a name in neither gets the
 * same "not supported by this executor" row it always did.
 */
async function dispatch(job: Job, loaded: Map<string, LoadedWorkload>): Promise<void> {
  const run = await resolveRun(job.workload, loaded);
  if (run) {
    await run(job, CTX);
    return;
  }

  if (job.workload === "ui-test") await runUiTest(job);
  // Same implementation, and deliberately so: `soak` with no params.flow is
  // exactly the old behaviour, so the existing nightlies keep meaning what
  // they meant.
  else if (job.workload === "soak" || job.workload === "app-soak") await runAppSoak(job);
  else if (job.workload === "locale-shots") await runLocaleShots(job);
  else if (job.workload === "a11y-audit") await runA11yAudit(job);
  else if (job.workload === "drain") await runDrain(job);
  else if (job.workload === "web-test") await runWebTest(job);
  else if (job.workload === "web-shots") await runWebShots(job);
  else if (job.workload === "web-audit") await runWebAudit(job);
  else if (job.workload === "web-unfurl") await runWebUnfurl(job);
  else if (job.workload === "archive") await runArchive(job);
  else if (job.workload === "digest") await runDigest(job);
  else {
    await postResult({
      job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok: false,
      error: `workload '${job.workload}' not supported by this executor yet`,
    });
  }
}

/** A running host executor, and the handle that stops it. */
export type RunningExecutor = { name: string; collector: string; stop: () => void };

/**
 * Start the host executor: restore any device a crash left configured, then
 * claim host jobs until stopped.
 *
 * Like the collector and the machine agent, this used to be a `main()` called
 * at the bottom of the file -- which is right for `npm run executor` and wrong
 * for `fleet up`, which starts all three and has to be able to stop them.
 *
 * Resolves once the executor is polling, rather than when it stops. The
 * restoration pass is awaited first and deliberately so: a phone that a crashed
 * executor left offline or left in Arabic at the largest dynamic type looks
 * broken rather than configured, and putting it back must happen before this
 * host claims anything new.
 */
export async function startExecutor(): Promise<RunningExecutor> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  log(`polling ${BASE} (flows: ${FLOWS_DIR})`);
  log(
    LOADED.size > 0
      ? `workloads loaded from src/workloads: ${[...LOADED.keys()].sort().join(", ")}`
      : `no workload directories on disk (a release); bundled: ${bundledNames().join(", ")}`,
  );
  // Which drivers exist, said once at startup. The question this answers is
  // "why can this host not see my phone", and the useful half of the answer is
  // knowing whether the executor even has a way to look.
  log(`drivers: ${DRIVERS.map((d) => d.name).join(", ")}`);
  await restoreDevicesOnStartup();
  // The dashboard calls a device online for ONLINE_S seconds after it was last
  // seen. Refreshing on a timer rather than per poll keeps presence steady
  // regardless of how long a long-poll blocks or how long a job runs.
  await reportAttached();
  timer = setInterval(reportAttached, 60_000);
  timer.unref();

  /** The job's last row. One that cannot be delivered is logged; it never ends the loop, and with it the executor. */
  async function finish(job: Job, ok: boolean, error: string): Promise<void> {
    try {
      await postResult({ job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok, error });
    } catch (e) {
      log(`job ${job.job_id}: its result could not be delivered: ${(e as Error).message}`);
    }
  }

  async function pollLoop(): Promise<void> {
    while (!stopped) {
      let job: Job | null = null;
      try {
        const res = await fetch(`${BASE}/executor/next-job?name=${encodeURIComponent(NAME)}`);
        if (res.status === 204) continue;
        if (!res.ok) throw new Error(`next-job -> ${res.status}`);
        job = (await res.json()) as Job;
      } catch (e) {
        if (stopped) return;
        log(`poll error: ${(e as Error).message}; retrying in 10s`);
        await new Promise((r) => setTimeout(r, 10_000));
        continue;
      }

      log(`claimed ${job.job_id} (${job.workload})`);

      // On a host that is somebody's workstation, keep their rule: no heavy
      // work above the load or below the free swap they set. See pressure.ts.
      const busy = pressureReason(await readPressure());
      if (busy) {
        await finish(job, true, `skipped: ${busy}`);
        log(`job ${job.job_id} skipped: ${busy}`);
        continue;
      }

      try {
        await dispatch(job, LOADED);
      } catch (e) {
        if (e instanceof NoTargetsError) {
          // Nothing attached could run it: skipped, not failed. See the class.
          await finish(job, true, `skipped: ${e.message.slice(0, 480)}`);
          log(`job ${job.job_id} skipped: ${e.message}`);
          continue;
        }
        // A subprocess that failed and was not caught by its workload: its
        // exit code and last stderr line, not Node's message, which is the
        // whole command line (arguments, and sometimes a password, included).
        const reason = typeof (e as { cmd?: unknown }).cmd === "string"
          ? execFailureReason(e)
          : (e as Error).message.slice(0, 500);
        await finish(job, false, reason);
        log(`job ${job.job_id} failed: ${reason}`);
      }
    }
  }

  void pollLoop();

  return {
    name: NAME,
    collector: BASE,
    /**
     * Stop claiming. A job already running finishes: this executor holds device
     * locks and has journalled intent to put a phone back the way it found it,
     * and abandoning that mid-flow is what leaves a device stranded offline.
     */
    stop: () => {
      stopped = true;
      if (timer) clearInterval(timer);
    },
  };
}

// Run as a program: `npm run executor`, and what `fleet executor` execs.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startExecutor()
    .then((executor) => {
      for (const signal of ["SIGTERM", "SIGINT"] as const) {
        process.once(signal, () => {
          executor.stop();
          process.exit(0);
        });
      }
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
