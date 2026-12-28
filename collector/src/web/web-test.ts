/** The `web-test` workload: a site's own Playwright suite, run on this host. */
import { readdirSync, writeFileSync, readFileSync, mkdtempSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { postResult, NAME, log, leaseBudgetS, postBeacon, exec, uploadArtifact } from "../fleet-client.js";
import { playwrightDir } from "../browser.js";
import { redact } from "../secrets.js";
import { type WebCreds, debrisKind, webTestSigninEnv } from "../web-signin.js";
import type { Job } from "../executor.js";
import { resolveCredentials } from "../host/credentials.js";

// The generic XCUITest bundle lives in the iOS runner repo; one scheme tests
// any app via TEST_RUNNER_-passed env (FLEET_APP_ID / FLEET_ASSERTS).
export const WEB_SPECS_DIR = process.env.FLEET_WEB_SPECS_DIR ?? path.resolve("examples/web-specs");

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
export async function runWebTest(job: Job) {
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
export function walkFiles(dir: string, rel: string): { file: string; name: string }[] {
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
export async function uploadableDebris(f: { file: string; name: string }, creds: WebCreds | null): Promise<string | null> {
  const kind = debrisKind(f.name, creds !== null);
  if (kind === "withhold") {
    log(`withheld ${f.name}: a signed-in run's trace or video holds the password`);
    return null;
  }
  if (kind === "redact" && creds) writeFileSync(f.file, redact(readFileSync(f.file, "utf8"), [creds.password]));
  return f.name.replace(/\//g, "_");
}

/** The project names playwright.config.ts resolves to, via --list. */
export async function listWebProjects(): Promise<string[]> {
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
