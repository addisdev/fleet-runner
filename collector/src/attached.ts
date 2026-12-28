/**
 * What is plugged in here: listing it, picking what a job may use, locking it, and
 * telling the collector it is present.
 *
 * It was the middle of executor.ts. Moved whole, so that a question about presence or
 * selection is answered here and a workload is read somewhere else.
 */
import os from "node:os";
import { BASE, exec, log, NAME } from "./fleet-client.js";
import {
  type IosDeviceInfo, fleetOwned, SIM_PREFIX, simulatorPlatform, simulatorName,
  isAndroidEmulatorSerial, appleNotReadyReason,
} from "./targets.js";
import { listAllTargets, dedupe, adbDriver, simctlDriver, devicectlDevices } from "./drivers/index.js";
import { targetsFrom } from "./drivers/devicectl.js";
import { type RokuDevice, rokuTarget, describeRoku, rokuPresenceHere, rokuDevices } from "./drivers/roku.js";
import { evalMatch } from "./match.js";
import { reservationAllows } from "./reserved.js";
import { restoreAttached } from "./network-shape.js";
import { restoreAttachedState } from "./device-state.js";
import { ADB } from "./workloads/device.js";
import type { Target } from "./workloads/types.js";
import type { Job } from "./executor.js";

// Exclusive jobs hold the collector's device locks while they run, so a
// device-executor agent never gets handed work mid-UI-test.
export async function acquireLocks(jobId: string, deviceIds: string[]): Promise<Set<string>> {
  const res = await fetch(`${BASE}/locks/acquire`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ job_id: jobId, device_ids: deviceIds }),
  });
  if (!res.ok) throw new Error(`locks/acquire -> ${res.status}`);
  const body = (await res.json()) as { granted: string[] };
  return new Set(body.granted);
}

export async function releaseLocks(jobId: string) {
  await fetch(`${BASE}/locks/release`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ job_id: jobId }),
  }).catch(() => {});
}

/**
 * Android serials, or none on a host with no Android SDK.
 *
 * The `catch` is the point. This used to throw ENOENT on a Mac without adb,
 * listTargets propagated it, and reportAttached's catch swallowed it -- so an
 * iOS-only host registered NOTHING, silently, including the iPhone cabled to
 * it. bootedSimulators and devicectlDevices have always tolerated their
 * tooling being absent; this was the one that did not, and it went unnoticed
/**
 * Everything this host can drive.
 *
 * The three enumerators that used to be inlined here are now drivers under
 * src/drivers/, and this is a fold over that registry -- so a platform the
 * fleet learns to reach is a new file rather than three more lines in the
 * middle of this one. The simulator-versus-devicectl dedupe that used to live
 * in these lines lives there too, with the ordering rule that decides it.
 *
 * `ios` still lets a caller that has already paid for a devicectl listing
 * avoid paying again -- reportAttached does, because it wants the unfiltered
 * list for its "why is this phone being ignored" diagnostics. `rokus` is the
 * same for SSDP discovery, which reportAttached also wants the full answers
 * from, to describe each Roku without asking the network twice.
 *
 * That branch used to leave the Roku driver out altogether, so a Roku was
 * found for jobs and never reported as present: the shelf never showed one,
 * and host routing, which follows `attached_to`, had nothing to follow.
 */
export async function listTargets(ios?: IosDeviceInfo[], rokus: RokuDevice[] = []): Promise<Target[]> {
  if (ios === undefined) return listAllTargets();
  return dedupe([await adbDriver.list(), await simctlDriver.list(), targetsFrom(ios), rokus.map(rokuTarget)]);
}



/** Is this target one the fleet may run work on? Presence and jobs must agree. */
export async function fleetOwnedTarget(
  t: Target,
  sims: Record<string, { udid: string; name: string }[]> | null,
): Promise<boolean> {
  return fleetOwned(await virtualNameOf(t, sims));
}

/** The simctl device map, or null when there is no Xcode tooling here. */
export async function simctlDevices(): Promise<Record<string, { udid: string; name: string }[]> | null> {
  try {
    const { stdout } = await exec("xcrun", ["simctl", "list", "devices", "-j"], { timeout: 20_000 });
    return (JSON.parse(stdout) as { devices: Record<string, { udid: string; name: string }[]> }).devices;
  } catch {
    return null;
  }
}

