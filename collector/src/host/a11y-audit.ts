/** The `a11y-audit` workload: read each screen's accessibility tree and say what is wrong. */
import { existsSync, mkdtempSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { exec, NAME, NoTargetsError, postResult, log, postBeacon, leaseBudgetS } from "../fleet-client.js";
import { unmanageableReason, withState } from "../device-state.js";
import type { SheetShot } from "../contact-sheet.js";
import { parseVariantList, type DisplayPlatform, planVariant } from "../display-settings.js";
import {
  type A11yNode, type A11yGeometry, parseUiautomatorDump, parseMaestroHierarchy,
  parseXcuiDebugDescription, a11yFindings,
} from "../a11y-tree.js";
import { type Finding, countBySeverity, uploadReport } from "../web/shared.js";
import { ADB, hasApp } from "../workloads/device.js";
import { MAESTRO, resolveFlow, runFlow } from "../workloads/flows.js";
import type { Target } from "../workloads/types.js";
import { listTargets, selectTargets, acquireLocks, releaseLocks } from "../attached.js";
import type { Job } from "../executor.js";
import {
  safeName, IOS_PROJECT, androidSdkLevel, androidDensityDpi, relaunchApp, sleep, takeScreenshot,
  bundleShots,
} from "./capture.js";

// ---------------------------------------------------------------------------
// a11y-audit
// ---------------------------------------------------------------------------

/** One point in a flow at which the tree is dumped and the screen captured. */
type A11yStep = { name: string; flow?: string };

function parseA11ySteps(params: Record<string, unknown> | undefined): A11yStep[] {
  const raw = params?.steps;
  if (Array.isArray(raw)) {
    const steps = raw.map((s) => {
      const file = String(s);
      return { name: safeName(path.basename(file).replace(/\.[^.]+$/, "")), flow: file };
    });
    if (steps.length === 0) throw new Error("params.steps is empty; there is nothing to audit");
    return steps;
  }
  if (typeof params?.flow === "string") {
    return [{ name: safeName(path.basename(params.flow).replace(/\.[^.]+$/, "")), flow: params.flow }];
  }
  // No flow at all: the launch screen is still worth auditing, and saying so is
  // better than requiring ceremony for the common first use.
  return [{ name: "launch" }];
}

/**
 * The accessibility tree for whatever is on screen, and what its bounds mean.
 *
 * Android reads its own dump. A simulator is read through Maestro, which drives
 * XCUITest underneath and is the only route to an iOS tree that does not
 * require building a test bundle -- so its absence is reported as the missing
 * tool it is, with the alternative named, rather than as an empty tree.
 */
async function dumpA11yTree(
  t: Target, density: number | null,
): Promise<{ nodes: A11yNode[]; geometry: A11yGeometry; source: string }> {
  if (t.platform === "android") {
    const remote = "/sdcard/fleet-a11y.xml";
    await exec(ADB, ["-s", t.id, "shell", "uiautomator", "dump", remote], { timeout: 90_000 });
    const { stdout } = await exec(ADB, ["-s", t.id, "shell", "cat", remote],
      { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
    await exec(ADB, ["-s", t.id, "shell", "rm", "-f", remote], { timeout: 15_000 }).catch(() => {});
    const parsed = parseUiautomatorDump(stdout);
    if (parsed.problem) throw new Error(`uiautomator dump: ${parsed.problem}`);
    return {
      nodes: parsed.nodes,
      // Pixels, and only convertible when the density is known. Passing
      // "unknown" is what makes the size check skip itself and say so, instead
      // of comparing a pixel count to a point guideline.
      geometry: density !== null ? { unit: "pixels", densityDpi: density } : { unit: "unknown" },
      source: "uiautomator dump",
    };
  }
  if (!existsSync(MAESTRO)) {
    throw new Error(
      `no accessibility-tree source for the iOS target ${t.id}: Maestro is not installed on ${NAME} ` +
      `(looked for ${MAESTRO}), and the other route is an XCUITest helper printing ` +
      "XCUIApplication().debugDescription, which the FleetRunner bundle does not print yet " +
      "(the parser for it is parseXcuiDebugDescription in src/a11y-tree.ts)",
    );
  }
  const { stdout } = await exec(MAESTRO, ["--device", t.id, "hierarchy"],
    { timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
  const parsed = parseMaestroHierarchy(stdout);
  if (parsed.problem) throw new Error(`maestro hierarchy: ${parsed.problem}`);
  // Maestro's iOS driver reports XCUITest frames, which are already points.
  return { nodes: parsed.nodes, geometry: { unit: "points" }, source: "maestro hierarchy" };
}

/**
 * The XCUITest route to an iOS tree: run the generic bundle with
 * TEST_RUNNER_FLEET_A11Y_DUMP=1 and read the dump out of the log.
 *
 * Selected with `params.tree_source: "xcuitest"`. It is one dump per device,
 * not one per step -- an xcodebuild run per step of a flow is not a thing that
 * can happen inside a lease -- so it audits the app's launch screen only, which
 * the run says on the row.
 *
 * The helper is FleetSmokeUITests.testSmoke in runner-ios: with the flag set
 * it launches the app and prints its debugDescription between the markers. When
 * the markers are missing the run says why it thinks so, with the end of
 * xcodebuild's output, because the alternative is a job that quietly audits
 * nothing on every simulator in the fleet.
 */
async function xcuitestA11yTree(t: Target, appId: string, timeoutS: number): Promise<A11yNode[]> {
  let out = "";
  try {
    const { stdout } = await exec(
      "xcodebuild",
      ["test", "-project", IOS_PROJECT, "-scheme", "FleetRunner",
       "-destination", `platform=${t.kind === "simulator" ? "iOS Simulator" : "iOS"},id=${t.id}`,
       "-only-testing:FleetRunnerUITests"],
      {
        timeout: timeoutS * 1000,
        env: { ...process.env, TEST_RUNNER_FLEET_APP_ID: appId, TEST_RUNNER_FLEET_A11Y_DUMP: "1" },
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    out = stdout;
  } catch (e) {
    out = (e as { stdout?: string }).stdout ?? "";
  }
  const m = /FLEET-A11Y-DUMP-BEGIN\r?\n([\s\S]*?)\r?\nFLEET-A11Y-DUMP-END/.exec(out);
  if (!m) {
    // The helper exists (FleetSmokeUITests prints the dump when
    // TEST_RUNNER_FLEET_A11Y_DUMP=1), so no markers means the test never got
    // that far: the bundle did not build, the runner did not start, or the app
    // did not launch. xcodebuild's last lines are what says which.
    const tail = out.split("\n").filter((l) => l.trim()).slice(-8).join(" | ").slice(-800);
    throw new Error(
      "the FleetRunner test bundle printed no accessibility dump (FLEET-A11Y-DUMP-BEGIN/END). Its smoke test " +
      `prints one after launching ${appId}, so the run stopped before that: a build failure, a runner that ` +
      `did not start, or an app that would not launch. ${tail ? `xcodebuild ended: ${tail}` : "xcodebuild printed nothing"}`,
    );
  }
  const parsed = parseXcuiDebugDescription(m[1]);
  if (parsed.problem) throw new Error(`XCUITest dump: ${parsed.problem}`);
  return parsed.nodes;
}

/**
 * a11y-audit: what a screen reader gets, and what the screen looks like to
 * somebody who has turned the accessibility settings up.
 *
 * Per step of the flow: the tree is dumped once, under baseline settings, and
 * checked for unlabelled tappables (error) and touch targets under the minimum
 * (warning, and only where the bounds can honestly be converted to points).
 * Then the same steps are walked again under each display condition and
 * screenshotted, so the bundle's contact sheet puts baseline, largest text,
 * bold text and dark mode side by side for each screen.
 *
 * Counts come out as issues_error / issues_warn, the same two fields web-audit
 * populates and the same severity rule: error fails the run, warn is recorded
 * and does not.
 *
 * Every display setting is journalled before it is written, verified after, and
 * restored in a finally -- with the startup sweep behind that. A phone left at
 * 2x text in dark mode is not obviously broken, which is exactly why nothing
 * would report it.
 */
export async function runA11yAudit(job: Job) {
  const appId = (job.params?.app_id as string | undefined) ?? job.suite?.app_id;
  if (!appId) throw new Error("a11y-audit needs params.app_id");
  const steps = parseA11ySteps(job.params);
  const variants = parseVariantList(job.params?.variants);
  const minTargetPt = Number(job.params?.min_target_pt ?? 44);
  const settleMs = Number(job.params?.settle_ms ?? 4000);
  const fontScale = job.params?.font_scale !== undefined ? String(job.params.font_scale) : undefined;
  const treeSource = job.params?.tree_source === "xcuitest" ? "xcuitest" : "auto";
  const platform = job.app?.platform;
  const attached = (await listTargets()).filter((t) => !platform || t.platform === platform);
  const targets = await selectTargets(job, attached);
  if (targets.length === 0) throw new NoTargetsError("no targets matched this job");

  // Resolved before anything runs, so a mistyped step fails the job with one
  // message rather than half a matrix.
  const stepFlows = new Map<string, string>();
  for (const s of steps) if (s.flow) stepFlows.set(s.name, resolveFlow(s.flow));

  const bundle = path.join(mkdtempSync(path.join(os.tmpdir(), "fleet-a11y-")), "a11y-audit");
  mkdirSync(bundle, { recursive: true });
  const sheet: SheetShot[] = [];
  const report: Record<string, unknown> = { app_id: appId, devices: {} };
  const devices = report.devices as Record<string, unknown>;

  const granted = job.targets?.exclusive
    ? await acquireLocks(job.job_id, targets.map((t) => t.id))
    : null;

  let allOk = true;
  let totalShots = 0;
  try {
    for (const target of targets) {
      if (granted && !granted.has(target.id)) {
        await postResult({ job_id: job.job_id, device_id: target.id, iter: 0, ok: true, error: "skipped: device locked by another job" });
        continue;
      }
      const cannot = unmanageableReason(target);
      if (cannot) {
        allOk = false;
        await postResult({ job_id: job.job_id, device_id: target.id, iter: 0, ok: false, error: cannot });
        log(`a11y-audit on ${target.id}: refused -- ${cannot}`);
        continue;
      }
      if (!(await hasApp(target, appId))) {
        await postResult({ job_id: job.job_id, device_id: target.id, iter: 0, ok: true, error: `skipped: ${appId} not installed` });
        continue;
      }

      const dPlatform: DisplayPlatform = target.platform === "android" ? "android" : "ios-sim";
      const sdk = target.platform === "android" ? await androidSdkLevel(target) : null;
      const density = target.platform === "android" ? await androidDensityDpi(target) : null;
      const deviceDir = safeName(target.id);
      const findings: Finding[] = [];
      const treeNotes: string[] = [];
      let deviceShots = 0;
      let deviceOk = true;
      let iter = 0;

      for (const vid of variants) {
        const plan = planVariant(vid, dPlatform, { sdk, fontScale });
        iter += 1;
        await postBeacon(job.job_id, target.id, {}).catch(() => {});

        if (plan.unreachable) {
          // A condition this platform cannot produce is a failed row naming the
          // limitation. Skipping it silently would leave a bundle whose columns
          // look complete and whose bold-text column is ordinary weight.
          deviceOk = false;
          allOk = false;
          for (const s of steps) {
            sheet.push({ column: plan.label, device: target.id, shot: s.name, file: null, note: plan.unreachable });
          }
          await postResult({
            job_id: job.job_id, device_id: target.id, iter, ok: false,
            error: `${plan.label}: ${plan.unreachable}`,
          });
          log(`a11y-audit on ${target.id}: ${plan.label} unreachable -- ${plan.unreachable}`);
          continue;
        }

        let variantError: string | undefined;
        let variantShots = 0;
        try {
          await withState(target, "display", plan.settings, async () => {
            await relaunchApp(target, appId);
            await sleep(settleMs);
            for (const s of steps) {
              const flow = stepFlows.get(s.name);
              if (flow) {
                const e = await runFlow(target, flow, mkdtempSync(path.join(os.tmpdir(), "fleet-step-")),
                  { APP_ID: appId }, leaseBudgetS(job) * 1000);
                if (e && !variantError) variantError = `step ${s.name}: ${e.slice(-200)}`;
              }
              await sleep(1000);

              const rel = `${plan.label}/${deviceDir}/${s.name}.png`;
              try {
                await takeScreenshot(target, path.join(bundle, rel));
                variantShots += 1;
                deviceShots += 1;
                totalShots += 1;
                sheet.push({ column: plan.label, device: target.id, shot: s.name, file: rel });
              } catch (e) {
                sheet.push({ column: plan.label, device: target.id, shot: s.name, file: null, note: (e as Error).message.slice(0, 200) });
                if (!variantError) variantError = (e as Error).message.slice(0, 200);
              }

              // The tree is read once, under the baseline: the checks are about
              // labels and geometry, and re-running them per condition would
              // multiply every finding by four without learning anything.
              if (vid !== "baseline") continue;
              try {
                if (treeSource === "xcuitest" && target.platform === "ios") {
                  const nodes = await xcuitestA11yTree(target, appId, leaseBudgetS(job));
                  findings.push(...a11yFindings(nodes, { unit: "points" }, { step: s.name, minTargetPt }));
                  treeNotes.push(`${s.name}: XCUITest debugDescription (launch screen only)`);
                } else {
                  const tree = await dumpA11yTree(target, density);
                  findings.push(...a11yFindings(tree.nodes, tree.geometry, { step: s.name, minTargetPt }));
                  treeNotes.push(`${s.name}: ${tree.nodes.length} elements via ${tree.source}`);
                }
              } catch (e) {
                // A step whose tree could not be read is an ERROR finding, not a
                // silent gap: a screen nobody could inspect is not a screen that
                // passed.
                findings.push({
                  severity: "error", check: "a11y-tree", page: s.name,
                  detail: (e as Error).message.slice(0, 300),
                });
              }
            }
          });
        } catch (e) {
          variantError = (e as Error).message.slice(0, 400);
        }

        // Shots CAPTURED, not steps asked for: a condition that produced two
        // of four screens must not report four.
        const ok = !variantError && variantShots === steps.length;
        if (!ok) { deviceOk = false; allOk = false; }
        await postResult({
          job_id: job.job_id, device_id: target.id, iter, ok,
          metrics: { shots: variantShots },
          error: variantError
            ? `${plan.label}: ${variantError}`
            : ok ? undefined : `${plan.label}: captured ${variantShots} of ${steps.length} screens`,
        });
        log(`a11y-audit ${appId} on ${target.id}: ${plan.label} — ${variantShots}/${steps.length} screens${variantError ? ` -- ${variantError.slice(0, 140)}` : ""}`);
      }

      const totals = countBySeverity(findings);
      if (totals.issues_error > 0) { deviceOk = false; allOk = false; }
      devices[target.id] = {
        platform: target.platform, kind: target.kind, sdk, density_dpi: density,
        min_target_pt: minTargetPt, trees: treeNotes, findings,
        ...totals,
      };
      const firstError = findings.find((f) => f.severity === "error");
      await postResult({
        job_id: job.job_id, device_id: target.id, iter: 0, ok: deviceOk,
        metrics: { ...totals, shots: deviceShots },
        error: deviceOk
          ? undefined
          : firstError
            ? `${totals.issues_error} error(s), e.g. ${firstError.check} on ${firstError.page}: ${firstError.detail.slice(0, 140)}`
            : "one or more display conditions could not be captured",
      });
      log(`a11y-audit ${appId} on ${target.id}: ${totals.issues_error} error(s) / ${totals.issues_warn} warning(s), ${deviceShots} shot(s)`);
    }
  } finally {
    if (granted) await releaseLocks(job.job_id);
  }

  const reportSha = await uploadReport(`${job.job_id}-a11y-report.json`, report);
  const zipSha = await bundleShots(
    bundle, `a11y-audit · ${appId}`, sheet, `${job.job_id}-a11y-shots.zip`, { columnNoun: "condition" },
  );
  await postResult({
    job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok: allOk,
    metrics: { shots: totalShots },
    artifacts: [reportSha, ...(zipSha ? [zipSha] : [])],
    error: zipSha ? undefined : "no screenshot was captured, so there is no bundle (the findings report is still attached)",
  });
}
