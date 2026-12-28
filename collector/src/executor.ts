// Host executor: claims executor:"host" jobs and drives attached Android
// devices from outside via adb + Maestro. Runs on the Mac next to the
// collector (iOS support arrives in Phase 3 via devicectl/XCUITest).
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import {
  exec, BASE, NAME, log, postResult, postBeacon, fetchArtifact, uploadArtifact,
  leaseBudgetS, NoTargetsError } from "./fleet-client.js";
import { runWebUnfurl } from "./web/unfurl.js";
import { runWebAudit } from "./web/audit.js";
import { playwrightDir } from "./browser.js";
import { pressureReason, readPressure } from "./pressure.js";
import { runArchive } from "./web/archive/index.js";
import { runDigest } from "./web/digest.js";
import { countXcodebuildTests, xcodebuildDiagnostics } from "./xcparse.js";
import { parseJunit, reportVerdict } from "./junit.js";
import { compileSkipMarker } from "./skip.js";
import { execFailureReason } from "./result-reason.js";
import { fleetOwned, simulatorName } from "./targets.js";
import { DRIVERS, driverNamed } from "./drivers/index.js";
import { rokuDevPassword } from "./drivers/roku.js";
import { reservationAllows } from "./reserved.js";
import { keychainPassword, redact, KEYCHAIN_SERVICE } from "./secrets.js";
import { debrisKind, shotsSigninEnv, shotsSigninProblem, webTestSigninEnv, type WebCreds } from "./web-signin.js";
import { withNetwork, withNetworkAll } from "./network-shape.js";
import { ADB, batteryPct, ensureAwake, hasApp, launchApp, processAlive } from "./workloads/device.js";
// Moved out so a workload directory can run a flow without importing the
// executor, which would start a second poll loop. Same move device.ts made.
import { FLOWS_DIR, MAESTRO, MAESTRO_OUTPUT_FLAG, uploadFlowShots } from "./workloads/flows.js";
import { discoverWorkloads, resolveRun, type LoadedWorkload } from "./workloads/registry.js";
import { bundledNames } from "./workloads/static.js";
import { discardInstallable, prepareInstallable } from "./workloads/install/index.js";
import { fetchRegressions, regressionApp, runRegressions, type RegressionFlow, type RegressionResult } from "./workloads/regressions.js";
import type { Target, WorkloadCtx } from "./workloads/types.js";
import {
  selectTargets, listTargets, acquireLocks, releaseLocks, fleetOwnedTarget, simctlDevices,
  restoreDevicesOnStartup, reportAttached,
} from "./attached.js";
import { runA11yAudit } from "./host/a11y-audit.js";
import { IOS_PROJECT } from "./host/capture.js";
import { runLocaleShots } from "./host/locale-shots.js";
import { runAppSoak } from "./host/soak.js";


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

// The generic XCUITest bundle lives in the iOS runner repo; one scheme tests
// any app via TEST_RUNNER_-passed env (FLEET_APP_ID / FLEET_ASSERTS).
const WEB_SPECS_DIR = process.env.FLEET_WEB_SPECS_DIR ?? path.resolve("examples/web-specs");

// One definition, in workloads/types.ts, so a handler that has moved out and a
// handler that has not are talking about the same thing. Re-exported because
// src/web/* and the workload directories import their types from here.
export type { Target };


/**
 * Resolve a suite's sign-in details, or explain precisely why it cannot.
 *
 * Shared by both UI-test paths. It used to live only in the XCUITest branch,
 * which meant a Maestro job could set `suite.credentials`, have the collector
 * accept it, and get no sign-in and no error -- the field looked like it should
 * work and silently did nothing, which is the same green-but-vacuous failure
 * this whole mechanism exists to remove.
 */
async function resolveCredentials(suite: NonNullable<Job["suite"]>, who: string): Promise<{
  account: string; password: string; emailVar: string; passwordVar: string;
} | null> {
  const cred = suite.credentials;
  if (!cred?.account) return null;
  const got = await keychainPassword(cred.account);
  if (!got.ok) {
    throw new Error(
      got.reason === "missing"
        ? `no Keychain item for ${cred.account} (service "${KEYCHAIN_SERVICE}") on ${who}; add one with: ` +
          `security add-generic-password -s ${KEYCHAIN_SERVICE} -a ${cred.account} -w`
        : `the Keychain item for ${cred.account} exists on ${who} but could not be read (${got.detail}); ` +
          "the login keychain is locked, or this agent is not allowed to read it",
    );
  }
  log(`signing in as ${cred.account} (password from the ${who} Keychain)`);
  return {
    account: cred.account,
    password: got.password,
    emailVar: cred.email_var ?? "GREENFOLIO_TEST_EMAIL",
    passwordVar: cred.password_var ?? "GREENFOLIO_TEST_PASSWORD",
  };
}