/**
 * Narrow the attached targets to the ones this job actually asked for.
 *
 * `targets.match` used to gate only which EXECUTOR claimed a job; once claimed,
 * the executor ran on everything it could see. That was invisible while the
 * Xcode Mac had a single simulator. It stopped being invisible the moment the
 * fleet held an iOS 27 simulator and an iOS 18.7 phone at once: a job asking
 * for `os ~ 'ios-18'` would claim correctly and then run on both, and a nightly
 * meant for real hardware would quietly report simulator results as well.
 *
 * The same expression now means the same thing in both places, evaluated
 * against the same descriptor the collector holds.
 *
 * `device_kind` is the blunt instrument for the common case -- "real hardware,
 * whatever it is" -- which no descriptor field expresses honestly, because
 * `kind` is a property of how the device is attached rather than of the device.
 */
export async function selectTargets(job: Job, all: Target[]): Promise<Target[]> {
  const t = job.targets ?? {};
  let out = all;

  // Cheap, pure filters first. They are array operations; membership has to
  // interrogate each survivor -- `adb emu avd name` per emulator, 10s timeout
  // apiece -- so narrowing before asking means a pinned job never pays to
  // identify devices it had already excluded.
  if (t.device_id) out = out.filter((x) => x.id === t.device_id);
  if (t.device_kind) out = out.filter((x) => x.kind === t.device_kind);

  // Membership, which was missing entirely. fleetOwned gated only PRESENCE --
  // a scratch simulator could not join the device list, but a job still ran on
  // it, because selection never asked. Observed: an aliquant suite pinned to
  // simulators ran on `fleet-sim-1` AND a stray `iPhone 17` somebody had
  // booted, reporting both. "It cannot be registered" and "it cannot be given
  // work" are different claims.
  {
    const sims = out.some((x) => x.platform === "ios") ? await simctlDevices() : null;
    const owned: Target[] = [];
    const rejected: string[] = [];
    for (const target of out) {
      if (await fleetOwnedTarget(target, sims)) owned.push(target);
      else rejected.push(target.id);
    }
    // Say so. Otherwise the caller throws "no targets matched this job", which
    // sends an operator to their match expression -- and the device is absent
    // from the dashboard too, because presence is gated by the same rule, so
    // there is nothing anywhere that names the actual reason.
    if (rejected.length > 0) {
      log(
        `ignoring ${rejected.length} attached device(s) that are not in the fleet ` +
        `(a virtual device joins by being named "${SIM_PREFIX}…"): ${rejected.join(", ")}`,
      );
    }
    out = owned;
  }

  // Descriptors cost adb, simctl and devicectl calls, so nothing is queried
  // unless a match expression or a reservation actually needs one, and each
  // target is described at most once. `device_id` is added because the brain
  // evaluates `targets.match` with it: without it here, a job pinned by
  // `device_id == '<serial>'` was routed to the right executor and then
  // matched nothing on it.
  let tooling: { sims: Awaited<ReturnType<typeof simctlDevices>>; ios: IosDeviceInfo[] | null } | null = null;
  const described = new Map<string, Record<string, unknown>>();
  const descriptorOf = async (target: Target) => {
    tooling ??= {
      sims: await simctlDevices(),
      ios: out.some((x) => x.platform === "ios") ? await devicectlDevices() : null,
    };
    let d = described.get(target.id);
    if (!d) {
      d = { ...(await describeTarget(target, tooling.sims, tooling.ios)), device_id: target.id };
      described.set(target.id, d);
    }
    return d;
  };

  // Reservations, before the match: a reserved device is not offered to this
  // job at all unless it holds the reservation and names the device, which is
  // the same rule the brain applied when it routed the claim. Without it the
  // executor would run an `os ~ 'android'` job on every Android phone it can
  // see, the reserved one included.
  const reserved = job.reserved_devices ?? {};
  if (out.some((x) => reserved[x.id])) {
    const kept: Target[] = [];
    const held: string[] = [];
    for (const target of out) {
      const label = reserved[target.id];
      // A device_id pin needs no descriptor; a match pin does.
      const d = label && !t.device_id && t.match ? await descriptorOf(target) : {};
      if (reservationAllows(job, target.id, label, d)) kept.push(target);
      else held.push(`${target.id} (reserved for ${label})`);
    }
    if (held.length > 0) log(`leaving out ${held.length} reserved device(s): ${held.join(", ")}`);
    out = kept;
  }

  if (t.match) {
    const kept: Target[] = [];
    for (const target of out) {
      const d = await descriptorOf(target);
      try {
        if (evalMatch(t.match, d)) kept.push(target);
      } catch (e) {
        // A malformed expression must not silently select everything.
        throw new Error(`targets.match is invalid: ${(e as Error).message}`);
      }
    }
    out = kept;
  }
  return out;
}

