// The alert engine (plan D5).
//
// Rules are pure functions over the database: each returns the set of things
// currently wrong. A reconcile pass then decides what is new, what is still
// true, and what has stopped being true — so an alert is a *state*, not an
// event, and a condition that persists for six hours is one row rather than
// three hundred and sixty.
//
// Nothing here notifies more than once for the same condition, and nothing
// notifies at all for an alert someone has acknowledged or snoozed. An alerting
// system that cries wolf gets muted, and a muted alerting system is worse than
// none.
import { db } from "./db.js";
import { beaconFields, deviceStatus, effectivePools, hasBattery, isExpired, parse } from "./api/shared.js";
import { minuteKey, prevRun } from "./cron.js";
import { skipReasonText } from "./skip.js";

export type Severity = "warning" | "critical";
export type Finding = { rule: string; subject: string; severity: Severity; message: string };

const env = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export const THRESHOLDS = {
  deviceOfflineS: env("FLEET_ALERT_DEVICE_OFFLINE_S", 15 * 60),
  scheduleLateS: env("FLEET_ALERT_SCHEDULE_LATE_S", 5 * 60),
  stuckMultiple: env("FLEET_ALERT_STUCK_LEASE_MULTIPLE", 2),
  lowBatteryPct: env("FLEET_ALERT_LOW_BATTERY_PCT", 15),
  dbBytes: env("FLEET_ALERT_DB_BYTES", 2 * 1024 * 1024 * 1024),
  logBytes: env("FLEET_ALERT_LOG_BYTES", 200 * 1024 * 1024),
  // A metric has regressed when it moves this far against its own recent
  // median on the same device. Percent, not absolute: the shelf spans a 2016
  // phone and current silicon, and one threshold in tok/s would be noise on
  // one and silence on the other.
  regressionPct: env("FLEET_ALERT_REGRESSION_PCT", 10),
  regressionDays: env("FLEET_ALERT_REGRESSION_DAYS", 7),
  // Below this many prior runs there is no median worth trusting, and a new
  // device would alarm on its second result forever.
  regressionMinSamples: env("FLEET_ALERT_REGRESSION_MIN_SAMPLES", 4),
  // A schedule whose last this-many runs all skipped is not running, whatever
  // its jobs' statuses say about the code. One skip is a phone on a charger
  // somewhere else; three in a row is a missing password nobody has noticed.
  skipStreak: Math.round(env("FLEET_ALERT_SKIP_STREAK", 3)),
};

/**
 * The runs a schedule fired, newest first, each judged as a whole.
 *
 * A run is the job the scheduler enqueued (`<schedule>-<YYYYMMDDHHMM>`) or, for
 * a fan-out, that id's children; jobs from before provenance existed carry no
 * `requested_by`, so the id is what identifies them. Read as a primary-key
 * range rather than a LIKE, so it costs an index walk however long the history.
 * A run still in flight is left out: it has not said whether it skipped.
 */
export function scheduleRuns(scheduleId: string): { run: string; skipped: boolean; reasons: string[] }[] {
  const prefix = `${scheduleId}-`;
  // '-' is 0x2D and '.' is 0x2E, so [prefix, prefix-with-'.') is every id that
  // starts with it.
  const upper = `${scheduleId}.`;
  const escaped = scheduleId.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
  const own = new RegExp("^" + escaped + "-\\d{12}(--.*)?$");
  const rows = (db
    .prepare(
      `SELECT job_id, status, last_error, created_at FROM jobs
        WHERE job_id >= ? AND job_id < ?`,
    )
    .all(prefix, upper) as { job_id: string; status: string; last_error: string | null; created_at: string }[])
    .filter((r) => own.test(r.job_id));
  const runs = new Map<string, { created: string; statuses: string[]; reasons: string[] }>();
  for (const r of rows) {
    const key = r.job_id.split("--")[0];
    const run = runs.get(key) ?? { created: r.created_at, statuses: [], reasons: [] };
    run.statuses.push(r.status);
    if (r.status === "skipped" && r.last_error) run.reasons.push(r.last_error);
    if (r.created_at < run.created) run.created = r.created_at;
    runs.set(key, run);
  }
  const FINISHED = new Set(["done", "failed", "cancelled", "skipped"]);
  return [...runs]
    .filter(([, r]) => r.statuses.every((s) => FINISHED.has(s)))
    // The id ends in the minute it fired, so it orders runs exactly; created_at
    // has one-second resolution and a backfilled run would tie.
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .map(([run, r]) => ({
      run,
      // The family rule from the v1 summary: nothing in it ran.
      skipped: !r.statuses.includes("done") && !r.statuses.includes("failed") && r.statuses.includes("skipped"),
      reasons: r.reasons,
    }));
}

