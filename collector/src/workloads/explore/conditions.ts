/**
 * The conditions a mission can run under (D7): dark mode, the largest text,
 * another language, no network or a slow one, a rotated screen, and a trip to
 * the background and back.
 *
 * Nothing new is invented for the settings. Display and locale go through
 * device-state.ts and network through network-shape.ts, which journal every
 * change before making it and restore it in a finally, with a sweep at
 * executor startup behind that. A phone left at 2x text in Spanish by a night
 * of exploring is not obviously broken, which is exactly why it would go
 * unnoticed. Rotation is the one condition those modules do not cover; it is
 * restored in a finally here and is cheap to undo by hand if a crash beats it.
 */
import { exec } from "../../fleet-client.js";
import { planVariant, androidLargestFontScale, isVariantId, parseSdkLevel, type VariantId } from "../../display-settings.js";
import { withState, type SettingName } from "../../device-state.js";
import { appleLocaleOf, parseLocaleTag } from "../../locale.js";
import { parseNetworkProfile, withNetwork } from "../../network-shape.js";
import { ADB } from "../device.js";
import type { Target } from "../types.js";

export type Condition = {
  id: string;
  /** Said to the model, so it knows why the screen looks the way it does. */
  hint: string | null;
  /** The language the judge should expect, for the untranslated check. */
  language: string | null;
  /** Extra launch arguments (iOS languages ride on these). */
  launchArgs: string[];
  /** Put the app in the background once, at this share of the budget. */
  backgroundAt: number | null;
  /** Wrap a mission in the setting. */
  around<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * Check, once the app is up after its reset and setup flow, that the app
   * itself is running under the setting. Throws when it is not. Read-back of
   * the setting (device-state.ts) proves the device changed; this proves the
   * app's process got it.
   */
  verify?(appId: string): Promise<void>;
};

const LANGUAGES: Record<string, string> = { en: "English", es: "Spanish", de: "German", fr: "French", it: "Italian", pt: "Portuguese", ja: "Japanese", ar: "Arabic" };

export function parseConditions(raw: unknown): string[] {
  if (raw === undefined) return ["baseline"];
  if (!Array.isArray(raw) || raw.some((c) => typeof c !== "string")) throw new Error("params.conditions must be a list of names");
  for (const c of raw as string[]) conditionProblem(c, true);
  return raw as string[];
}

export function conditionProblem(c: string, throwIt = false): string | null {
  const ok = c === "baseline" || c === "rotate" || c === "background" || isVariantId(c)
    || /^locale:/.test(c) || /^network:/.test(c);
  const problem = ok ? null : `unknown condition ${JSON.stringify(c)}: use baseline, dark, large-text, bold-text, locale:<tag>, network:<offline|3g|lossy|offline-after-Ns>, rotate or background`;
  if (problem && throwIt) throw new Error(problem);
  if (/^network:/.test(c)) parseNetworkProfile(c.slice(8));
  if (/^locale:/.test(c)) parseLocaleTag(c.slice(7));
  return problem;
}

async function sdkOf(t: Target): Promise<number | null> {
  try {
    return parseSdkLevel((await exec(ADB, ["-s", t.id, "shell", "getprop", "ro.build.version.sdk"], { timeout: 10_000 })).stdout);
  } catch {
    return null;
  }
}

/**
 * The font scale an Android app process is running at, from
 * `dumpsys activity processes <package>`: its `Configuration={2.0 310mcc...`
 * line, whose first field is fontScale. Null when no process line is there
 * (the app is not running, or the dump looks different on this version).
 * `OverrideConfiguration=` and `mLastReportedConfiguration=` lines are not
 * matched: the anchor wants `Configuration=` at the start of the line.
 */
