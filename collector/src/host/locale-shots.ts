/** The `locale-shots` workload: the same screens in every language and text size asked for. */
import { mkdtempSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { NoTargetsError, log, postResult, postBeacon, leaseBudgetS, NAME } from "../fleet-client.js";
import { type SettingName, unmanageableReason, withState } from "../device-state.js";
import { type Locale, appleLocaleOf, parseLocaleList, coversRtl, localeDirName } from "../locale.js";
import type { SheetShot } from "../contact-sheet.js";
import { hasApp, ensureAwake } from "../workloads/device.js";
import { resolveFlow, runFlow } from "../workloads/flows.js";
import type { Target } from "../workloads/types.js";
import { listTargets, selectTargets, acquireLocks, releaseLocks } from "../attached.js";
import type { Job } from "../executor.js";
import { safeName, relaunchApp, sleep, takeScreenshot, shotsIn, sha256File, bundleShots } from "./capture.js";

// ---------------------------------------------------------------------------
// locale-shots
// ---------------------------------------------------------------------------

/** What one locale means to one target, in settings this executor can undo. */
function localeSettings(t: Target, l: Locale): Partial<Record<SettingName, string>> {
  if (t.platform === "android") return { "android:system.system_locales": l.tag };
  return { "ios:defaults.AppleLanguages": l.tag, "ios:defaults.AppleLocale": appleLocaleOf(l) };
}

/**
 * locale-shots: the same screens, captured under every locale the job names.
 *
 * How the locale is applied, and what each path is worth:
 *
 *   Android           -- `settings put system system_locales <tag>` and a
 *                        force-stop-then-launch, because a process reads the
 *                        configuration once at start. Verified by reading the
 *                        setting back.
 *   iOS simulator     -- `defaults write -g AppleLanguages` inside the
 *                        simulator, verified by reading it back, AND
 *                        `-AppleLanguages (<tag>)` as launch arguments. The
 *                        launch arguments are the belt: they reach the app's
 *                        own NSUserDefaults directly, which is the mechanism
 *                        that cannot be defeated by a preferences daemon that
 *                        has not noticed the write yet.
 *   physical iPhone   -- REFUSED. Nothing sets a device's language from this
 *                        host, and there is no screenshot path either. See
 *                        unmanageableReason; the row says so by name.
 *
 * Two honesty checks, because "the setting took" and "the app is in that
 * language" are different claims and only the second one matters:
 *
 *   - every change is journalled before it is made and restored in a finally,
 *     with a startup sweep behind that. A phone left in Arabic is a phone
 *     somebody has to fix by hand, and it does not look broken until they do.
 *   - if two or more locales produce byte-identical screenshot sets, the run
 *     fails that device by name. That is what an app whose locale never
 *     actually changed looks like, and it is otherwise indistinguishable from
 *     a complete, correct run -- a full bundle, one folder per locale, every
 *     folder in English.
 */
export async function runLocaleShots(job: Job) {
  const appId = (job.params?.app_id as string | undefined) ?? job.suite?.app_id;
  if (!appId) throw new Error("locale-shots needs params.app_id");
  const locales = parseLocaleList(job.params?.locales);
  const flowName = job.params?.flow as string | undefined;
  const flow = flowName ? resolveFlow(flowName) : null;
  const settleMs = Number(job.params?.settle_ms ?? 5000);
  const platform = job.app?.platform;
  const attached = (await listTargets()).filter((t) => !platform || t.platform === platform);
  const targets = await selectTargets(job, attached);
  if (targets.length === 0) throw new NoTargetsError("no targets matched this job");

  if (!coversRtl(locales)) {
    // Not a failure -- the job may deliberately cover only LTR markets -- but
    // it is the one thing a locale sweep is most often assumed to have done.
    log(
      `locale-shots ${job.job_id}: none of ${locales.map((l) => l.tag).join(", ")} is right-to-left, ` +
      "so mirroring is not covered by this run",
    );
  }

  const bundle = path.join(mkdtempSync(path.join(os.tmpdir(), "fleet-locale-")), "locale-shots");
  mkdirSync(bundle, { recursive: true });
  const sheet: SheetShot[] = [];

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
        log(`locale-shots on ${target.id}: refused -- ${cannot}`);
        continue;
      }
      if (!(await hasApp(target, appId))) {
        await postResult({ job_id: job.job_id, device_id: target.id, iter: 0, ok: true, error: `skipped: ${appId} not installed` });
        continue;
      }
      const asleep = await ensureAwake(target);
      if (asleep) {
        await postResult({ job_id: job.job_id, device_id: target.id, iter: 0, ok: true, error: asleep });
        continue;
      }

      const deviceDir = safeName(target.id);
      const fingerprints = new Map<string, string>();
      let deviceShots = 0;
      let deviceOk = true;
      let iter = 0;

      for (const l of locales) {
        iter += 1;
        await postBeacon(job.job_id, target.id, {}).catch(() => {});
        const rel = `${localeDirName(l)}/${deviceDir}`;
        const dir = path.join(bundle, rel);
        mkdirSync(dir, { recursive: true });
        let error: string | undefined;

        try {
          await withState(target, "locale", localeSettings(target, l), async () => {
            const args = target.platform === "ios"
              ? ["-AppleLanguages", `(${l.tag})`, "-AppleLocale", appleLocaleOf(l)]
              : [];
            await relaunchApp(target, appId, args);
            await sleep(settleMs);
            if (flow) {
              const e = await runFlow(target, flow, dir, { APP_ID: appId, LOCALE: l.tag }, leaseBudgetS(job) * 1000);
              if (e) error = `flow failed: ${e.slice(-240)}`;
            } else {
              await takeScreenshot(target, path.join(dir, "launch.png"));
            }
          });
        } catch (e) {
          error = (e as Error).message.slice(0, 400);
        }

        const names = shotsIn(dir);
        deviceShots += names.length;
        totalShots += names.length;
        // One fingerprint per locale over every shot it produced, so "these two
        // locales rendered the same app" is one comparison rather than N.
        const digest = createHash("sha256");
        for (const n of names) digest.update(n).update(sha256File(path.join(dir, n)));
        if (names.length > 0) fingerprints.set(l.tag, digest.digest("hex"));

        if (names.length === 0) {
          // A locale that captured nothing still gets a row on the sheet, so
          // the column is a visible hole rather than an absent column.
          sheet.push({
            column: l.tag, rtl: l.rtl, device: target.id,
            shot: flow ? "(flow produced no screenshots)" : "launch",
            file: null, note: error,
          });
        } else {
          for (const n of names) {
            sheet.push({
              column: l.tag, rtl: l.rtl, device: target.id,
              shot: n.replace(/\.png$/i, ""), file: `${rel}/${n}`, note: error,
            });
          }
        }

        const ok = names.length > 0 && !error;
        if (!ok) { deviceOk = false; allOk = false; }
        await postResult({
          job_id: job.job_id, device_id: target.id, iter, ok,
          metrics: { shots: names.length },
          error: error ?? (names.length === 0 ? `no screenshot captured for ${l.tag}` : undefined),
        });
        log(`locale-shots ${appId} on ${target.id}: ${l.tag} -- ${names.length} shot(s)${error ? ` (${error.slice(0, 120)})` : ""}`);
      }

      // The check that makes the rest of it worth anything.
      let identical: string | undefined;
      if (fingerprints.size >= 2 && new Set(fingerprints.values()).size === 1) {
        identical =
          `every locale produced byte-identical screenshots (${[...fingerprints.keys()].join(", ")}), so the ` +
          "locale never reached the app -- the setting was applied and verified on the device, but the app " +
          "rendered the same language under all of them";
        deviceOk = false;
        allOk = false;
      }

      await postResult({
        job_id: job.job_id, device_id: target.id, iter: 0, ok: deviceOk,
        metrics: { locales: fingerprints.size, shots: deviceShots },
        error: identical ?? (deviceOk ? undefined : "one or more locales captured nothing"),
      });
      log(`locale-shots ${appId} on ${target.id}: ${fingerprints.size}/${locales.length} locales, ${deviceShots} shot(s)${identical ? " -- IDENTICAL" : ""}`);
    }
  } finally {
    if (granted) await releaseLocks(job.job_id);
  }

  const sha = await bundleShots(
    bundle, `locale-shots · ${appId}`, sheet, `${job.job_id}-locale-shots.zip`, { columnNoun: "locale" },
  );
  if (!sha) allOk = false;
  await postResult({
    job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok: allOk,
    metrics: { locales: locales.length, shots: totalShots },
    // `artifacts`, not `test.artifacts`: the bundle is an output the run
    // produced, and filing shot counts as passed tests would put a number on
    // the dashboard's test column that no test ever produced.
    ...(sha ? { artifacts: [sha] } : {}),
    error: sha ? undefined : "nothing was captured, so there is no bundle",
  });
}