/**
 * A metric watched for regression: where it lives, which direction is bad, and
 * what makes two runs comparable. The comparison key matters more than the
 * threshold — a benchmark is only comparable to itself on the same device with
 * the same model and quant, and comparing across those is how a "regression"
 * turns out to be a different model.
 */
const WATCHED = [
  { workload: "benchmark", metric: "decode_tok_s", worse: "lower" as const, label: "decode throughput" },
  { workload: "cold-start", metric: "launch_ms", worse: "higher" as const, label: "cold launch time" },
  { workload: "batch", metric: "top1_pct", worse: "lower" as const, label: "top-1 accuracy" },
];

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Every rule, evaluated against the current database. */
export function evaluate(now = new Date(), sizes: { dbBytes: number; logBytes: number }): Finding[] {
  const out: Finding[] = [];

  // --- devices ---
  const devices = db
    .prepare(
      `SELECT device_id, pools, pools_override, last_beacon, name, ttl_s,
              (SELECT label FROM device_reservations r WHERE r.device_id = devices.device_id) AS reserved_for,
              CAST(strftime('%s','now') - strftime('%s', last_seen) AS INTEGER) AS age_s
       FROM devices`,
    )
    .all() as {
    device_id: string;
    pools: string;
    pools_override: string | null;
    last_beacon: string | null;
    name: string | null;
    ttl_s: number | null;
    reserved_for: string | null;
    age_s: number;
  }[];

  for (const d of devices) {
    // An agent that declared a TTL and outlived it said it was temporary and
    // then went quiet, which is the sequence it promised -- not a fault. The
    // queue and the shelf already drop it (api/shared.ts isExpired); this is
    // the third place that has to agree, and it did not, so every expired
    // browser tab and every deleted simulator raised an offline alert that
    // nothing could ever resolve.
    if (isExpired(d, d.age_s)) continue;

    // The device's name if it has one, always with the id, because an alert
    // is often read somewhere the id is what you need to act on it.
    const label = d.name ? `${d.name} (${d.device_id})` : d.device_id;
    if (d.age_s > THRESHOLDS.deviceOfflineS) {
      // Only named or reserved devices. A name is the operator saying "this one is mine and
      // I want to know" -- everything on the shelf gets one. An unnamed row is
      // a device that wandered past: a phone that registered from the desk for
      // one benchmark, a simulator a suite created. Alerting on those produced
      // 79 open alerts against 6 real devices, with seen_count past 33,000, and
      // an alert channel nobody reads is the failure this rule exists to avoid.
      //
      // A reservation says the same thing in a second way: a job of its own
      // depends on exactly this device. A reserved phone that had lost its name
      // to a factory reset fell off its cable, and every job sent to it skipped
      // for two days with no alert.
      if (d.name || d.reserved_for) {
        const kept = d.reserved_for ? `, and it is reserved for ${d.reserved_for}` : "";
        out.push({
          rule: "device-offline",
          subject: d.device_id,
          severity: "warning",
          message: `${label} has not checked in for ${Math.round(d.age_s / 60)} min${kept}`,
        });
      }
      // Battery and thermal readings from a silent device describe whenever it
      // went silent, so they are not worth alerting on.
      continue;
    }

    const b = beaconFields(parse<Record<string, unknown> | null>(d.last_beacon, null));
    if (b?.thermal === "critical")
      out.push({ rule: "thermal-critical", subject: d.device_id, severity: "critical", message: `${label} is thermally critical` });
    // Not for a laptop somebody carries. `low-battery` exists for phones left on
    // the shelf, where a flat battery means the next nightly measures a
    // throttled device. A daily driver running at 14% on a train is normal, and
    // alerting on it is how the fleet ended up telling its owner about their own
    // laptop twice in one week. Such a machine goes in the `personal` pool.
    if (effectivePools(d).includes("personal")) continue;
    if (hasBattery(b?.battery_pct) && b!.battery_pct! < THRESHOLDS.lowBatteryPct && b?.charging === false)
      out.push({
        rule: "low-battery",
        subject: d.device_id,
        severity: "warning",
        message: `${label} is at ${b!.battery_pct}% and not charging`,
      });
  }

  // --- jobs ---
  for (const j of db
    .prepare(
      `SELECT job_id, workload, claimed_by, last_error, attempts, max_attempts FROM jobs
       WHERE status = 'failed' AND finished_at >= datetime('now', '-24 hours')`,
    )
    .all() as { job_id: string; workload: string; claimed_by: string | null; last_error: string | null; attempts: number; max_attempts: number }[]) {
    out.push({
      rule: "job-failed",
      subject: j.job_id,
      severity: "warning",
      message: `${j.workload} job ${j.job_id} failed after ${j.attempts}/${j.max_attempts}${j.last_error ? `: ${j.last_error}` : ""}`,
    });
  }

  // Stuck: the lease is being renewed, so the runner is alive and beaconing,
  // but it has produced nothing. A dead runner is the sweep's problem; this is
  // the case the sweep cannot see, because beacons keep the claim fresh forever.
  for (const j of db
    .prepare(
      `SELECT j.job_id, j.workload, j.claimed_by, j.lease_ttl_s,
              CAST(strftime('%s','now') - strftime('%s', j.claimed_at) AS INTEGER) AS held_s
       FROM jobs j
       WHERE j.status = 'claimed' AND j.claimed_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM results r WHERE r.job_id = j.job_id)`,
    )
    .all() as { job_id: string; workload: string; claimed_by: string | null; lease_ttl_s: number; held_s: number }[]) {
    if (j.held_s > j.lease_ttl_s * THRESHOLDS.stuckMultiple)
      out.push({
        rule: "job-stuck",
        subject: j.job_id,
        severity: "warning",
        message: `${j.workload} job ${j.job_id} has been claimed by ${j.claimed_by ?? "?"} for ${Math.round(j.held_s / 60)} min with no results`,
      });
  }

  // --- regressions ---
  //
  // The sweep and the stuck rule catch a fleet that has stopped working. This
  // catches one that is still working and quietly getting worse, which is the
  // failure a device lab exists to find and the only one nothing here looked
  // for. The results table already holds the history; nothing new is recorded.
  for (const w of WATCHED) {
    const rows = db
      .prepare(
        `SELECT r.device_id, r.payload, j.spec,
                CAST(strftime('%s','now') - strftime('%s', r.created_at) AS INTEGER) AS age_s
         FROM results r JOIN jobs j ON j.job_id = r.job_id
         WHERE j.workload = ?
           AND json_extract(r.payload, '$.final') = 1
           AND json_extract(r.payload, '$.ok') IS NOT 0
           AND json_extract(r.payload, '$.metrics.' || ?) IS NOT NULL
           AND r.created_at >= datetime('now', ?)
         -- rowid breaks the tie. SQLite stores seconds, and several results
         -- landing in the same second is normal, so created_at alone leaves
         -- "which run is the latest" undefined exactly when it matters.
         ORDER BY r.created_at DESC, r.rowid DESC`,
      )
      .all(w.workload, w.metric, `-${THRESHOLDS.regressionDays + 1} days`) as {
      device_id: string; payload: string; spec: string; age_s: number;
    }[];

    // Grouped by everything that has to match for two numbers to mean the same
    // thing, then split into "the newest run" and "what it used to be".
    const groups = new Map<string, { latest?: number; history: number[]; device: string; label: string }>();
    for (const r of rows) {
      const metrics = (parse<Record<string, unknown>>(r.payload, {}).metrics ?? {}) as Record<string, unknown>;
      const value = Number(metrics[w.metric]);
      if (!Number.isFinite(value)) continue;
      const spec = parse<Record<string, unknown>>(r.spec, {});
      const model = (spec.model ?? {}) as { name?: string; quant?: string };
      const parts = [r.device_id, w.metric, model.name ?? "", model.quant ?? "", String(spec.backend ?? "")];
      const key = parts.join("|");
      const g = groups.get(key) ?? {
        history: [], device: r.device_id,
        label: [model.name, model.quant, spec.backend].filter(Boolean).join(" "),
      };
      // Rows arrive newest first, so the first one seen is the run under test.
      if (g.latest === undefined) g.latest = value;
      else g.history.push(value);
      groups.set(key, g);
    }

    for (const [, g] of groups) {
      if (g.latest === undefined || g.history.length < THRESHOLDS.regressionMinSamples) continue;
      const baseline = median(g.history);
      if (!Number.isFinite(baseline) || baseline === 0) continue;
      const deltaPct = ((g.latest - baseline) / baseline) * 100;
      const regressed = w.worse === "lower"
        ? deltaPct <= -THRESHOLDS.regressionPct
        : deltaPct >= THRESHOLDS.regressionPct;
      if (!regressed) continue;
      const suffix = g.label ? ` (${g.label})` : "";
      out.push({
        rule: `${w.workload}-regressed`,
        // Keyed on the same thing the comparison was, so reconcile treats one
        // drifting device-and-model pair as one alert rather than a new one
        // every night.
        subject: `${g.device}|${w.metric}|${g.label}`,
        severity: "warning",
        message:
          `${w.label} on ${g.device}${suffix} is ${Math.abs(deltaPct).toFixed(0)}% ` +
          `${w.worse === "lower" ? "below" : "above"} its ${THRESHOLDS.regressionDays}-day median ` +
          `(${g.latest.toFixed(1)} vs ${baseline.toFixed(1)}, ${g.history.length} prior runs)`,
      });
    }
  }

  // --- schedules ---
  for (const s of db.prepare("SELECT id, cron, last_run, template FROM schedules WHERE enabled = 1").all() as {
    id: string;
    cron: string;
    last_run: string | null;
    template: string;
  }[]) {
    const prev = prevRun(s.cron, now);
    // A schedule that has never run has no history to be late against, so a
    // freshly enabled one does not immediately alarm.
    if (!prev || s.last_run == null) continue;
    const lateS = (now.getTime() - prev.getTime()) / 1000;
    // Missed means last_run is OLDER than the firing it should have made, not
    // merely different. prevRun is strictly before the current minute, so in
    // the minute a schedule fires, prev is yesterday's firing while last_run
    // already says today's -- and `!==` called that a day late. Every nightly
    // raised a schedule-missed in the minute it ran and resolved it the next:
    // 42 banners in the week to 2026-11-16, none of them a missed run.
    // minuteKey is fixed-width, so comparing the strings compares the times.
    if (s.last_run < minuteKey(prev) && lateS > THRESHOLDS.scheduleLateS) {
      // Named, so a receiver told that a host is off on purpose can stay quiet.
      const executor = parse<{ targets?: { executor?: unknown } } | null>(s.template, null)?.targets?.executor;
      const where = typeof executor === "string" && executor ? ` on ${executor}` : "";
      out.push({
        rule: "schedule-missed",
        subject: s.id,
        severity: "warning",
        message: `schedule ${s.id}${where} should have fired at ${minuteKey(prev)} and did not`,
      });
    }
  }

  // A schedule that keeps skipping. Its jobs are no longer counted as passes,
  // but a grey chip every morning is still easy to stop seeing: the tvloop
  // nightly skipped for two weeks on a missing Roku password and nothing said
  // so. One alert per schedule, naming the reason it keeps giving, resolved by
  // the first run that is not a skip.
  const streak = Math.max(1, THRESHOLDS.skipStreak);
  for (const s of db.prepare("SELECT id FROM schedules WHERE enabled = 1").all() as { id: string }[]) {
    const recent = scheduleRuns(s.id).slice(0, streak);
    if (recent.length < streak || !recent.every((r) => r.skipped)) continue;
    const reasons = recent.map((r) => skipReasonText(r.reasons[0]));
    const distinct = [...new Set(reasons)];
    const why = distinct.length === 1 ? distinct[0] : `${reasons[0]} (the latest of ${distinct.length} different reasons)`;
    out.push({
      rule: "schedule-skipping",
      subject: s.id,
      severity: "warning",
      message: `${s.id} has skipped ${streak} runs in a row: ${why}`,
    });
  }

  // --- collector ---
  if (sizes.dbBytes > THRESHOLDS.dbBytes)
    out.push({
      rule: "db-size",
      subject: "collector",
      severity: "warning",
      message: `the database is ${(sizes.dbBytes / 1e9).toFixed(1)} GB — prune beacons on the System screen`,
    });
  if (sizes.logBytes > THRESHOLDS.logBytes)
    out.push({
      rule: "log-size",
      subject: "collector",
      severity: "warning",
      message: `the log is ${(sizes.logBytes / 1e6).toFixed(0)} MB and launchd does not rotate it`,
    });

  return out;
}