// XCUITest path: booted simulators and physical devices paired with this Mac.
// A physical device additionally needs a signed test bundle -- xcodebuild will
// say so plainly, and the diagnostics in the log artifact carry that message.
// Pass/fail per device from the test counts xcodebuild reports; the log tail is
// uploaded as the artifact.
async function runXcuitest(job: Job) {
  const suite = job.suite!;
  // An app repo's own suite names its project and scheme. The generic
  // FleetRunner bundle drives an ALREADY-INSTALLED app and so needs an app_id;
  // a real suite builds and installs the app itself, so it needs neither an
  // app_id nor the installed-app check below.
  const ownProject = suite.project ? path.resolve(suite.project) : null;
  const project = ownProject ?? IOS_PROJECT;
  const scheme = suite.scheme ?? "FleetRunner";
  const only = suite.only ?? (ownProject ? undefined : "FleetRunnerUITests");
  const appId = suite.app_id;
  if (!appId && !ownProject) throw new Error("xcuitest suite needs app_id or project");
  const asserts = (suite.asserts ?? []).join("|");

  // Sign-in details, resolved HERE and nowhere else. A suite that needs an
  // account skips every test that touches one -- greenfolio's skips 8 of 12 --
  // so this is the difference between a nightly that tests the app and a
  // nightly that tests that the app launches.
  const creds = await resolveCredentials(suite, NAME);

  // Resolved before the loop so a spec that cannot name a bundle fails the
  // job with one clear message instead of failing per-target.
  const perms = (suite.permissions ?? []).map((p) => {
    const bundle = p.bundle_id ?? appId;
    if (!bundle) throw new Error(`suite.permissions entry "${p.service}" needs a bundle_id (this suite has no app_id)`);
    return { service: p.service, bundle };
  });

  const targets = await selectTargets(job, (await listTargets()).filter((t) => t.platform === "ios"));
  if (targets.length === 0) throw new NoTargetsError("no iOS targets matched this job");

  const granted = job.targets?.exclusive
    ? await acquireLocks(job.job_id, targets.map((t) => t.id))
    : null;

  let allOk = true;
  try {
    for (const target of targets) {
      if (granted && !granted.has(target.id)) {
        await postResult({
          job_id: job.job_id, device_id: target.id, iter: 0, ok: true,
          error: "skipped: device locked by another job",
        });
        continue;
      }
      // Only meaningful for the generic bundle: a project running its own
      // suite installs the app as part of the test action.
      if (!ownProject && appId && !(await hasApp(target, appId))) {
        await postResult({
          job_id: job.job_id, device_id: target.id, iter: 0, ok: true,
          error: `skipped: ${appId} not installed`,
        });
        log(`xcuitest on ${target.id}: skipped (${appId} not installed)`);
        continue;
      }
      if (target.kind !== "simulator") {
        log(`provisioning updates allowed for ${target.id} (may register it with the Apple team)`);
      }
      // Pre-grant TCC permissions so no system dialog ever appears. The grant
      // is recorded by bundle id whether or not the app is installed yet, so
      // it works for own-project suites that install during the test action.
      // A grant that fails means the dialog WILL appear and the suite WILL
      // hang on it -- and worse, the dialog outlives the job on a shared
      // simulator -- so a failed grant fails this target rather than running.
      if (perms.length > 0 && target.kind === "simulator") {
        let grantError = "";
        for (const p of perms) {
          try {
            await exec("xcrun", ["simctl", "privacy", target.id, "grant", p.service, p.bundle], { timeout: 30_000 });
            log(`granted ${p.service} to ${p.bundle} on ${target.id}`);
          } catch (e) {
            grantError = `simctl privacy grant ${p.service} ${p.bundle} failed: ` +
              (((e as { stderr?: string }).stderr ?? (e as Error).message) || "unknown error").trim().slice(-500);
            break;
          }
        }
        if (grantError) {
          allOk = false;
          await postResult({ job_id: job.job_id, device_id: target.id, iter: 0, ok: false, error: grantError });
          log(`xcuitest on ${target.id}: ${grantError}`);
          continue;
        }
      } else if (perms.length > 0) {
        // No simctl for hardware; the suite must handle the dialog itself.
        log(`permissions not pre-granted on ${target.id} (physical device; needs an interruption monitor)`);
      }
      let ok = true;
      let logTail = "";
      let full = "";
      try {
        const { stdout } = await exec(
          "xcodebuild",
          ["test", "-project", project, "-scheme", scheme,
           // A physical device is not a simulator, and xcodebuild will not
           // guess: the destination platform has to match the hardware or the
           // run fails before a single test starts.
           "-destination", `platform=${target.kind === "simulator" ? "iOS Simulator" : "iOS"},id=${target.id}`,
           // A physical device needs a provisioning profile that lists it, and
           // without this xcodebuild refuses rather than fetching one -- "No
           // profiles for 'com.example' were found". Simulators are unsigned,
           // so it costs them nothing.
           //
           // It authorises xcodebuild to MUTATE the developer portal, not just
           // read it: an unrecognised device gets registered, consuming one of
           // the team's 100 slots, which Apple resets only at renewal. That is
           // a real side effect for a job running unattended at 02:30, so the
           // log below records which device it was passed for.
           ...(target.kind === "simulator" ? [] : ["-allowProvisioningUpdates"]),
           ...(only ? [`-only-testing:${only}`] : [])],
          {
            timeout: Number(job.params?.timeout_s ?? 1800) * 1000,
            env: {
              ...process.env,
              ...(appId ? { TEST_RUNNER_FLEET_APP_ID: appId } : {}),
              ...(asserts ? { TEST_RUNNER_FLEET_ASSERTS: asserts } : {}),
              // TEST_RUNNER_ is the prefix xcodebuild strips before handing the
              // variable to the test runner process -- which is where
              // ProcessInfo.processInfo.environment is read, and from there the
              // suite forwards it into the app's launchEnvironment.
              ...(creds
                ? {
                    [`TEST_RUNNER_${creds.emailVar}`]: creds.account,
                    [`TEST_RUNNER_${creds.passwordVar}`]: creds.password,
                  }
                : {}),
            },
            maxBuffer: 64 * 1024 * 1024,
          },
        );
        full = stdout;
        logTail = stdout.slice(-4000);
      } catch (e) {
        ok = false;
        allOk = false;
        full = (e as { stdout?: string }).stdout ?? "";
        logTail = (full || (e as Error).message).slice(-4000);
      }
      // Counts come from what ran, not from the exit code.
      const counted = countXcodebuildTests(full);
      const passed = counted.passed;
      // A build failure produces no Test Case lines at all, and a suite that
      // XCTSkip'd every case produces no passes -- xcodebuild exits 0 for the
      // second, so without this a run that tested NOTHING reports green.
      let failed = counted.failed || (ok ? 0 : 1);
      let note = "";
      // A skip is a test that did not run. Judging only the all-skipped case
      // makes the check all-or-nothing, while the failure it guards against --
      // a fixture rotting and coverage quietly shrinking -- is gradual: a suite
      // that degrades from 16 passing to 1 passing and 15 skipped would stay
      // green on the strength of the one survivor. Most of the suite not
      // running is a result nobody should have to read a count to notice.
      if (counted.skipped > 0 && counted.skipped >= passed + counted.failed) {
        failed = failed || counted.skipped;
        note = passed === 0 && counted.failed === 0
          ? `all ${counted.skipped} tests skipped (no fixture?)`
          : `${counted.skipped} of ${passed + counted.failed + counted.skipped} tests skipped (no fixture?)`;
      }
      if (failed > 0) { ok = false; allOk = false; }
      // The tail alone is not enough to diagnose a build failure: xcodebuild
      // prints thousands of lines of compile commands after the error, so the
      // last 4000 characters are reliably the least useful 4000 characters.
      // Scrub before ANY of this becomes an artifact. xcodebuild echoes its
      // environment in places, and the log is downloadable from the dashboard,
      // so a password that reaches the store has leaked however carefully it
      // was fetched.
      const secrets = creds ? [creds.password] : [];
      full = redact(full, secrets);
      logTail = redact(logTail, secrets);
      const diagnostics = xcodebuildDiagnostics(full);
      const logFile = path.join(mkdtempSync(path.join(os.tmpdir(), "fleet-xc-")), "xcodebuild.log");
      writeFileSync(
        logFile,
        (diagnostics.length ? `--- diagnostics (${diagnostics.length}) ---\n${diagnostics.join("\n")}\n\n` : "") +
          `--- tail ---\n${logTail}`,
      );
      const sha = await uploadArtifact(logFile, `${job.job_id}-${target.id}-xcodebuild.log`);
      await postResult({
        job_id: job.job_id, device_id: target.id, iter: 0, ok,
        test: { passed, failed, skipped: counted.skipped, artifacts: [sha] },
        error: note || undefined,
      });
      log(
        `xcuitest ${scheme} on ${target.id}: ${passed} passed / ${failed} failed` +
        (counted.skipped ? ` / ${counted.skipped} skipped` : "") + (note ? ` -- ${note}` : ""),
      );
    }
  } finally {
    if (granted) await releaseLocks(job.job_id);
  }
  await postResult({ job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok: allOk });
}

