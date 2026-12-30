/** The `ui-test` workload: an app's Maestro flows or its own XCUITest suite. */
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  NAME, NoTargetsError, postResult, log, exec, uploadArtifact, fetchArtifact,
} from "../fleet-client.js";
import { countXcodebuildTests, xcodebuildDiagnostics } from "../xcparse.js";
import { reportVerdict, parseJunit } from "../junit.js";
import { compileSkipMarker } from "../skip.js";
import { execFailureReason } from "../result-reason.js";
import { driverNamed } from "../drivers/index.js";
import { redact } from "../secrets.js";
import { withNetwork } from "../network-shape.js";
import { hasApp, ensureAwake } from "../workloads/device.js";
import { FLOWS_DIR, MAESTRO, MAESTRO_OUTPUT_FLAG, uploadFlowShots } from "../workloads/flows.js";
import { prepareInstallable, discardInstallable } from "../workloads/install/index.js";
import {
  regressionApp, type RegressionFlow, fetchRegressions, type RegressionResult, runRegressions,
} from "../workloads/regressions.js";
import { selectTargets, listTargets, acquireLocks, releaseLocks } from "../attached.js";
import { IOS_PROJECT } from "./capture.js";
import type { Job } from "../executor.js";
import { resolveCredentials } from "./credentials.js";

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

export async function runUiTest(job: Job) {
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