/**
 * Describe an attached device well enough to target it.
 *
 * Match expressions are evaluated against a descriptor, so a device registered
 * without one can never be selected by `os ~ 'android'` -- it would show up on
 * the dashboard and silently never be given work.
 */
export async function describeTarget(
  t: Target,
  sims: Record<string, { udid: string; name: string }[]> | null,
  ios: IosDeviceInfo[] | null,
  rokus: RokuDevice[] = [],
): Promise<Record<string, unknown>> {
  if (t.platform === "roku") {
    // Without this a Roku fell through to the iOS fallback at the bottom and
    // registered as {model: "iphone", os: "ios"}.
    const d = rokus.find((r) => rokuTarget(r).id === t.id);
    return {
      ...(d ? describeRoku(d) : { platform: "roku", model: "roku", os: "roku", kind: "device" }),
      attached_to: NAME,
      attached_host: HOST,
    };
  }
  if (t.platform === "android") {
    const prop = async (k: string) => {
      try {
        return (await exec(ADB, ["-s", t.id, "shell", "getprop", k], { timeout: 10_000 })).stdout.trim();
      } catch {
        return "";
      }
    };
    const [model, release, memKb] = await Promise.all([
      prop("ro.product.model"),
      prop("ro.build.version.release"),
      (async () => {
        try {
          const out = (await exec(ADB, ["-s", t.id, "shell", "cat", "/proc/meminfo"], { timeout: 10_000 })).stdout;
          return Number(/MemTotal:\s+(\d+)/.exec(out)?.[1] ?? 0);
        } catch {
          return 0;
        }
      })(),
    ]);
    return {
      model: model || t.id,
      os: release ? `android-${release}` : "android",
      ...(memKb ? { ram_mb: Math.round(memKb / 1024) } : {}),
      serial: t.id,
      attached_to: NAME,
      attached_host: HOST,
      kind: t.kind,
    };
  }
  // iOS: ask simctl what this UDID actually is. A descriptor of
  // {model: "simulator", os: "ios"} would register the device but leave it
  // untargetable -- `os ~ 'ios-18'` matches nothing without the version, and
  // every simulator would look identical on the dashboard.
  try {
    for (const [runtime, list] of Object.entries(sims ?? {})) {
      const hit = list.find((d) => d.udid === t.id);
      if (!hit) continue;
      // "com.apple.CoreSimulator.SimRuntime.iOS-18-4" -> "ios-18.4", and
      // "…SimRuntime.tvOS-26-5" -> "tvos-26.5". This read `iOS-` only, so an
      // Apple TV simulator registered as plain "ios" and every `os ~ 'tvos'`
      // job skipped with "no device matches" (the fleet-explore-tv nights of
      // 10-12 to 10-14, each "done" in twenty seconds).
      const family = simulatorPlatform(runtime) ?? "ios";
      const v = /SimRuntime\.[A-Za-z]+-([\d-]+)$/.exec(runtime)?.[1]?.replace(/-/g, ".");
      return {
        model: hit.name,
        os: v ? `${family}-${v}` : family,
        serial: t.id,
        attached_to: NAME,
        attached_host: HOST,
        // simctl knows it, so it is a simulator whichever enumerator found it.
        kind: "simulator",
        // Belt and braces for isSimulator(), which reads model/os/soc: a
        // simulator that slips past that check lands in a hardware comparison,
        // which is the one thing the flag exists to prevent.
        soc: "simulator",
      };
    }
  } catch {
    // simctl changed its output shape.
  }

  // Physical hardware. `{model: "iphone", os: "ios"}` would register the phone
  // and leave it untargetable -- `os ~ 'ios-18'` matches nothing without the
  // version, and every iPhone on the shelf would look identical.
  //
  // devicectl lists simulators as well as hardware, so reaching this line is
  // not proof of hardware. It used to be treated as proof: when the simctl
  // lookup above came back empty -- a 20-second `simctl list` timing out on a
  // shared Mac at load 228 is enough -- every booted simulator fell through to
  // here and registered as a physical phone. A week of that put an "iPhone 16",
  // an "iPhone SE" and two "iPhone 17 Pro"s on the shelf, none of them real,
  // and with no presence TTL (that keys on kind) so they would never leave.
  // devicectl says which it is: a simulator's transport is `sameMachine`.
  const info = (ios ?? []).find((d) => d.identifier === t.id);
  if (info) {
    const simulated = info.transport === "sameMachine";
    return {
      model: info.marketingName ?? info.name ?? (simulated ? "simulator" : "iphone"),
      os: info.osVersion ? `ios-${info.osVersion}` : "ios",
      // Belt and braces, as in the simctl path: isSimulator() reads soc.
      ...(simulated ? { soc: "simulator" } : info.productType ? { soc: info.productType } : {}),
      serial: t.id,
      attached_to: NAME,
      attached_host: HOST,
      // `wired` or `localNetwork`: every Mac on the same Apple account sees a
      // phone over Wi-Fi, and the brain keeps the row with the one holding the
      // cable (heldByWiredHost, registry-hygiene.ts).
      ...(!simulated && info.transport ? { transport: info.transport } : {}),
      kind: simulated ? "simulator" : "device",
    };
  }
  return {
    model: t.kind === "simulator" ? "simulator" : "iphone",
    os: "ios",
    serial: t.id,
    attached_to: NAME,
    attached_host: HOST,
    kind: t.kind,
  };
}