async function runUiTest(job: Job) {
  const suite = job.suite;
  if (!suite) throw new Error("ui-test job needs a suite");
  if (suite.kind === "xcuitest") return runXcuitest(job);
  if (suite.kind !== "maestro") throw new Error(`suite kind ${suite.kind} not supported yet`);
  // params.regressions: the app's fixed findings, replayed after the suite's
  // own flow on every device (src/workloads/regressions.ts). With it, a job
  // may have no flow of its own and run only those.
  const regressionsFor = regressionApp(job);
  if (!suite.flows && !regressionsFor) throw new Error("maestro suite needs flows (or params.regressions to run only an app's regression flows)");
  const flows = suite.flows ? path.resolve(FLOWS_DIR, suite.flows) : null;
  if (flows && !existsSync(flows)) throw new Error(`flows not found: ${flows}`);
  // Opt-in: without it every failing flow is a failure, exactly as before.
  let skipMarker: RegExp | null = null;
  if (suite.skip_marker !== undefined) {
    const compiled = compileSkipMarker(suite.skip_marker);
    if (typeof compiled === "string") throw new Error(compiled);
    skipMarker = compiled;
  }

  // Maestro takes `-e KEY=value` and a flow reads it as ${KEY}, which is how a
  // flow types into a login form. Same Keychain, same rule: the job names the
  // account, the password never leaves this host.
  const creds = await resolveCredentials(suite, NAME);

  const targets = await selectTargets(job, await listTargets());
  if (targets.length === 0) throw new NoTargetsError("no targets attached");

  // The appId in the flow decides which pool members can run it; devices
  // without the app are reported as skipped, not failed (registry pools
  // make this explicit in Phase 4). Same bundle id on both platforms means
  // one flow can span Android and iOS.
  // The flow names an app; the job may override which VARIANT of it.
  //
  // This is the .debug mismatch from the plan. A flow hard-coding
  // com.taylab.greenfolio.debug cannot test the .smoke build that CI actually
  // publishes, and a flow hard-coding either cannot test the other -- so the
  // one flow that existed could never pass against the installed package.
  // A flow written as `appId: ${APP_ID}` takes the id from the job instead, and
  // the same flow then covers debug, smoke and release.
  const appIdMatch = flows ? /^appId:\s*(\S+)/m.exec(readFileSync(flows, "utf8")) : null;
  const declared = appIdMatch?.[1];
  const parameterised = !declared || /\$\{|^\$/.test(declared);
  if (flows && parameterised && !job.suite?.app_id) {
    throw new Error(`${flows} takes its appId from the job, so suite.app_id is required`);
  }
  const appId = job.suite?.app_id ?? declared;

  // Pulled once, at run time: a finding marked fixed yesterday is in
  // tonight's run without anyone editing this job's schedule.
  let regressionFlows: RegressionFlow[] = [];
  if (regressionsFor) {
    regressionFlows = await fetchRegressions(regressionsFor);
    log(`ui-test: ${regressionFlows.length} active regression flow(s) for ${regressionsFor}`);
  }

  // A job that names a build tests that build. Without this a ui-test ran its
  // flow against whatever was already on the phone -- so a CI run "pinned to
  // the exact APK just built" passed or failed on last week's install, and a
  // phone that had never had the app skipped rather than testing anything.
  // Fetched once, installed per device, inside the lock.
  const installable = job.app?.sha256 ? await prepareInstallable(job.app, fetchArtifact) : null;

  const granted = job.targets?.exclusive
    ? await acquireLocks(job.job_id, targets.map((t) => t.id))
    : null;

  let allOk = true;
  try {
  for (const target of targets) {
    const serial = target.id;
    if (granted && !granted.has(serial)) {
      await postResult({
        job_id: job.job_id, device_id: serial, iter: 0, ok: true,
        error: "skipped: device locked by another job",
      });
      log(`ui-test on ${serial}: skipped (locked)`);
      continue;
    }
    if (installable && job.app && target.platform !== (job.app.platform ?? "android")) {
      // The build is for another platform. Running the flow here would test
      // an old install of something else, which is the bug this block fixes.
      await postResult({
        job_id: job.job_id, device_id: serial, iter: 0, ok: true,
        error: `skipped: this job's build is for ${job.app.platform ?? "android"}, not ${target.platform}`,
      });
      continue;
    }
    if (installable && job.app) {
      try {
        const driver = driverNamed(target.driver);
        if (!driver?.install) throw new Error(`nothing here can install onto ${serial} (driver ${target.driver ?? "none"})`);
        await driver.install(target, installable);
        log(`ui-test on ${serial}: installed ${job.app.name}@${job.app.build ?? job.app.sha256.slice(0, 12)}`);
      } catch (e) {
        // A build that will not install is this build's failure, not a skip:
        // it is exactly what a CI run on real phones is there to catch.
        allOk = false;
        await postResult({
          job_id: job.job_id, device_id: serial, iter: 0, ok: false,
          error: `install failed: ${(e as Error).message.slice(0, 280)}`,
        });
        log(`ui-test on ${serial}: install FAILED`);
        continue;
      }
    }
    if (appId && !(await hasApp(target, appId))) {
      await postResult({
        job_id: job.job_id, device_id: serial, iter: 0, ok: true,
        error: `skipped: ${appId} not installed`,
      });
      log(`ui-test on ${serial}: skipped (${appId} not installed)`);
      continue;
    }
    const asleep = await ensureAwake(target);
    if (asleep) {
      await postResult({ job_id: job.job_id, device_id: serial, iter: 0, ok: true, error: asleep });
      log(`ui-test on ${serial}: ${asleep}`);
      continue;
    }
    const mineRegs = regressionFlows.filter((f) => f.platform === target.platform);
    if (!flows && mineRegs.length === 0) {
      await postResult({
        job_id: job.job_id, device_id: serial, iter: 0, ok: true,
        error: `skipped: no active regression flows for ${regressionsFor} on ${target.platform}`,
      });
      continue;
    }
    const outDir = mkdtempSync(path.join(os.tmpdir(), "fleet-junit-"));
    const report = path.join(outDir, "report.xml");
    // Where Maestro puts this run's screenshots and logs, deleted with outDir
    // once the shots are uploaded. Without the flag they land in
    // ~/.maestro/tests/<timestamp>/ and a passing run uploads no picture of
    // what it passed on.
    const maestroOut = path.join(outDir, "maestro");
    let failedToRun = false;
    // Why Maestro produced no report, when it did not: its exit code and the
    // last thing it said. Never the error's message, which is the command
    // line -- and the command line carries the test account's password.
    let runError: string | undefined;
    // params.network, when the job carries one, is applied around the flow run
    // and restored afterwards whatever happens inside it. A profile that cannot
    // be applied fails the device's row by name rather than running the flow
    // unshaped — an offline suite that quietly ran online is a pass that proves
    // nothing.
    let shapeError: string | undefined;
    if (flows) try {
      await withNetwork(job, target, async () => {
        try {
          await exec(
            MAESTRO,
            ["--device", serial, "test", "--format", "junit", "--output", report,
             MAESTRO_OUTPUT_FLAG, maestroOut,
             ...(appId ? ["-e", `APP_ID=${appId}`] : []),
             ...(creds
               ? ["-e", `${creds.emailVar}=${creds.account}`, "-e", `${creds.passwordVar}=${creds.password}`]
               : []),
             flows],
            { timeout: 600_000 },
          );
        } catch (e) {
          // Non-zero exit also just means failing flows; the report tells the truth.
          failedToRun = !existsSync(report);
          if (failedToRun) runError = execFailureReason(e, creds ? [creds.password] : []);
        }
      });
    } catch (e) {
      shapeError = (e as Error).message.slice(0, 300);
      failedToRun = true;
    }

    let passed = 0;
    let failed = flows ? 1 : 0;
    let failure: string | null = null;
    let failingFlow: string | undefined;
    // Flows that stopped themselves on suite.skip_marker, and the marker text.
    let markerSkipped = 0;
    let marker: string | null = null;
    const artifacts: string[] = [];
    if (!failedToRun && existsSync(report)) {
      const xml = readFileSync(report, "utf8");
      // The failing flow and the step that broke, from the report itself:
      // `smoke: Assertion is false: "Fleet Runner" is visible`. This used to
      // be read by nobody, so a failure posted `failed: 1` and no reason.
      // With suite.skip_marker, the flows that stopped on it are skips, not
      // failures (reportVerdict). The report is uploaded untouched either way.
      const v = reportVerdict(parseJunit(xml), skipMarker);
      ({ passed, failed, failure, failingFlow, marker } = v);
      markerSkipped = v.skipped;
      if (failure && creds) failure = redact(failure, [creds.password]);
      if (marker && creds) marker = redact(marker, [creds.password]);
      // Scrub before upload: a failing step echoes the command it ran, and the
      // report is downloadable from the dashboard.
      if (creds) writeFileSync(report, redact(xml, [creds.password]));
      artifacts.push(await uploadArtifact(report, `${job.job_id}-${serial}-junit.xml`));
    }
    // The flow's own `takeScreenshot` images, then whatever Maestro captured at
    // a failing step under screenshots/. Uploaded whether the flow passed or
    // not: a pass is exactly what the shots are the proof of. Only PNGs leave
    // the host; commands.json beside them holds every typed value.
    if (flows) {
      const up = await uploadFlowShots(maestroOut, `${job.job_id}-${serial}`, uploadArtifact,
        (line) => log(`ui-test on ${serial}: ${line}`));
      artifacts.push(...up.shas);
      if (up.shots || up.failures) {
        log(`ui-test on ${serial}: ${up.shots} screenshot(s)${up.failures ? `, ${up.failures} failure shot(s)` : ""}`);
      }
    }
    rmSync(outDir, { recursive: true, force: true });
    const suiteError = shapeError
      ? `params.network: ${shapeError}`
      : failedToRun
        ? `maestro produced no report: ${runError ?? "it never ran"}`
        : failure ?? undefined;

    // The app's regression flows, after its own. A reproduced crash reopens
    // its finding on the collector and fails this row by name.
    let regs: RegressionResult[] = [];
    if (mineRegs.length) {
      regs = await runRegressions({
        job, target, flows: mineRegs, appId,
        env: creds ? { [creds.emailVar]: creds.account, [creds.passwordVar]: creds.password } : {},
        secrets: creds ? [creds.password] : [],
      });
      passed += regs.filter((r) => r.outcome === "passed").length;
      failed += regs.filter((r) => r.outcome === "reproduced" || r.outcome === "failed").length;
      for (const r of regs) log(`ui-test on ${serial}: regression #${r.finding_id} ${r.outcome}: ${r.detail}`);
    }
    const badRegs = [...regs.filter((r) => r.outcome === "reproduced"), ...regs.filter((r) => r.outcome === "failed")];
    if (!failingFlow && badRegs.length) failingFlow = `regression finding #${badRegs[0].finding_id}`;
    const regressionError = badRegs.length
      ? badRegs.map((r) => `regression #${r.finding_id} ${r.outcome === "reproduced" ? "reproduced (finding reopened)" : "failed"}: ${r.detail}`).join("; ")
      : undefined;
    const error = [suiteError, regressionError].filter(Boolean).join("; ").slice(0, 1000) || undefined;

    if (failed > 0) allOk = false;
    // Nothing on this device passed or failed: every flow that ran stopped on
    // its skip marker. The row says so; the job closes as skipped when every
    // device's row is a skip (src/skip.ts).
    const skippedOnMarker = markerSkipped > 0 && passed === 0 && failed === 0 && marker !== null;
    await postResult({
      job_id: job.job_id, device_id: serial, iter: 0,
      ok: failed === 0,
      test: {
        passed, failed, ...(markerSkipped ? { skipped: markerSkipped } : {}), artifacts,
        ...(failingFlow ? { failing_flow: failingFlow } : {}),
        ...(regs.length ? { regressions: regs } : {}),
      },
      ...(skippedOnMarker ? { skip_marker: marker } : {}),
      ...(error ? { error } : {}),
    });
    log(
      `ui-test on ${serial}: ${passed} passed / ${failed} failed` +
      (markerSkipped ? ` / ${markerSkipped} skipped on marker${marker ? ` (${marker.slice(0, 80)})` : ""}` : "") +
      (shapeError ? ` (network shaping: ${shapeError})` : ""),
    );
  }
  } finally {
    if (installable) discardInstallable(installable);
    if (granted) await releaseLocks(job.job_id);
  }
  await postResult({ job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok: allOk });
}

// Location replay: feed the device a recorded route so a drain run walks the
// same path every night with the real GPS radio on. Simulators take a GPX
// file directly; Android uses the mock-location provider (the app under test
// must allow mock locations in its debug build); real iPhones need the app's
// own debug replay provider (devicectl has no location injection).
async function replayLocation(target: Target, gpxPath: string): Promise<string> {
  if (target.platform === "ios" && target.kind === "simulator") {
    await exec("xcrun", ["simctl", "location", target.id, "start", "--speed=1.4", gpxPath], { timeout: 30_000 });
    return "simctl location (gpx replay)";
  }
  if (target.platform === "android") {
    // Parse trackpoints and push them one at a time via the emulator geo
    // console (emulators) or the mock provider (devices with fleet-runner as
    // mock app). Emulator path here; device path is best-effort.
    const gpx = readFileSync(gpxPath, "utf8");
    const pts = [...gpx.matchAll(/<trkpt[^>]*lat="([-0-9.]+)"[^>]*lon="([-0-9.]+)"/g)].map((m) => [Number(m[1]), Number(m[2])]);
    if (target.id.startsWith("emulator-")) {
      // Fire-and-forget replay: one fix per second, in the background.
      (async () => {
        for (const [lat, lon] of pts) {
          await exec(ADB, ["-s", target.id, "emu", "geo", "fix", String(lon), String(lat)], { timeout: 10_000 }).catch(() => {});
          await new Promise((r) => setTimeout(r, 1000));
        }
      })();
      return `adb emu geo fix (${pts.length} points)`;
    }
    return `no injection path for physical Android; app-side replay required (${pts.length} points parsed)`;
  }
  return "no injection path for physical iOS; app-side replay required";
}

// Drain: unplugged battery-drain curve for an app scenario. Launches the app,
// optionally replays a GPX route, and samples battery + process-alive every
// interval — each sample renews the lease. Result: the drain curve (per-check
// rows), start/end %, and %/hour. Honest about preconditions: refuses when
// the device is charging (a drain test on a charger is meaningless) unless
// params.allow_charging is set for pipeline validation.
async function runDrain(job: Job) {
  const appId = job.params?.app_id as string | undefined;
  if (!appId) throw new Error("drain job needs params.app_id");
  const durationS = Number(job.params?.duration_s ?? 3600);
  const intervalS = Number(job.params?.interval_s ?? 60);
  const gpxSha = job.params?.gpx_sha256 as string | undefined;
  const allowCharging = job.params?.allow_charging === true;
  const platform = job.app?.platform ?? "android";
  const targets = await selectTargets(job, (await listTargets()).filter((t) => t.platform === platform));
  if (targets.length === 0) throw new NoTargetsError(`no ${platform} targets matched this job`);

  let gpxPath: string | undefined;
  if (gpxSha) {
    gpxPath = path.join(mkdtempSync(path.join(os.tmpdir(), "fleet-gpx-")), "route.gpx");
    await fetchArtifact(gpxSha, gpxPath);
  }

  const start = new Map<string, number | null>();
  const eligible: Target[] = [];
  for (const t of targets) {
    if (!(await hasApp(t, appId))) {
      await postResult({ job_id: job.job_id, device_id: t.id, iter: 0, ok: true, error: `skipped: ${appId} not installed` });
      continue;
    }
    // Precondition: not charging. Android reports it via dumpsys; sims never charge.
    if (t.platform === "android" && !allowCharging) {
      const { stdout } = await exec(ADB, ["-s", t.id, "shell", "dumpsys", "battery"], { timeout: 15_000 }).catch(() => ({ stdout: "" }));
      if (/(AC|USB|Wireless) powered: true/.test(stdout)) {
        await postResult({ job_id: job.job_id, device_id: t.id, iter: 0, ok: false, error: "drain precondition failed: device is charging (unplug, or set the pool's power webhook)" });
        continue;
      }
    }
    await launchApp(t, appId).catch(() => {});
    let replay = "none";
    if (gpxPath) replay = await replayLocation(t, gpxPath).catch((e) => `replay failed: ${(e as Error).message}`);
    start.set(t.id, await batteryPct(t));
    log(`drain ${appId} on ${t.id}: start ${start.get(t.id)}% · location: ${replay}`);
    eligible.push(t);
  }
  if (eligible.length === 0) {
    await postResult({ job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok: false, error: "no eligible targets (not installed / charging)" });
    return;
  }

  const t0 = Date.now();
  const deadline = t0 + durationS * 1000;
  let iter = 0;
  const alive = new Map(eligible.map((t) => [t.id, true]));
  let allOk = true;
  // params.network wraps the sampling window rather than the whole job: the app
  // is already up when shaping starts, so `offline-after-<n>s` measures what it
  // is for — an app that loses the network while running — instead of one that
  // never had it. Restored on every exit path, including a throw mid-run.
  //
  // Worth knowing before pointing an offline profile at a drain job: this
  // executor drives the device over adb, and taking a wifi-attached device
  // offline would cut its own control channel. network-shape refuses that case
  // outright rather than stranding the device.
  await withNetworkAll(job, eligible, async () => {
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.min(intervalS * 1000, deadline - Date.now())));
    iter += 1;
    for (const t of eligible) {
      const isAlive = await processAlive(t, appId);
      if (!isAlive) alive.set(t.id, false);
      const battery = await batteryPct(t);
      await postBeacon(job.job_id, t.id, { process_alive: { [appId]: isAlive }, ...(battery !== null ? { battery_pct: battery } : {}) });
      await postResult({ job_id: job.job_id, device_id: t.id, iter, ok: isAlive,
        metrics: { battery_end_pct: battery, ttft_ms: (Date.now() - t0) / 1000 },
        error: isAlive ? undefined : `process ${appId} not running at check ${iter}` });
    }
  }
  if (gpxPath) for (const t of eligible) if (t.platform === "ios" && t.kind === "simulator")
    await exec("xcrun", ["simctl", "location", t.id, "clear"], { timeout: 15_000 }).catch(() => {});

  for (const t of eligible) {
    const s = start.get(t.id); const e = await batteryPct(t);
    const hours = (Date.now() - t0) / 3_600_000;
    const perHour = s !== null && s !== undefined && e !== null && hours > 0 ? (s - e) / hours : null;
    const ok = alive.get(t.id) ?? false;
    if (!ok) allOk = false;
    await postResult({ job_id: job.job_id, device_id: t.id, iter: 0, ok,
      // drain_pct_per_h, not decode_tok_s. This used to ride in the decode slot
      // "for the bench page" — which never worked: both bench queries filter
      // workload = 'benchmark', so a drain row could not appear there. All it
      // achieved was a battery figure stored under a name that means tokens
      // per second. Historical rows still carry it that way and the dashboard
      // reads them back, marked as inferred.
      metrics: { battery_start_pct: s, battery_end_pct: e, drain_pct_per_h: perHour },
      error: ok ? undefined : `${appId} died during the drain run` });
    log(`drain ${appId} on ${t.id}: ${s}% -> ${e}% (${perHour?.toFixed(1) ?? "?"} %/h) ${ok ? "" : "APP DIED"}`);
  }
  });
  await postResult({ job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok: allOk });
}