export type AlertRow = {
  id: number;
  rule: string;
  subject: string;
  severity: string;
  message: string;
  state: string;
  first_seen: string;
  last_seen: string;
  resolved_at: string | null;
  snooze_until: string | null;
  seen_count: number;
  notified: number;
};

/**
 * Fold the current findings into stored state. Returns the alerts that just
 * opened — the only ones worth notifying about, since everything else is
 * either already known or already handled.
 */
export const reconcile = db.transaction((findings: Finding[]): AlertRow[] => {
  const open = db.prepare("SELECT * FROM alerts WHERE state != 'resolved'").all() as AlertRow[];
  // NUL as the separator, written as an escape rather than a raw byte: no rule
  // name or subject can contain one, so no two pairs collide the way
  // ("a-b","c") and ("a","b-c") would with a printable separator. The raw byte
  // this replaces made git classify the entire file as binary.
  const key = (r: { rule: string; subject: string }) => `${r.rule}\u0000${r.subject}`;
  const current = new Map(findings.map((f) => [key(f), f]));
  const opened: AlertRow[] = [];

  for (const a of open) {
    if (current.has(key(a))) {
      const f = current.get(key(a))!;
      // Still true: refresh the wording (an offline device's minute count
      // changes) and count the sighting, but never re-notify.
      db.prepare(
        `UPDATE alerts SET last_seen = datetime('now'), seen_count = seen_count + 1,
                           message = ?, severity = ?
         WHERE id = ?`,
      ).run(f.message, f.severity, a.id);
      current.delete(key(a));
    } else {
      // Stopped being true. Resolving rather than deleting keeps the history
      // that says a device was offline for an hour last Tuesday.
      db.prepare("UPDATE alerts SET state = 'resolved', resolved_at = datetime('now') WHERE id = ?").run(a.id);
    }
  }

  for (const f of current.values()) {
    const info = db
      .prepare(
        `INSERT INTO alerts (rule, subject, severity, message, state, first_seen, last_seen)
         VALUES (?, ?, ?, ?, 'open', datetime('now'), datetime('now'))`,
      )
      .run(f.rule, f.subject, f.severity, f.message);
    opened.push(db.prepare("SELECT * FROM alerts WHERE id = ?").get(Number(info.lastInsertRowid)) as AlertRow);
  }

  return opened;
});