/**
 * Register the devices attached to this host, so the fleet knows they exist.
 *
 * A phone driven over adb never speaks to the collector itself: it has no
 * runner app polling, so nothing registers it and nothing refreshes its
 * last_seen. The result was a dashboard where the entire shelf read `offline`
 * however many phones were actually cabled up, and where host-driven results
 * were filed against serial numbers that had no device row at all.
 *
 * Best effort by design -- presence must never be the reason an executor stops
 * claiming work, so failures here are swallowed.
 */

/**
 * The machine this executor is running on, reported beside `attached_to`.
 *
 * `attached_to` is the executor's NAME, and a name is a routing handle, not a
 * machine: two Macs configured with the same FLEET_EXECUTOR_NAME both claim
 * the jobs pinned to it, and the registry could not say which of them a phone
 * was actually cabled to. That is not hypothetical -- on 2026-09-17 a staging
 * copy of the iOS executor's LaunchAgent was found loaded on a second Mac,
 * racing the real one for twelve days, and answering which host held the
 * iPhone meant reading two log files.
 *
 * The hostname does not replace the name and does not route anything. It is
 * the field that makes the duplicate visible from the dashboard instead of
 * from the shell.
 */
const HOST = os.hostname();

/**
 * How long a virtual device's presence report is good for.
 *
 * A simulator or emulator is created, renamed and deleted constantly, and the
 * executor is the only thing that ever registers one -- so when a simulator is
 * deleted, its row has nothing left to refresh it and sits on the shelf as an
 * offline device forever. Thirty registry rows accumulated that way in a month.
 *
 * Declaring a TTL makes the row self-limiting: the queue stops offering it work
 * and the shelf stops listing it once the executor stops reporting it. Fifteen
 * minutes is long enough that a slow sweep (adb getprop has a 10s timeout per
 * device) never expires a simulator that is really there, and short enough that
 * a deleted one is gone within the quarter hour that ONLINE/STALE already use.
 *
 * Real hardware sends no TTL, on purpose: an unplugged phone is a fact somebody
 * should see on the shelf, not a row that tidies itself away.
 */
const VIRTUAL_PRESENCE_TTL_S = 900;

/**
 * The virtual device name behind this target, or null if it is real hardware.
 *
 * Android emulators are resolved over adb because the serial (`emulator-5554`)
 * says nothing about which AVD it is -- the Xcode Mac was running one called
 * `jerv-test`, which has no business taking nightly work.
 */
async function virtualNameOf(
  t: Target,
  sims: Record<string, { udid: string; name: string }[]> | null,
): Promise<string | null> {
  if (t.platform === "ios") return simulatorName(t.id, sims);
  if (!isAndroidEmulatorSerial(t.id)) return null; // a cabled phone
  try {
    const { stdout } = await exec(ADB, ["-s", t.id, "emu", "avd", "name"], { timeout: 10_000 });
    // `adb emu` answers with the value then a trailing OK line.
    return stdout.split("\n").map((l) => l.trim()).filter((l) => l && l !== "OK")[0] ?? t.id;
  } catch {
    // Unreachable emulators cannot be identified, so they do not get in.
    return t.id;
  }
}

// Devices we have already complained about, so a permanently-paired phone
// does not print the same line every minute.
const announcedIos = new Set<string>();

let reporting = false;