/**
 * web-test: Playwright against a URL.
 *
 * No device, so no target list and no locks — the "device" on the result row is
 * the browser, because a result row needs a device_id and pretending a phone
 * was involved would be worse than naming what actually ran.
 *
 * Browsers install into the executor's own home directory, so this stays
 * sudo-free like everything else on these machines.
 */
async function runWebTest(job: Job) {
  const url = job.targets?.url;
  if (!url) throw new Error("web-test needs targets.url");
  const spec = (job.suite?.flows as string | undefined) ?? ".";
  const specRoot = path.resolve(WEB_SPECS_DIR);
  const specDir = path.resolve(specRoot, spec);
  // The separator matters: a bare prefix test lets `../web-specs-evil` through,
  // because it really does start with `.../web-specs`.
  if (specDir !== specRoot && !specDir.startsWith(specRoot + path.sep)) {
    throw new Error("suite.flows escapes the specs dir");
  }

  // Only executors with browsers installed can honestly run this. The fleet
  // has them on one machine, so an unpinned web job landing anywhere else must
  // say "this host has no browsers" rather than fail somewhere inside npx --
  // or worse, quietly download a browser onto a 2016 laptop mid-nightly.
  if (process.env.FLEET_WEB !== "1") {
    await postResult({
      job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok: false,
      error: `executor ${NAME} has no browsers; pin web-test with targets.executor`,
    });
    log(`refused web-test ${job.job_id}: no browsers on ${NAME}`);
    return;
  }

  // A site's own suite signs in with the names the job gives it. Resolved
  // here, after the browser check, so a host that cannot run the suite never
  // reads the Keychain for it.
  const creds = job.suite ? await resolveCredentials(job.suite, NAME) : null;

  // Which config projects to run: one name, an array run in sequence, or "all".
  // "all" asks Playwright for the resolved config rather than keeping a copy of
  // the project names here — a copy is how a project added to the config would
  // silently never run in the nightly that exists to run everything.
  const asked = job.params?.browser ?? "chromium";
  const projects = asked === "all"
    ? await listWebProjects()
    : (Array.isArray(asked) ? asked.map(String) : [String(asked)]);
  if (projects.length === 0) throw new Error("params.browser named no projects");

  // Nothing beacons DURING a single project's run, so each one must finish
  // inside the lease or the sweep requeues a job that is still running and a
  // second executor runs the same suite concurrently. Between projects a
  // beacon renews the lease, which is what lets a matrix of N projects run on
  // the same lease one project needs. next-job reports the lease the collector
  // granted. Stop a little short of it so a timing-out run reports its own
  // failure rather than being swept mid-flight and silently re-run by whoever
  // claims it next.
  const timeoutS = leaseBudgetS(job);

  let allOk = true;
  for (const [i, project] of projects.entries()) {
    if (i > 0) await postBeacon(job.job_id, `web:${project}`, {}).catch(() => {});
    const ok = await runWebProject(job, url, specDir, project, timeoutS, creds);
    if (!ok) allOk = false;
  }
  await postResult({ job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok: allOk });
}

