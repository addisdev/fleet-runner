/** The `web-shots` workload: a page in several browsers and sizes, compared with the last run. */
import { existsSync, readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import {
  NAME, exec, postResult, log, BASE, leaseBudgetS, postBeacon, uploadArtifact, fetchArtifact,
} from "../fleet-client.js";
import { playwrightDir } from "../browser.js";
import { simulatorName, fleetOwned } from "../targets.js";
import { reservationAllows } from "../reserved.js";
import { redact } from "../secrets.js";
import { shotsSigninProblem, shotsSigninEnv } from "../web-signin.js";
import { withNetwork } from "../network-shape.js";
import type { Target } from "../workloads/types.js";
import { listTargets, fleetOwnedTarget, simctlDevices, acquireLocks, releaseLocks } from "../attached.js";
import type { Job } from "../executor.js";
import { resolveCredentials } from "../host/credentials.js";
import { WEB_SPECS_DIR, listWebProjects, walkFiles, uploadableDebris } from "./web-test.js";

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
export async function runWebShots(job: Job) {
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