export async function reportAttached() {
  // Per-device work is bounded only by timeouts -- 10s per adb getprop against
  // a wedged phone -- so a sweep can outlast the interval that scheduled it.
  // Without this guard those runs overlap and compound adb contention against
  // a device an actual job may be driving.
  if (reporting) return;
  reporting = true;
  try {
    // One listing per sweep of each kind, not one per device. devicectl in
    // particular takes seconds and has a 30s timeout, so re-running it per
    // target is how a sweep starts outlasting the interval that scheduled it.
    const ios = await devicectlDevices();
    // A device the fleet is ignoring looks identical to one that was never
    // plugged in. Say why, once, so onboarding is diagnosable instead of
    // silent -- and say the RIGHT thing, because "unlock it" is useless advice
    // for a phone that is simply not paired with this Mac.
    for (const d of ios) {
      const reason = appleNotReadyReason(d);
      if (!reason) continue;
      const key = `${d.identifier}:${d.pairingState}:${d.tunnelState}`;
      if (announcedIos.has(key)) continue;
      announcedIos.add(key);
      log(reason);
    }
    // Only on the host that owns the Rokus; see rokuPresenceHere.
    const rokus = rokuPresenceHere() ? await rokuDevices().catch(() => [] as RokuDevice[]) : [];
    let targets: Target[] = [];
    try {
      targets = await listTargets(ios, rokus);
    } catch (e) {
      // Was a bare `return`, which turned any enumerator failure into a host
      // that reports no devices at all and says nothing about why.
      log(`could not list attached devices: ${(e as Error).message.slice(0, 160)}`);
      return;
    }

    const sims = targets.some((t) => t.platform === "ios") ? await simctlDevices() : null;

    // devicectl and simctl can both report the same UDID, so without this the
    // device is registered twice a sweep with a different `kind` each time.
    const seen = new Set<string>();
    for (const t of targets) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      if (!(await fleetOwnedTarget(t, sims))) continue;
      try {
        const descriptor = await describeTarget(t, sims, ios, rokus);
        // Only virtual devices get a TTL. See VIRTUAL_PRESENCE_TTL_S: a deleted
        // simulator has nothing left to refresh its row, an unplugged phone is
        // something somebody should see.
        const virtual = descriptor.kind === "simulator" || isAndroidEmulatorSerial(t.id);
        await fetch(`${BASE}/devices/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            device_id: t.id,
            descriptor,
            pools: [],
            ...(virtual ? { ttl_s: VIRTUAL_PRESENCE_TTL_S } : {}),
          }),
        });
      } catch {
        // Next tick will try again.
      }
    }
  } finally {
    reporting = false;
  }
}

/**
 * Undo every device change an earlier run of this executor left behind, before
 * a single job is claimed: network shaping, locale, and display settings.
 *
 * The failure this prevents, in its two flavours. A phone whose wifi was
 * disabled by a job that never reached its restore -- a reboot, an OOM, a pkill
 * aimed at something else -- looks exactly like a phone that has died: absent
 * from the dashboard, failing everything, with nothing naming the cause. A
 * phone left in Arabic at 2x text is the opposite and worse: it looks perfectly
 * healthy, answers every job, and quietly produces wrong screenshots until
 * somebody notices by eye. Restoring at startup turns both into one log line.
 *
 * Only devices this executor is allowed to touch, decided by the same
 * fleetOwned rule as presence and selection: a scratch phone somebody has
 * deliberately taken off the network, or deliberately set to Japanese, is not
 * ours to change back.
 */
export async function restoreDevicesOnStartup() {
  try {
    const attached = await listTargets();
    const sims = attached.some((t) => t.platform === "ios") ? await simctlDevices() : null;
    const owned: Target[] = [];
    for (const t of attached) if (await fleetOwnedTarget(t, sims)) owned.push(t);
    const repaired = await restoreAttached(owned);
    log(
      repaired.length > 0
        ? `network: repaired ${repaired.length} device(s) left shaped by an earlier run: ${repaired.join(", ")}`
        : `network: ${owned.length} attached device(s), none needed repair`,
    );
    // The same sweep for locale and display settings, and for the same reason.
    // A phone left in Arabic at 2x text does not look broken -- it stays online
    // and answers every job -- so nothing else anywhere would ever report it.
    const restated = await restoreAttachedState(owned);
    log(
      restated.length > 0
        ? `device-state: repaired ${restated.length} device(s) left changed by an earlier run: ${restated.join(", ")}`
        : `device-state: ${owned.length} attached device(s), none needed repair`,
    );
  } catch (e) {
    // Never a reason not to start working: an executor that refuses to claim
    // because a restore sweep failed is a worse outage than the one it is
    // guarding against.
    log(`startup restore sweep failed: ${(e as Error).message.slice(0, 200)}`);
  }
}