/** Every file under dir, named by its path relative to dir. */
function walkFiles(dir: string, rel: string): { file: string; name: string }[] {
  const found: { file: string; name: string }[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) found.push(...walkFiles(abs, r));
    else if (e.isFile()) found.push({ file: abs, name: r });
  }
  return found;
}

/**
 * Whether a file Playwright left behind may go to the artifact store, and
 * under what name. After a signed-in run a trace or video is withheld (it
 * holds the typed password and cannot be scrubbed) and a text file is
 * redacted in place first; see debrisKind.
 */
async function uploadableDebris(f: { file: string; name: string }, creds: WebCreds | null): Promise<string | null> {
  const kind = debrisKind(f.name, creds !== null);
  if (kind === "withhold") {
    log(`withheld ${f.name}: a signed-in run's trace or video holds the password`);
    return null;
  }
  if (kind === "redact" && creds) writeFileSync(f.file, redact(readFileSync(f.file, "utf8"), [creds.password]));
  return f.name.replace(/\//g, "_");
}

/** The project names playwright.config.ts resolves to, via --list. */
async function listWebProjects(): Promise<string[]> {
  const { stdout } = await exec("npx", ["playwright", "test", "--list", "--reporter=json"], {
    cwd: playwrightDir(),
    timeout: 120_000,
    env: { ...process.env, CI: "1" },
    maxBuffer: 64 * 1024 * 1024,
  });
  const report = JSON.parse(stdout.slice(stdout.indexOf("{"))) as {
    config?: { projects?: { name?: string }[] };
  };
  const names = [...new Set((report.config?.projects ?? []).map((p) => p.name ?? "").filter(Boolean))];
  if (names.length === 0) throw new Error("playwright --list reported no projects");
  return names;
}

/** One config project against the URL; posts its own result row. */
async function runWebProject(
  job: Job, url: string, specDir: string, project: string, timeoutS: number, creds: WebCreds | null = null,
): Promise<boolean> {
  const deviceId = `web:${project}`;
  const out = mkdtempSync(path.join(os.tmpdir(), `web-${job.job_id}-${project}-`));

  const args = [
    "playwright", "test", specDir,
    `--project=${project}`,
    "--reporter=json",
    `--output=${out}`,
  ];
  const started = Date.now();
  let passed = 0;
  let failed = 0;
  let ok = false;
  let detail = "";

  try {
    const { stdout } = await exec("npx", args, {
      cwd: playwrightDir(),
      timeout: timeoutS * 1000,
      env: { ...process.env, PLAYWRIGHT_BASE_URL: url, CI: "1", ...webTestSigninEnv(creds) },
    });
    // Playwright's JSON reporter puts the counts in stats; a non-zero exit is
    // a failing suite, not a broken run, so both paths report rather than throw.
    const report = JSON.parse(stdout.slice(stdout.indexOf("{")));
    passed = report.stats?.expected ?? 0;
    failed = (report.stats?.unexpected ?? 0) + (report.stats?.flaky ?? 0);
    ok = failed === 0 && passed > 0;
  } catch (e: unknown) {
    const err = e as { stdout?: string; message?: string };
    try {
      const report = JSON.parse((err.stdout ?? "").slice((err.stdout ?? "").indexOf("{")));
      passed = report.stats?.expected ?? 0;
      failed = (report.stats?.unexpected ?? 0) + (report.stats?.flaky ?? 0);
      detail = report.errors?.[0]?.message ?? "";
    } catch {
      detail = (err.message ?? String(e)).slice(0, 400);
      failed = failed || 1;
    }
  }
  if (creds) detail = redact(detail, [creds.password]);

  // A trace or screenshot is the whole reason a failing web test is
  // debuggable later, so upload whatever Playwright left behind.
  // Playwright puts trace.zip, the failure screenshot and error-context.md in a
  // per-test SUBDIRECTORY, not at the top level. A flat readdir here uploads
  // .last-run.json and silently loses everything that makes a red suite
  // debuggable, so walk the tree and name each file by its relative path.
  const artifacts: string[] = [];
  for (const f of (existsSync(out) ? walkFiles(out, "") : [])) {
    const name = await uploadableDebris(f, creds);
    if (!name) continue;
    // The project is part of the name: two projects failing the same test
    // otherwise upload artifacts under identical names.
    artifacts.push(await uploadArtifact(f.file, `${job.job_id}-${project}-${name}`));
  }

  await postResult({
    job_id: job.job_id, device_id: deviceId, iter: 0,
    ok, test: { passed, failed, artifacts },
    error: ok ? undefined : detail || `${failed} failing`,
  });
  log(`web-test ${url} (${project}): ${passed} passed / ${failed} failed in ${((Date.now() - started) / 1000).toFixed(0)}s`);
  return ok;
}

type ShotsManifest = {
  profiles?: string[];
  threshold_pct?: number;
  freeze_time?: string;
  // How the capture spec signs in (selectors only); see web-signin.ts.
  signin?: unknown;
  pages?: {
    name?: string; path?: string; waitFor?: string; mask?: string[];
    fullPage?: boolean; threshold_pct?: number; settle_ms?: number; signedIn?: boolean;
  }[];
};

/**
 * A profile the matrix captures under. Most are playwright.config.ts project
 * names run via the _shots spec; two are meta-names that expand to real
 * hardware attached to THIS host:
 *
 *   "android-device"  -> one `android:<serial>` profile per fleet-owned
 *                        Android device, real Chrome driven over adb
 *   "ios-sim-safari"  -> one `ios-sim:<name>` profile per booted fleet-owned
 *                        simulator, Safari via simctl
 *
 * Expansion is per-device on purpose: two phones have two screens, so they
 * are two baselines — collapsing them under one profile would diff a Pixel
 * against an S21 and call the hardware difference a regression.
 *
 * `missing` marks a meta-name that expanded to nothing here: the profile the
 * manifest asked for cannot run on this host, and the run must say so rather
 * than quietly shrink. (Split device profiles into their own job pinned to
 * the executor whose shelf holds the hardware.)
 */
type WebProfile = {
  profile: string;
  target?: { kind: "android" | "ios-sim"; id: string };
  missing?: string;
};

async function expandWebProfiles(names: string[], job: Pick<Job, "reservation" | "targets" | "reserved_devices">): Promise<WebProfile[]> {
  const out: WebProfile[] = [];
  let all: Target[] | null = null;
  const targets = async () => (all ??= await listTargets());
  for (const name of names) {
    if (name === "android-device") {
      const owned: Target[] = [];
      for (const t of (await targets()).filter((t) => t.platform === "android")) {
        // A reserved phone is not a browser for the screenshot matrix. Only a
        // device_id pin can release one here: there is no descriptor to judge
        // a match against, and a web-shots job is not the work it is kept for.
        const label = job.reserved_devices?.[t.id];
        if (label && !reservationAllows(job, t.id, label, {})) continue;
        if (await fleetOwnedTarget(t, null)) owned.push(t);
      }
      if (owned.length === 0) out.push({ profile: name, missing: `no fleet-owned Android device attached to ${NAME}` });
      for (const t of owned) out.push({ profile: `android:${t.id}`, target: { kind: "android", id: t.id } });
    } else if (name === "ios-sim-safari") {
      const sims = await simctlDevices();
      const booted = (await targets()).filter((t) => t.platform === "ios" && t.kind === "simulator");
      let any = false;
      for (const t of booted) {
        const nm = simulatorName(t.id, sims);
        if (!fleetOwned(nm)) continue;
        any = true;
        out.push({ profile: `ios-sim:${nm ?? t.id}`, target: { kind: "ios-sim", id: t.id } });
      }
      if (!any) out.push({ profile: name, missing: `no booted fleet-owned simulator on ${NAME}` });
    } else {
      out.push({ profile: name });
    }
  }
  return out;
}

/** Reject after `s` seconds — device captures must not outlive the lease. */
function withTimeout<T>(p: Promise<T>, s: number, what: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} did not finish inside ${s}s`)), s * 1000).unref()),
  ]);
}

// Mirrors the CSS the _shots spec injects; the android path drives a Page
// directly, so it carries its own copy.
const KILL_MOTION_CSS =
  "*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }";

/**
 * Real Chrome on a real (fleet-owned) Android device, via Playwright's
 * android support over adb. Same determinism steps as the _shots spec; the
 * PNGs land in the same layout, so the shared verdict/diff code downstream
 * never knows a phone was involved.
 *
 * Dynamic import: this executor also runs on hosts that will never capture,
 * and they should not pay to load playwright at startup.
 */
async function captureAndroidShots(
  serial: string, manifest: ShotsManifest, url: string, outDir: string,
): Promise<string> {
  const { _android } = await import("playwright");
  const devices = await _android.devices();
  const device = devices.find((d) => d.serial() === serial);
  if (!device) {
    for (const d of devices) await d.close().catch(() => {});
    throw new Error(`playwright's adb sees no device ${serial}`);
  }
  let detail = "";
  try {
    const context = await device.launchBrowser();
    try {
      const page = await context.newPage();
      if (manifest.freeze_time) await page.clock.setFixedTime(new Date(manifest.freeze_time));
      await page.emulateMedia({ reducedMotion: "reduce" });
      for (const p of manifest.pages ?? []) {
        try {
          await page.goto(new URL(p.path!, url).toString(), { waitUntil: "load", timeout: 30_000 });
          if (p.waitFor) await page.locator(p.waitFor).first().waitFor({ timeout: 15_000 });
          await page.addStyleTag({ content: KILL_MOTION_CSS });
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          await page.screenshot({
            path: path.join(outDir, `${p.name}.png`),
            fullPage: p.fullPage ?? true,
            animations: "disabled",
            mask: (p.mask ?? []).map((s) => page.locator(s)),
          });
        } catch (e) {
          // Leave the PNG absent; the per-page row downstream reports it. Keep
          // the first failure as the run's detail — later ones usually echo it.
          if (!detail) detail = (e as Error).message.slice(0, 200);
        }
      }
    } finally {
      await context.close().catch(() => {});
    }
  } finally {
    await device.close().catch(() => {});
    for (const d of devices) if (d !== device) await d.close().catch(() => {});
  }
  return detail;
}