export function parseProcessFontScale(out: string): number | null {
  const m = /^\s*Configuration=\{(\d+(?:\.\d+)?) /m.exec(out);
  return m ? Number(m[1]) : null;
}

async function verifyAndroidFontScale(t: Target, appId: string, wanted: string): Promise<void> {
  const want = Number(wanted);
  // A process that was just started can take a moment to show up in the dump.
  let got: number | null = null;
  for (let i = 0; i < 3 && got === null; i++) {
    const out = (await exec(ADB, ["-s", t.id, "shell", "dumpsys", "activity", "processes", appId], { timeout: 15_000 })).stdout;
    got = parseProcessFontScale(out);
    if (got === null) await new Promise((r) => setTimeout(r, 1000));
  }
  if (got === null) {
    // The setting read back right (device-state.ts already checked); only the
    // app's own view is unknown. Not a reason to throw a mission away.
    return;
  }
  if (Math.abs(got - want) > 0.01) {
    throw new Error(`large text did not take: ${appId} is running at font scale ${got}, the device was set to ${wanted}`);
  }
}

/**
 * Several conditions at once: a card that is about the largest text in dark
 * mode runs under both. Display variants are merged into one device-state
 * change (they share the "display" journal, so two separate ones would
 * overwrite each other's record of what to put back); everything else nests.
 * Two of the same kind (two languages, two networks) is refused.
 */
export async function conditionsFor(names: string[], t: Target, baseLanguage = "English"): Promise<Condition> {
  const list = names.filter((c) => c !== "baseline");
  if (list.length === 0) return conditionFor("baseline", t, baseLanguage);
  const kinds = new Set<string>();
  for (const c of list) {
    const kind = isVariantId(c) ? `display:${c}` : c.startsWith("locale:") ? "locale" : c.startsWith("network:") ? "network" : c;
    if (kinds.has(kind)) throw new Error(`conditions ${JSON.stringify(names)} name ${kind.replace(/^display:/, "")} twice`);
    kinds.add(kind);
  }
  const display = list.filter((c) => isVariantId(c));
  const rest = list.filter((c) => !isVariantId(c));
  const parts: Condition[] = [];
  if (display.length) parts.push(await displayCondition(display as VariantId[], t, baseLanguage));
  for (const c of rest) parts.push(await conditionFor(c, t, baseLanguage));
  if (parts.length === 1) return { ...parts[0], id: names.join("+") };
  return {
    id: list.join("+"),
    hint: parts.map((p) => p.hint).filter(Boolean).join(" ") || null,
    language: parts.find((p) => p.language !== baseLanguage)?.language ?? baseLanguage,
    launchArgs: parts.flatMap((p) => p.launchArgs),
    backgroundAt: parts.find((p) => p.backgroundAt !== null)?.backgroundAt ?? null,
    around: <T>(fn: () => Promise<T>) => parts.reduceRight<() => Promise<T>>((inner, p) => () => p.around(inner), fn)(),
    verify: async (appId: string) => { for (const p of parts) await p.verify?.(appId); },
  };
}

async function displayCondition(ids: VariantId[], t: Target, baseLanguage: string): Promise<Condition> {
  const platform = t.platform === "android" ? "android" : "ios-sim";
  if (t.kind === "device" && t.platform !== "android") throw new Error(`${ids.join(", ")} cannot be set on a physical Apple device from this host`);
  const sdk = t.platform === "android" ? await sdkOf(t) : null;
  const settings: Partial<Record<SettingName, string>> = {};
  const labels: string[] = [];
  for (const id of ids) {
    const plan = planVariant(id, platform, { sdk, fontScale: t.platform === "android" ? androidLargestFontScale(sdk) : undefined });
    if (plan.unreachable) throw new Error(`${id}: ${plan.unreachable}`);
    Object.assign(settings, plan.settings);
    labels.push(plan.label);
  }
  const fontScale = settings["android:system.font_scale"];
  return {
    id: ids.join("+"), hint: `The device is set to ${labels.join(" and ")}. Look for anything that does not fit or cannot be read under it.`,
    language: baseLanguage, launchArgs: [], backgroundAt: null,
    around: (fn) => withState(t, "display", settings, fn),
    ...(t.platform === "android" && fontScale ? { verify: (appId: string) => verifyAndroidFontScale(t, appId, fontScale) } : {}),
  };
}

export async function conditionFor(c: string, t: Target, baseLanguage = "English"): Promise<Condition> {
  const plain = { id: c, hint: null, language: baseLanguage, launchArgs: [] as string[], backgroundAt: null, around: <T>(fn: () => Promise<T>) => fn() };
  if (c === "baseline") return plain;

  if (isVariantId(c)) return displayCondition([c], t, baseLanguage);

  if (c.startsWith("locale:")) {
    const l = parseLocaleTag(c.slice(7));
    const settings: Partial<Record<SettingName, string>> = t.platform === "android"
      ? { "android:system.system_locales": l.tag }
      : { "ios:defaults.AppleLanguages": l.tag, "ios:defaults.AppleLocale": appleLocaleOf(l) };
    const language = LANGUAGES[l.language] ?? l.tag;
    return {
      ...plain,
      language,
      hint: `The device language is ${language}. Every label should be in ${language}; English or raw keys are defects.`,
      launchArgs: t.platform === "android" ? [] : ["-AppleLanguages", `(${l.tag})`, "-AppleLocale", appleLocaleOf(l)],
      around: (fn) => withState(t, "locale", settings, fn),
    };
  }

  if (c.startsWith("network:")) {
    const profile = c.slice(8);
    parseNetworkProfile(profile);
    return {
      ...plain,
      hint: profile.startsWith("offline")
        ? "The device is offline. Screens should say so and keep working with what they have; spinners that never end and raw errors are defects."
        : `The network is ${profile}. Slow loading is expected; hangs, duplicate submissions and raw errors are defects.`,
      around: (fn) => withNetwork({ params: { network: profile } }, t, fn),
    };
  }

  if (c === "rotate") {
    if (t.platform !== "android") throw new Error("rotate is implemented for Android only (simctl has no rotation command)");
    return {
      ...plain,
      hint: "The screen is in landscape.",
      around: async (fn) => {
        const get = async (k: string) => (await exec(ADB, ["-s", t.id, "shell", "settings", "get", "system", k], { timeout: 10_000 })).stdout.trim();
        const put = (k: string, v: string) => exec(ADB, ["-s", t.id, "shell", "settings", "put", "system", k, v], { timeout: 10_000 });
        const before = { acc: await get("accelerometer_rotation"), rot: await get("user_rotation") };
        await put("accelerometer_rotation", "0");
        await put("user_rotation", "1");
        try {
          return await fn();
        } finally {
          await put("user_rotation", before.rot === "null" ? "0" : before.rot).catch(() => {});
          await put("accelerometer_rotation", before.acc === "null" ? "1" : before.acc).catch(() => {});
        }
      },
    };
  }

  if (c === "background") {
    return { ...plain, hint: "Midway through, the harness will send the app to the background and bring it back. Check nothing was lost.", backgroundAt: 0.5 };
  }

  throw new Error(conditionProblem(c) ?? `unknown condition ${c}`);
}