/** Snoozed alerts wake up on their own once the snooze expires. */
export function expireSnoozes() {
  db.prepare(
    `UPDATE alerts SET state = 'open', snooze_until = NULL
     WHERE state = 'snoozed' AND snooze_until IS NOT NULL AND snooze_until <= datetime('now')`,
  ).run();
}

const WEBHOOK = process.env.FLEET_ALERT_WEBHOOK;

/** One message for the phone: what ntfy calls a title, a body, and how loud. */
export type WebhookMessage = {
  title: string;
  body: string;
  priority?: "default" | "high";
  tags?: string;
  /** ntfy opens this when the notification is tapped; other receivers ignore it. */
  click?: string;
};

/**
 * Post one message to FLEET_ALERT_WEBHOOK, ntfy-shaped (a plain POST body works
 * for ntfy.sh and most webhook receivers). Resolves false rather than throwing:
 * a webhook that is down must never take the collector with it.
 *
 * Exported because alerts are no longer the only thing that goes to the phone
 * -- the night-QA digest (src/findings.ts) uses the same channel, and two
 * copies of these headers would drift the first time ntfy changed one.
 * `url` exists for tests; everything else leaves it to the environment.
 */
export async function sendWebhook(
  msg: WebhookMessage,
  log: (o: object, m: string) => void,
  url: string | undefined = WEBHOOK,
): Promise<boolean> {
  if (!url) return false;
  try {
    const headers: Record<string, string> = {
      "content-type": "text/plain; charset=utf-8",
      // ntfy reads these; other receivers ignore them harmlessly. Header values
      // must be Latin-1 or fetch throws, so anything else is dropped from the
      // title rather than failing the send.
      title: msg.title.replace(/[^\x20-\x7e]/g, ""),
      priority: msg.priority ?? "default",
    };
    if (msg.tags) headers.tags = msg.tags;
    if (msg.click) headers.click = msg.click;
    const res = await fetch(url, { method: "POST", headers, body: msg.body });
    if (!res.ok) log({ status: res.status, title: msg.title }, "webhook rejected");
    return res.ok;
  } catch (e) {
    log({ err: String(e), title: msg.title }, "webhook failed");
    return false;
  }
}

/**
 * Push newly opened alerts somewhere a phone will see them. Unset means the
 * dashboard is the only channel, which is the default.
 */
export async function notify(alerts: AlertRow[], log: (o: object, m: string) => void) {
  if (!WEBHOOK || alerts.length === 0) return;
  for (const a of alerts) {
    await sendWebhook(
      {
        title: `fleet: ${a.rule}`,
        priority: a.severity === "critical" ? "high" : "default",
        tags: a.severity === "critical" ? "rotating_light" : "warning",
        body: a.message,
      },
      log,
    );
  }
}

export const webhookConfigured = () => !!WEBHOOK;