/**
 * Safari on a booted fleet simulator: openurl, settle, screenshot. True
 * WebKit rendering with none of Playwright's control — no waitFor, no masks,
 * no fullPage, and Safari's own chrome is in frame. The status bar is pinned
 * (Apple's own 9:41, full battery) so the clock does not diff against itself
 * nightly; `settle_ms` per page stands in for waitFor.
 *
 * The simulator is shared state, and the capture inherits it: a system dialog
 * another job left up, or a "back to app" breadcrumb from whatever opened
 * Safari last, is in the shot. That is deliberate — dismissing a dialog some
 * suspended XCUITest is waiting on would break THAT job to prettify this one.
 * A polluted shot diffs red, a person sees why on the review grid, and the
 * fix is fleet hygiene, not capture cleverness.
 */
async function captureSimSafariShots(
  udid: string, manifest: ShotsManifest, url: string, outDir: string,
): Promise<string> {
  let detail = "";
  await exec("xcrun", ["simctl", "status_bar", udid, "override",
    "--time", "9:41", "--batteryState", "charged", "--batteryLevel", "100",
    "--wifiBars", "3", "--cellularBars", "4"], { timeout: 30_000 }).catch(() => {});
  try {
    // Cold-start warm-up. The first openurl may LAUNCH Safari, and a shot
    // taken on a per-page settle budget catches it mid-launch — observed as a
    // black screen where the page should be, accepted as a 97%-wrong
    // baseline. Open the first page and give the launch its own budget before
    // any capture; ready-and-idle is what makes the per-page settle honest.
    const first = manifest.pages?.[0];
    if (first) {
      await exec("xcrun", ["simctl", "openurl", udid, new URL(first.path!, url).toString()], { timeout: 30_000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 8000));
    }
    for (const p of manifest.pages ?? []) {
      try {
        await exec("xcrun", ["simctl", "openurl", udid, new URL(p.path!, url).toString()], { timeout: 30_000 });
        await new Promise((r) => setTimeout(r, p.settle_ms ?? 4000));
        await exec("xcrun", ["simctl", "io", udid, "screenshot", path.join(outDir, `${p.name}.png`)], { timeout: 30_000 });
      } catch (e) {
        if (!detail) detail = (e as Error).message.slice(0, 200);
      }
    }
  } finally {
    await exec("xcrun", ["simctl", "status_bar", udid, "clear"], { timeout: 30_000 }).catch(() => {});
  }
  return detail;
}

