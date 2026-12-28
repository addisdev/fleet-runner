/**
 * What the app workloads share: an app's screen, its launch, a device's Android facts,
 * and the bundle the pictures travel in.
 */
import { readFileSync, mkdirSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { exec, uploadArtifact } from "../fleet-client.js";
import { type SheetShot, contactSheetHtml } from "../contact-sheet.js";
import { parseSdkLevel } from "../display-settings.js";
import { parseAndroidDensity } from "../a11y-tree.js";
import { ADB, launchApp } from "../workloads/device.js";
import type { Target } from "../workloads/types.js";

// A sibling directory in the mono repo. It used to be a sibling checkout, and
// FLEET_IOS_PROJECT still overrides it, which is what the executor host on the
// workstation uses when the tree lives somewhere else entirely.
export const IOS_PROJECT = process.env.FLEET_IOS_PROJECT ??
  path.resolve("../runner-ios/FleetRunner.xcodeproj");

// ---------------------------------------------------------------------------
// Shared device plumbing for app-soak, locale-shots and a11y-audit
// ---------------------------------------------------------------------------

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** Safe as a path segment inside a bundle and as an artifact name. */
export const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_");

export const sha256File = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");

async function androidProp(t: Target, key: string): Promise<string> {
  try {
    return (await exec(ADB, ["-s", t.id, "shell", "getprop", key], { timeout: 10_000 })).stdout.replace(/\r/g, "").trim();
  } catch {
    return "";
  }
}

/** The API level, or null. Null is a real answer here and gates two settings. */
export async function androidSdkLevel(t: Target): Promise<number | null> {
  return parseSdkLevel(await androidProp(t, "ro.build.version.sdk"));
}

/**
 * The density a uiautomator dump's pixel bounds are measured in.
 *
 * `wm density` first because it reports the OVERRIDE when one is set, and a
 * display-size override is itself an accessibility setting somebody may have
 * left on. ro.sf.lcd_density is the fallback and knows nothing about overrides.
 */
export async function androidDensityDpi(t: Target): Promise<number | null> {
  try {
    const { stdout } = await exec(ADB, ["-s", t.id, "shell", "wm", "density"], { timeout: 15_000 });
    const d = parseAndroidDensity(stdout);
    if (d !== null) return d;
  } catch {
    // No `wm` on this shell; the property below is older and always there.
  }
  return parseAndroidDensity(await androidProp(t, "ro.sf.lcd_density"));
}

/**
 * A PNG of what is on the screen right now.
 *
 * The Android path goes via the device's own storage and `adb pull` rather than
 * the shorter `adb exec-out screencap -p`. exec-out streams binary through the
 * same promisified execFile every other call in this file uses, and that
 * decodes stdout as UTF-8 -- every byte above 0x7f is replaced, and what lands
 * is a PNG-shaped file no decoder will open. It fails late, in the bundle, in
 * front of a person.
 *
 * A physical iPhone has no path at all, and says so: devicectl cannot capture a
 * screen and simctl is simulators only.
 */
export async function takeScreenshot(t: Target, dest: string): Promise<void> {
  mkdirSync(path.dirname(dest), { recursive: true });
  if (t.platform === "android") {
    const remote = "/sdcard/fleet-shot.png";
    await exec(ADB, ["-s", t.id, "shell", "screencap", "-p", remote], { timeout: 60_000 });
    await exec(ADB, ["-s", t.id, "pull", remote, dest], { timeout: 60_000 });
    await exec(ADB, ["-s", t.id, "shell", "rm", "-f", remote], { timeout: 15_000 }).catch(() => {});
    return;
  }
  if (t.kind === "simulator") {
    await exec("xcrun", ["simctl", "io", t.id, "screenshot", dest], { timeout: 60_000 });
    return;
  }
  throw new Error(
    `no screenshot path for the physical iPhone ${t.id}: devicectl cannot capture a screen and simctl is ` +
    "simulators only. Screenshots from real iOS hardware come from an XCUITest run's attachments",
  );
}

/** Stop the app if it is running, then start it clean. */
export async function relaunchApp(t: Target, appId: string, args: string[] = []): Promise<void> {
  if (t.platform === "android") {
    await exec(ADB, ["-s", t.id, "shell", "am", "force-stop", appId], { timeout: 20_000 }).catch(() => {});
    await sleep(800);
  } else if (t.kind === "simulator") {
    await exec("xcrun", ["simctl", "terminate", t.id, appId], { timeout: 30_000 }).catch(() => {});
    await sleep(500);
  }
  await launchApp(t, appId, args);
}

/** Every PNG in a directory, by name, in a stable order. */
export const shotsIn = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".png")).sort() : [];

/** Zip a bundle so its per-locale (or per-condition) folders sit at the zip root. */
async function zipBundle(dir: string, zip: string): Promise<void> {
  await exec("ditto", ["-c", "-k", "--sequesterRsrc", dir, zip], { timeout: 300_000 });
}

/**
 * Write the contact sheet, zip the bundle and upload it.
 *
 * Returns the artifact sha, or null when nothing was captured -- an empty zip
 * is worse than no zip, because it is a green-looking artifact link that opens
 * onto nothing.
 */
export async function bundleShots(
  bundleDir: string, title: string, sheet: SheetShot[], artifactName: string,
  opts: { columnNoun?: string } = {},
): Promise<string | null> {
  if (sheet.every((s) => !s.file)) return null;
  writeFileSync(path.join(bundleDir, "index.html"), contactSheetHtml(title, sheet, opts));
  const zip = path.join(path.dirname(bundleDir), artifactName);
  await zipBundle(bundleDir, zip);
  return uploadArtifact(zip, artifactName);
}