/**
 * web-shots: the screenshot half of the visual-regression matrix.
 *
 * Captures every page in the suite's shots.json under each requested config
 * project and uploads the PNGs. Capture only — baselines and diffing arrive
 * with the collector's baselines table (Phase 3), so today's rows say "these
 * pixels exist", not "these pixels are right".
 *
 * The actual browser work happens in web-specs/_shots/capture.spec.ts, run as
 * a Playwright test so `--project=` means exactly what it means for web-test.
 * Result shape follows drain: per-page rows at iter 1..N, a per-profile
 * summary at iter 0, and the host row closing the job.
 *
 * Each captured page is diffed against the accepted baseline the collector
 * holds for (suite, page, profile). Diffing happens HERE, on the one host that
 * captures, because a baseline is only comparable to pixels rendered by the
 * same machine — fonts and antialiasing differ across hosts, so moving the
 * capture host invalidates every baseline, and pretending the collector could
 * judge that would hide it. A page with no baseline reports ok with a note:
 * the first capture of a new page must not fail the nightly, but must stay
 * visible until someone accepts it.
 */
async function runWebShots(job: Job) {
  const url = job.targets?.url;
  if (!url) throw new Error("web-shots needs targets.url");
  const spec = job.suite?.flows as string | undefined;
  if (!spec) throw new Error("web-shots needs suite.flows (the web-specs/<site> directory holding shots.json)");
  const specRoot = path.resolve(WEB_SPECS_DIR);
  const specDir = path.resolve(specRoot, spec);
  // Same separator rule as web-test: a bare prefix test lets `../web-specs-evil` through.
  if (specDir !== specRoot && !specDir.startsWith(specRoot + path.sep)) {
    throw new Error("suite.flows escapes the specs dir");
  }
  const manifestPath = path.join(specDir, "shots.json");
  if (!existsSync(manifestPath)) throw new Error(`no shots manifest: ${manifestPath}`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ShotsManifest;
  const pages = manifest.pages ?? [];
  if (pages.length === 0) throw new Error(`${manifestPath} lists no pages`);
  // Page names become file names and artifact names, so they are validated
  // here — before a browser launches — rather than discovered as a half-run
  // matrix when the screenshot path fails to write.
  for (const p of pages) {
    if (!p.name || !/^[a-z0-9][a-z0-9_-]*$/i.test(p.name)) {
      throw new Error(`shots.json page name unusable as a filename: ${JSON.stringify(p.name)}`);
    }
    if (!p.path) throw new Error(`shots.json page '${p.name}' has no path`);
  }
  if (new Set(pages.map((p) => p.name)).size !== pages.length) {
    throw new Error("shots.json page names must be unique — they name the artifacts");
  }

  // Same honesty rule as web-test: only a host with browsers may run this.
  if (process.env.FLEET_WEB !== "1") {
    await postResult({
      job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok: false,
      error: `executor ${NAME} has no browsers; pin web-shots with targets.executor`,
    });
    log(`refused web-shots ${job.job_id}: no browsers on ${NAME}`);
    return;
  }

  // The manifest and the job must agree on signing in before anything runs:
  // an account with nothing to use it captures the signed-out page and
  // passes, which is the vacuous green suite.credentials used to produce here.
  const signinProblem = shotsSigninProblem(manifest, Boolean(job.suite?.credentials?.account));
  if (signinProblem) throw new Error(signinProblem);
  const creds = manifest.signin && job.suite ? await resolveCredentials(job.suite, NAME) : null;

  // The job may override the manifest's profiles; same forms as web-test.
  const asked = job.params?.browser ?? manifest.profiles ?? "chromium";
  const profiles = asked === "all"
    ? await listWebProjects()
    : (Array.isArray(asked) ? asked.map(String) : [String(asked)]);
  if (profiles.length === 0) throw new Error("no profiles: params.browser and shots.json both named none");

  // The accepted truth for this suite, keyed page|profile. Fetched once per
  // job, not per profile: every profile in one run diffs against the same
  // accepted set even if someone clicks accept mid-run.
  const suite = path.relative(specRoot, specDir) || ".";
  const baselines = new Map<string, string>();
  {
    const res = await fetch(`${BASE}/api/visual/baselines?suite=${encodeURIComponent(suite)}`);
    if (!res.ok) throw new Error(`baselines fetch -> ${res.status}`);
    const body = (await res.json()) as { baselines: { page: string; profile: string; sha256: string }[] };
    for (const b of body.baselines) baselines.set(`${b.page}|${b.profile}`, b.sha256);
  }

  // Same per-profile lease budget as web-test, renewed by a beacon between
  // profiles: the lease budgets one profile's capture, not the whole matrix.
  const timeoutS = leaseBudgetS(job);

  const expanded = await expandWebProfiles(profiles, job);

  // Device-backed captures drive hardware the device-executor also hands work
  // to, so they hold collector locks for the whole run — a benchmark starting
  // mid-capture would pollute both jobs' results.
  const deviceIds = expanded.filter((e) => e.target).map((e) => e.target!.id);
  const granted = deviceIds.length > 0 ? await acquireLocks(job.job_id, deviceIds) : null;

  let allOk = true;
  try {
  for (const [i, entry] of expanded.entries()) {
    const profile = entry.profile;
    if (i > 0) await postBeacon(job.job_id, `web:${profile}`, {}).catch(() => {});
    // A meta-profile that found no hardware here: fail its slot plainly.
    if (entry.missing) {
      allOk = false;
      await postResult({
        job_id: job.job_id, device_id: `web:${profile}`, iter: 0, ok: false,
        test: { passed: 0, failed: pages.length, artifacts: [] },
        error: `${entry.missing}; pin device captures to the executor whose shelf holds them`,
      });
      log(`web-shots ${url} (${profile}): ${entry.missing}`);
      continue;
    }
    // Real phones are driven over adb and simctl, which have no sign-in
    // step: fail the slot plainly rather than capture it signed out.
    if (entry.target && creds) {
      allOk = false;
      await postResult({
        job_id: job.job_id, device_id: `web:${profile}`, iter: 0, ok: false,
        test: { passed: 0, failed: pages.length, artifacts: [] },
        error: "signed-in captures run on browser profiles only; this device profile cannot sign in",
      });
      log(`web-shots ${url} (${profile}): refused, signed-in shots are browser-only`);
      continue;
    }
    // Locked hardware is skipped, not failed — the precedent every other
    // host-driven workload sets.
    if (entry.target && granted && !granted.has(entry.target.id)) {
      await postResult({
        job_id: job.job_id, device_id: `web:${profile}`, iter: 0, ok: true,
        test: { passed: 0, failed: 0, artifacts: [] },
        error: "skipped: device locked by another job",
      });
      log(`web-shots ${url} (${profile}): skipped (locked)`);
      continue;
    }
    const outDir = mkdtempSync(path.join(os.tmpdir(), `shots-${job.job_id}-${profile.replace(/[^a-zA-Z0-9_-]/g, "_")}-`));
    const testResults = path.join(outDir, "test-results");
    const started = Date.now();
    let detail = "";
    try {
      // Device captures honour params.network: shaping is applied around the
      // capture and restored after it, including when the capture throws. A
      // profile the target cannot take throws out of here into the catch below,
      // so the profile's failure is what the pages report — not a clean-looking
      // capture taken under conditions nobody asked for.
      if (entry.target?.kind === "android") {
        const t: Target = { id: entry.target.id, platform: "android", kind: "device" };
        detail = await withNetwork(job, t, () => withTimeout(
          captureAndroidShots(t.id, manifest, url, outDir), timeoutS, `android capture on ${t.id}`));
      } else if (entry.target?.kind === "ios-sim") {
        const t: Target = { id: entry.target.id, platform: "ios", kind: "simulator" };
        detail = await withNetwork(job, t, () => withTimeout(
          captureSimSafariShots(t.id, manifest, url, outDir), timeoutS, `simulator capture on ${t.id}`));
      } else {
        await exec(
          "npx",
          ["playwright", "test", path.join(specRoot, "_shots"),
           `--project=${profile}`, "--reporter=json", `--output=${testResults}`],
          {
            cwd: playwrightDir(),
            timeout: timeoutS * 1000,
            env: {
              ...process.env, CI: "1", PLAYWRIGHT_BASE_URL: url,
              SHOTS_MANIFEST: manifestPath, SHOTS_OUT: outDir,
              ...shotsSigninEnv(creds),
            },
            maxBuffer: 64 * 1024 * 1024,
          },
        );
      }
    } catch (e: unknown) {
      // A non-zero exit is some pages failing to capture; the per-page rows
      // below say which. Keep the message for pages with nothing better.
      detail = ((e as Error).message ?? String(e)).slice(0, 300);
      if (creds) detail = redact(detail, [creds.password]);
    }

    // Per-page verdict: captured, and within threshold of the accepted
    // baseline. The metric is a named field — diff_pct — never laundered
    // through a slot that means something else.
    let captured = 0;
    let diverged = 0;
    const shas: string[] = [];
    for (const [pi, p] of pages.entries()) {
      const file = path.join(outDir, `${p.name}.png`);
      const capturedOk = existsSync(file);
      let ok = capturedOk;
      let diffPct: number | undefined;
      let note: string | undefined;
      let sha: string | undefined;
      let diffSha: string | undefined;
      const rowArtifacts: string[] = [];
      if (capturedOk) {
        sha = await uploadArtifact(file, `${job.job_id}-${profile}-${p.name}.png`);
        rowArtifacts.push(sha);
        shas.push(sha);
        captured++;
        const baseline = baselines.get(`${p.name}|${profile}`);
        const threshold = Number(p.threshold_pct ?? manifest.threshold_pct ?? 0.1);
        if (!baseline) {
          // Visible, not failing: a new page's first capture is not a
          // regression, but it stays flagged until someone accepts it.
          note = "new: no baseline — accept this shot to start diffing";
        } else if (baseline === sha) {
          diffPct = 0; // identical bytes; nothing to decode
        } else {
          try {
            const diffFile = path.join(outDir, `${p.name}-diff.png`);
            const d = await diffShot(file, baseline, diffFile);
            diffPct = d.diffPct;
            if (diffPct > threshold) {
              ok = false;
              diverged++;
              note = d.note ?? `${diffPct.toFixed(2)}% of pixels differ (threshold ${threshold}%)`;
              // The diff image only when it matters: a within-threshold pair
              // has nothing worth a person's look, and the store is forever.
              if (d.wroteDiff) {
                diffSha = await uploadArtifact(diffFile, `${job.job_id}-${profile}-${p.name}-diff.png`);
                rowArtifacts.push(diffSha);
              }
            }
          } catch (e) {
            // A baseline the store cannot produce is an operational problem,
            // not a visual regression — but it must fail, loudly, because a
            // page that cannot be judged is not a page that passed.
            ok = false;
            diverged++;
            note = `baseline ${baseline.slice(0, 12)}… unreadable: ${(e as Error).message.slice(0, 200)}`;
          }
        }
      } else {
        note = `no screenshot for page '${p.name}'${detail ? `: ${detail}` : ""}`;
      }
      await postResult({
        job_id: job.job_id, device_id: `web:${profile}`, iter: pi + 1, ok,
        ...(diffPct !== undefined ? { metrics: { diff_pct: Number(diffPct.toFixed(4)) } } : {}),
        test: { passed: ok ? 1 : 0, failed: ok ? 0 : 1, artifacts: rowArtifacts },
        // The structured identity of this cell of the matrix. The dashboard
        // grid is assembled from these, never parsed out of iter order or the
        // note text — iter maps to manifest order, and manifests change.
        shot: {
          suite, page: p.name, profile,
          ...(sha ? { sha256: sha } : {}),
          ...(diffSha ? { diff_sha256: diffSha } : {}),
        },
        error: note,
      });
    }

    // A capture that missed pages left traces/screenshots explaining why;
    // upload them onto the profile summary so a red matrix is debuggable.
    const debris: string[] = [];
    if (captured < pages.length && existsSync(testResults)) {
      for (const f of walkFiles(testResults, "")) {
        const name = await uploadableDebris(f, creds);
        if (name) debris.push(await uploadArtifact(f.file, `${job.job_id}-${profile}-debris-${name}`));
      }
    }

    const missed = pages.length - captured;
    const ok = missed === 0 && diverged === 0;
    if (!ok) allOk = false;
    const problems = [
      ...(missed > 0 ? [`${missed} of ${pages.length} pages not captured`] : []),
      ...(diverged > 0 ? [`${diverged} page(s) diverged from baseline`] : []),
    ].join("; ");
    await postResult({
      job_id: job.job_id, device_id: `web:${profile}`, iter: 0, ok,
      test: { passed: pages.length - missed - diverged, failed: missed + diverged, artifacts: [...shas, ...debris] },
      error: ok ? undefined : problems,
    });
    log(
      `web-shots ${url} (${profile}): ${captured}/${pages.length} pages` +
      (diverged ? `, ${diverged} diverged` : "") +
      ` in ${((Date.now() - started) / 1000).toFixed(0)}s`,
    );
  }
  } finally {
    if (granted) await releaseLocks(job.job_id);
  }
  await postResult({ job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok: allOk });
}

/**
 * How far the captured pixels drifted from the baseline, as a percent of the
 * pixel grid, writing a visual diff image when any pixel drifted.
 *
 * A size change short-circuits to 100%: pixelmatch cannot compare mismatched
 * grids, and a page whose full-page height changed has materially changed
 * however its overlapping pixels look. Antialiasing differences are ignored
 * (pixelmatch's default) — they are the noise floor of same-host rendering.
 */
async function diffShot(
  currentFile: string, baselineSha: string, diffFile: string,
): Promise<{ diffPct: number; note?: string; wroteDiff: boolean }> {
  const baseFile = path.join(mkdtempSync(path.join(os.tmpdir(), "fleet-base-")), "baseline.png");
  await fetchArtifact(baselineSha, baseFile);
  const cur = PNG.sync.read(readFileSync(currentFile));
  const base = PNG.sync.read(readFileSync(baseFile));
  if (cur.width !== base.width || cur.height !== base.height) {
    return {
      diffPct: 100,
      note: `size changed: ${base.width}x${base.height} -> ${cur.width}x${cur.height}`,
      wroteDiff: false,
    };
  }
  const diff = new PNG({ width: cur.width, height: cur.height });
  const mismatched = pixelmatch(base.data, cur.data, diff.data, cur.width, cur.height, { threshold: 0.1 });
  if (mismatched > 0) writeFileSync(diffFile, PNG.sync.write(diff));
  return { diffPct: (mismatched / (cur.width * cur.height)) * 100, wroteDiff: mismatched > 0 };
}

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
 * handlers that still live in this file. The fallback is not a transitional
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
