/**
 * Night-QA findings, checked against a real database in a temp directory.
 *
 * The HTTP surface is exercised by scripts/smoke.ts against a throwaway
 * collector. What is checked here is the part a running collector cannot show
 * on demand: the 24-hour issue cap (a suite cannot wait a day, so timestamps
 * are written directly), filing when ARMED (against a fake GitHub on a
 * loopback port -- nothing here ever reaches the real one), and the digest
 * timer's once-a-day rule, which depends on the wall clock.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, db, openDb } from "./db.js";
import {
  ISSUE_CAP_PER_DAY,
  buildDigest,
  findingDetail,
  getRegression,
  listFindings,
  listRegressions,
  parseRegressionRun,
  parseSince,
  parseVerdictBody,
  recordRegressionRun,
  digestDue,
  digestTick,
  fileIssue,
  localDay,
  precision,
  setVerdict,
  storeFinding,
  validateFinding,
  type IssueOptions,
} from "./findings.js";
import { switchedOff } from "./workloads/explore/index.js";
import type { ExploreFinding } from "./workloads/explore/types.js";

type Check = (name: string, cond: boolean, detail?: string) => void;

const SHA = (c: string) => c.repeat(64);

export function sample(over: Partial<ExploreFinding> = {}): ExploreFinding {
  return {
    fingerprint: "fp-1",
    app: "plants",
    build: "1.0 (1)",
    platform: "android",
    device_id: "emulator-5554",
    job_id: "explore-1",
    mission_id: "add-a-plant",
    check: "frozen",
    severity: "medium",
    title: "Save button does nothing",
    detail: "The screen did not change for 20 s after tapping Save.",
    screen: "scr-1",
    screen_name: "Add plant",
    steps: ["Open the app", "Tap Add", "Tap Save"],
    replay: { kind: "maestro", sha256: SHA("a"), attempts: 2, reproduced: 2 },
    artifacts: { shot: SHA("b") },
    ...over,
  };
}

const DRY: IssueOptions = {
  repos: { plants: "example/plants" },
  armed: false,
  token: undefined,
  api: "http://127.0.0.1:9",
  dashUrl: "http://fleet.test:8788",
  capPerDay: ISSUE_CAP_PER_DAY,
};

async function inTempDb<T>(fn: () => Promise<T> | T): Promise<T> {
  closeDb();
  const dir = mkdtempSync(path.join(tmpdir(), "fleet-findings-test-"));
  openDb(dir);
  try {
    return await fn();
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A loopback HTTP server that records what it is sent and answers `status`. */
async function recorder(status: number, answer: unknown) {
  const got: { url: string; headers: IncomingMessage["headers"]; body: string; method: string }[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      got.push({ url: req.url ?? "", headers: req.headers, body, method: req.method ?? "" });
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { got, url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

export async function runFindingsChecks(check: Check) {
  // --- validation, which needs no database ---
  {
    const ok = validateFinding(sample());
    check("findings: a well-formed finding validates", ok.ok, JSON.stringify(ok));
    const crashNoReplay = validateFinding(sample({ check: "crash", replay: null }));
    check("findings: a crash may come without a replay", crashNoReplay.ok);
    const noReplay = validateFinding(sample({ replay: null }));
    check("findings: anything else without a replay is 422",
      !noReplay.ok && noReplay.status === 422, JSON.stringify(noReplay));
    const zero = validateFinding(sample({ replay: { kind: "maestro", sha256: null, attempts: 3, reproduced: 0 } }));
    check("findings: a replay that reproduced 0 times is 422 with a reason",
      !zero.ok && zero.status === 422 && /0 of 3/.test(zero.error), JSON.stringify(zero));
    const zeroCrash = validateFinding(sample({ check: "crash", replay: { kind: "maestro", sha256: null, attempts: 2, reproduced: 0 } }));
    check("findings: ...including for a crash that sent one", !zeroCrash.ok && zeroCrash.status === 422);
    const unknown = validateFinding({ ...sample(), check: "vibes" });
    check("findings: an unknown check name is 400", !unknown.ok && unknown.status === 400 && /vibes/.test(unknown.error));
    check("findings: dead_control is accepted", validateFinding(sample({ check: "dead_control" })).ok);
    check("findings: names nothing raises are refused (regression, agent_stuck, leash)",
      ["regression", "agent_stuck", "leash"].every((c) => { const v = validateFinding(sample({ check: c as never })); return !v.ok && v.status === 400; }));
    const noFp = validateFinding({ ...sample(), fingerprint: "" });
    check("findings: a missing fingerprint is 400", !noFp.ok && noFp.status === 400 && /fingerprint/.test(noFp.error));
    const big = validateFinding(sample({ detail: "x".repeat(9000) }));
    check("findings: an oversized detail is 400", !big.ok && big.status === 400 && /detail/.test(big.error));
    const manySteps = validateFinding(sample({ steps: Array.from({ length: 101 }, () => "tap") }));
    check("findings: more than 100 steps is 400", !manySteps.ok && manySteps.status === 400);
    const badArt = validateFinding({ ...sample(), artifacts: { photo: SHA("c") } });
    check("findings: an unknown artifact key is 400", !badArt.ok && badArt.status === 400);
    const badSha = validateFinding({ ...sample(), artifacts: { shot: "not-a-hash" } });
    check("findings: an artifact that is not a sha256 is 400", !badSha.ok && badSha.status === 400);
    const over = validateFinding(sample({ replay: { kind: "maestro", sha256: null, attempts: 1, reproduced: 2 } }));
    check("findings: reproduced > attempts is 400", !over.ok && over.status === 400);
  }

  // --- store, dedupe, issues ---
  await inTempDb(() => {
    const first = storeFinding(sample(), DRY);
    check("findings: the first sighting inserts", first.isNew && first.finding.seen_count === 1);
    check("findings: a fully reproduced finding gets a dry-run issue",
      first.issue?.state === "dry_run" && first.issue.dry_run === true && first.issue.repo === "example/plants",
      JSON.stringify(first.issue));
    check("findings: the issue carries the night-qa label and a dashboard link",
      !!first.issue && first.issue.labels.includes("night-qa") &&
      first.issue.body.includes(`http://fleet.test:8788/dash/findings/${first.finding.id}`) &&
      first.issue.body.includes("Tap Save") && first.issue.title.includes("Save button does nothing"));

    const again = storeFinding(
      sample({
        build: "1.0 (2)", job_id: "explore-2", title: "A different wording",
        replay: { kind: "maestro", sha256: SHA("d"), attempts: 3, reproduced: 3 },
        artifacts: { shot: SHA("e"), log: SHA("f"), replay: SHA("d") },
        severity: "high",
      }),
      DRY,
    );
    const f = again.finding;
    check("findings: the same fingerprint merges", !again.isNew && f.id === first.finding.id && f.seen_count === 2);
    check("findings: the new build is added to builds_seen", f.builds_seen.join(",") === "1.0 (1),1.0 (2)", f.builds_seen.join(","));
    check("findings: the original title is kept", f.title === "Save button does nothing");
    check("findings: the replay that reproduced more replaces the old one", f.replay?.reproduced === 3);
    check("findings: the first screenshot is kept, the missing log is filled in",
      f.artifacts.shot === SHA("b") && f.artifacts.log === SHA("f") && f.artifacts.replay === SHA("d"),
      JSON.stringify(f.artifacts));
    check("findings: severity only goes up", f.severity === "high");
    check("findings: a repeat does not compose a second issue", again.issue === null);
    storeFinding(sample({ build: "1.0 (2)", replay: { kind: "maestro", sha256: null, attempts: 2, reproduced: 1 } }), DRY);
    const third = db.prepare("SELECT builds_seen, replay FROM findings WHERE id = ?").get(f.id) as { builds_seen: string; replay: string };
    check("findings: a repeat build is not listed twice, and a weaker replay does not win",
      JSON.parse(third.builds_seen).length === 2 && JSON.parse(third.replay).reproduced === 3);

    const flaky = storeFinding(sample({ fingerprint: "fp-flaky", replay: { kind: "maestro", sha256: null, attempts: 2, reproduced: 1 } }), DRY);
    check("findings: a flaky finding is stored but gets no issue", flaky.isNew && flaky.issue === null && flaky.finding.replay_label === "flaky 1/2");
    const crash = storeFinding(sample({ fingerprint: "fp-crash", check: "crash", replay: null }), DRY);
    check("findings: a crash with no replay gets an issue", crash.issue?.state === "dry_run" && crash.finding.replay_label === "crash log");

    const noRepo = storeFinding(sample({ fingerprint: "fp-other", app: "unmapped" }), DRY);
    check("findings: an app with no mapped repo is recorded as no_repo, still a dry run",
      noRepo.issue?.state === "no_repo" && noRepo.issue.dry_run === true);

    // The cap: plants has 2 issues (fp-1, fp-crash). Three more fill it; the
    // sixth is capped. Then age them all past 24 h and the capped one goes on
    // its next sighting.
    const more = [3, 4, 5].map((n) => storeFinding(sample({ fingerprint: `fp-cap-${n}` }), DRY));
    check("findings: up to five issues a day per app", more.every((m) => m.issue?.state === "dry_run"));
    const sixth = storeFinding(sample({ fingerprint: "fp-cap-6" }), DRY);
    check("findings: the sixth in 24 h is capped", sixth.issue?.state === "capped" && sixth.issue.dry_run === true,
      JSON.stringify(sixth.issue));
    const otherApp = storeFinding(sample({ fingerprint: "fp-cap-other", app: "birds" }), { ...DRY, repos: { birds: "example/birds" } });
    check("findings: the cap is per app", otherApp.issue?.state === "dry_run");
    db.prepare("UPDATE findings SET issue_at = datetime('now', '-25 hours') WHERE issue_state = 'dry_run'").run();
    const retried = storeFinding(sample({ fingerprint: "fp-cap-6", build: "1.0 (3)" }), DRY);
    check("findings: a capped finding is composed again once the day has passed", retried.issue?.state === "dry_run");

    // Verdicts.
    const v = setVerdict(first.finding.id, "real", "confirmed on a Pixel", null);
    check("findings: a verdict is recorded with its note",
      v.ok && v.finding.verdict === "real" && v.finding.verdict_note === "confirmed on a Pixel" && v.finding.status === "triaged");
    const d1 = setVerdict(flaky.finding.id, "duplicate", null, first.finding.id);
    const d2 = setVerdict(crash.finding.id, "duplicate", null, flaky.finding.id);
    check("findings: a duplicate of a duplicate points at the original",
      d1.ok && d2.ok && d2.finding.duplicate_of === first.finding.id, JSON.stringify(d2));
    const self = setVerdict(first.finding.id, "duplicate", null, crash.finding.id);
    check("findings: a finding cannot become a duplicate of its own duplicate", !self.ok && self.status === 400);
    const noTarget = setVerdict(first.finding.id, "duplicate", null, null);
    check("findings: duplicate without duplicate_of is refused", !noTarget.ok);
    const reopened = setVerdict(crash.finding.id, null, null, null);
    check("findings: verdict null reopens", reopened.ok && reopened.finding.status === "open" && reopened.finding.duplicate_of === null);
    check("findings: an unknown verdict is refused", !setVerdict(1, "meh" as never, null, null).ok);
    check("findings: a verdict on a missing finding is 404", (() => { const r = setVerdict(99999, "real", null, null); return !r.ok && r.status === 404; })());
  });

  // --- precision ---
  await inTempDb(() => {
    // visual: 2 real, 8 not a bug, 1 duplicate -> 20% of 10 judged: switched off.
    // goal: 1 real, 2 agent mistakes -> 33%: above the floor anyway.
    // frozen: 0 real, 3 not a bug -> 0%, but only 3 judged: not enough to decide.
    let n = 0;
    const add = (check: ExploreFinding["check"], verdict: string | null, dupOf: number | null = null) => {
      const r = storeFinding(sample({ fingerprint: `p-${n++}`, check }), DRY);
      if (verdict) setVerdict(r.finding.id, verdict as never, null, dupOf);
      return r.finding.id;
    };
    const anchor = add("visual", "real");
    add("visual", "real");
    for (let i = 0; i < 8; i++) add("visual", "not_a_bug");
    add("visual", "duplicate", anchor);
    add("visual", null);
    add("goal", "real");
    add("goal", "agent_mistake");
    add("goal", "agent_mistake");
    for (let i = 0; i < 3; i++) add("frozen", "not_a_bug");

    const p = precision({ min: 10 });
    const cls = (c: string) => p.classes.find((x) => x.check === c)!;
    const visual = cls("visual");
    check("precision: duplicates are excluded from judged", visual.judged === 10 && visual.duplicate === 1 && visual.open === 1,
      JSON.stringify(visual));
    check("precision: real / (real + not_a_bug + agent_mistake)", Math.abs((visual.precision ?? -1) - 0.2) < 1e-9);
    check("precision: under 30% with 10 judged is switched off", visual.disabled);
    check("precision: 1 of 3 is above the floor", Math.abs((cls("goal").precision ?? 0) - 1 / 3) < 1e-9 && !cls("goal").disabled);
    check("precision: 0% of 3 judged is not enough to switch off", cls("frozen").precision === 0 && !cls("frozen").disabled);
    check("precision: min is a parameter", precision({ min: 3 }).classes.find((x) => x.check === "frozen")!.disabled);
    check("precision: the disabled list is what the workload reads",
      p.disabled.length === 1 && p.disabled[0].check === "visual" && p.disabled[0].app === "plants");
    check("precision: filtering by app", precision({ app: "nobody" }).classes.length === 0);
  });

  // --- first runs: a filmed first run that stopped, posted by a recorder outside this repository ---
  await inTempDb(() => {
    const film = (over: Partial<ExploreFinding> = {}) => sample({
      fingerprint: "first_run:plants:ios:without-account:first_plant:stopped", platform: "ios", check: "first_run",
      severity: "high", title: "First run stops at Save your first plant", build: "develop-1a2b3c4",
      job_id: "first-run-1", mission_id: "first-run-without-account", screen: "first_plant", screen_name: "Save your first plant",
      replay: { kind: "none", sha256: null, attempts: 2, reproduced: 2 }, artifacts: {}, ...over,
    });
    const posted = validateFinding(film());
    check("first run: a posted first_run is accepted", posted.ok, JSON.stringify(posted));

    const first = storeFinding(film(), { ...DRY, armed: true, token: "t" });
    check("first run: no GitHub issue is composed, even when filing is armed", first.issue === null && first.finding.issue === null);
    const again = storeFinding(film({ build: "develop-5d6e7f8", job_id: "first-run-2" }), DRY);
    check("first run: the same stop on a later night is the same finding",
      !again.isNew && again.finding.id === first.finding.id && again.finding.seen_count === 2 && again.finding.builds_seen.length === 2);

    const digest = buildDigest(24, "http://fleet.test:8788");
    check("first run: the morning digest leaves it out", digest.total === 0 && !digest.text.includes("First run"), digest.text);

    for (let i = 0; i < 10; i++) {
      const r = storeFinding(film({ fingerprint: `first-${i}` }), DRY);
      setVerdict(r.finding.id, "not_a_bug", null, null);
      const c = storeFinding(sample({ fingerprint: `noise-${i}`, check: "goal" }), DRY);
      setVerdict(c.finding.id, "not_a_bug", null, null);
    }
    const p = precision({ min: 10 });
    const row = p.classes.find((c) => c.check === "first_run")!;
    check("first run: ten wrong ones never switch it off", row.precision === 0 && row.judged === 10 && !row.disabled);
    check("first run: another check with the same record is switched off", p.disabled.length === 1 && p.disabled[0].check === "goal");
    check("first run: the explorer ignores it if an older brain says so",
      switchedOff({ disabled: [{ check: "first_run" }, { check: "goal" }] }).checks.join() === "goal");
  });

  // --- digest ---
  await inTempDb(async () => {
    const empty = buildDigest(12, "http://fleet.test:8788");
    check("digest: nothing new says so", empty.total === 0 && /nothing new/.test(empty.text));

    const a = storeFinding(sample({ fingerprint: "d-1", severity: "high", check: "crash", replay: null, title: "Crash on save" }), DRY);
    storeFinding(sample({ fingerprint: "d-2", title: "Blank list" , check: "blank" }), DRY);
    const old = storeFinding(sample({ fingerprint: "d-3", app: "birds", title: "Old frozen spinner" }), DRY);
    const judged = storeFinding(sample({ fingerprint: "d-4", title: "Not actually a bug" }), DRY);
    const stale = storeFinding(sample({ fingerprint: "d-5", title: "From last week" }), DRY);
    setVerdict(judged.finding.id, "not_a_bug", null, null);
    // d-3 was first seen two days ago and seen again now; d-5 not since.
    db.prepare("UPDATE findings SET first_seen = datetime('now', '-2 days') WHERE id = ?").run(old.finding.id);
    db.prepare("UPDATE findings SET first_seen = datetime('now', '-7 days'), last_seen = datetime('now', '-7 days') WHERE id = ?")
      .run(stale.finding.id);

    const d = buildDigest(12, "http://fleet.test:8788");
    check("digest: counts new and seen-again, leaves out judged and stale", d.total === 3 && d.new === 2 && d.again === 1,
      JSON.stringify({ total: d.total, new: d.new, again: d.again }));
    check("digest: grouped by app", d.apps.map((x) => x.app).join(",") === "birds,plants");
    check("digest: the text names the apps, the titles and the link",
      /plants: 2 \(2 new, 0 again\)/.test(d.text) && /birds: 1 \(0 new, 1 again\)/.test(d.text) &&
      d.text.includes("[high] crash: Crash on save on Add plant (crash log)") &&
      d.text.includes("Triage: http://fleet.test:8788/dash/findings?status=open"), d.text);
    check("digest: high severity first", d.apps[1].top[0].id === a.finding.id);
    check("digest: judged-not-a-bug is left out", !d.text.includes("Not actually a bug"));

    // A skip is a job that ran nothing: its own count and its own line, with
    // the schedule and the reason, never folded into done.
    const job = (id: string, status: string, err: string | null) =>
      db.prepare(
        "INSERT INTO jobs (job_id, executor, workload, spec, status, last_error, finished_at) VALUES (?, 'host', 'tvloop', '{}', ?, ?, datetime('now'))",
      ).run(id, status, err);
    job("nightly-ok-202610150230", "done", null);
    job("nightly-ui-smoke-202610150230", "failed", 'smoke: Assertion is false: "Fleet Runner" is visible');
    job("nightly-tvloop-hardware-202610150630", "skipped", "skipped: no Roku developer password on this host");
    job("explore-tv-202610150300--sim-a", "skipped", "skipped: no device matches this job on ultra");
    job("explore-tv-202610150300--sim-b", "skipped", "skipped: no device matches this job on ultra");
    const withJobs = buildDigest(12, "http://fleet.test:8788");
    check("digest: jobs are counted done, failed and skipped",
      withJobs.jobs.done === 1 && withJobs.jobs.failed === 1 && withJobs.jobs.skipped === 3, JSON.stringify(withJobs.jobs));
    check("digest: the skip line says nothing ran", withJobs.text.includes("Jobs, last 12h: 1 done, 1 failed, 3 skipped (nothing ran)."), withJobs.text);
    check("digest: and names what skipped and why, by schedule",
      withJobs.text.includes("- skipped: explore-tv x2 (no device matches this job on ultra)") &&
        withJobs.text.includes("- skipped: nightly-tvloop-hardware (no Roku developer password on this host)"), withJobs.text);

    // The timer.
    const at7 = new Date(2026, 9, 3, 7, 0);
    check("digest timer: not before HH:MM", !digestDue(new Date(2026, 9, 3, 6, 59), "07:00", null));
    check("digest timer: due at HH:MM", digestDue(at7, "07:00", null));
    check("digest timer: not twice in a day", !digestDue(new Date(2026, 9, 3, 9, 0), "07:00", localDay(at7)));
    check("digest timer: due again the next day", digestDue(new Date(2026, 9, 4, 7, 5), "07:00", localDay(at7)));

    const hook = await recorder(200, {});
    try {
      const log = () => {};
      const off = await digestTick(at7, { at: "07:00", hours: 12, webhook: undefined, dashUrl: "http://fleet.test:8788", log });
      check("digest timer: no webhook, no run", !off.ran && hook.got.length === 0);
      const opts = { at: "07:00", hours: 12, webhook: hook.url, dashUrl: "http://fleet.test:8788", log };
      const now = new Date();
      const early = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0);
      const r1 = await digestTick(new Date(now.getTime()), { ...opts, at: "00:00" });
      check("digest timer: sends once when due", r1.sent && hook.got.length === 1, JSON.stringify(r1));
      check("digest timer: the body is the digest text, ntfy-shaped",
        hook.got[0]?.body.includes("Crash on save") && hook.got[0]?.headers.title === "fleet: night QA" &&
        hook.got[0]?.headers.click === "http://fleet.test:8788/dash/findings?status=open");
      const r2 = await digestTick(new Date(now.getTime() + 60_000), { ...opts, at: "00:00" });
      check("digest timer: and not again the same day", !r2.ran && hook.got.length === 1);
      // Nothing new: a fresh day whose window holds nothing is recorded, not sent.
      db.prepare("UPDATE findings SET last_seen = datetime('now', '-3 days')").run();
      const tomorrow = new Date(early.getTime() + 36 * 3600_000);
      const r3 = await digestTick(tomorrow, { ...opts, at: "00:00", hours: 1 });
      const row = db.prepare("SELECT count, posted FROM findings_digests WHERE day = ?").get(localDay(tomorrow)) as
        { count: number; posted: number } | undefined;
      check("digest timer: nothing new is not sent", r3.ran && !r3.sent && hook.got.length === 1 && row?.count === 0 && row.posted === 0);
    } finally {
      await hook.close();
    }
  });

  // --- filing, armed, against a fake GitHub ---
  await inTempDb(async () => {
    const gh = await recorder(201, { html_url: "https://github.example/example/plants/issues/7", number: 7 });
    try {
      const armed: IssueOptions = { ...DRY, armed: true, token: "test-token", api: gh.url };
      const r = storeFinding(sample({ fingerprint: "gh-1" }), armed);
      check("issues: armed and authenticated, the plan is pending rather than a dry run",
        r.issue?.state === "pending" && r.issue.dry_run === false);
      const filed = await fileIssue(r.finding.id, r.issue!, armed);
      const req = gh.got[0];
      check("issues: it POSTs to /repos/{owner}/{repo}/issues and nothing else",
        gh.got.length === 1 && req.method === "POST" && req.url === "/repos/example/plants/issues", JSON.stringify(req?.url));
      const sent = JSON.parse(req?.body ?? "{}");
      check("issues: with the title, body and night-qa label",
        sent.title === r.issue!.title && sent.body === r.issue!.body && sent.labels?.[0] === "night-qa");
      check("issues: authenticated with the token", req?.headers.authorization === "Bearer test-token");
      check("issues: the url is stored", filed.state === "filed" && filed.url === "https://github.example/example/plants/issues/7" && filed.number === 7);
      const stored = db.prepare("SELECT issue_state FROM findings WHERE id = ?").get(r.finding.id) as { issue_state: string };
      check("issues: and the row says filed", stored.issue_state === "filed");

      const armedNoToken = storeFinding(sample({ fingerprint: "gh-2" }), { ...armed, token: undefined });
      check("issues: armed without a token stays a dry run", armedNoToken.issue?.state === "dry_run");
    } finally {
      await gh.close();
    }
    const down = await recorder(500, { message: "nope" });
    try {
      const armed: IssueOptions = { ...DRY, armed: true, token: "t", api: down.url };
      const r = storeFinding(sample({ fingerprint: "gh-3" }), armed);
      const failed = await fileIssue(r.finding.id, r.issue!, armed);
      check("issues: a GitHub error is recorded as failed, with the status", failed.state === "failed" && /500/.test(failed.detail));
      const again = storeFinding(sample({ fingerprint: "gh-3", build: "2" }), armed);
      check("issues: a failed filing is not retried (it may have been created)", again.issue === null && down.got.length === 1);
    } finally {
      await down.close();
    }
  });

  // --- fixed, the verdict history, and a finding becoming a regression test ---
  await inTempDb(() => {
    const FLOW = "appId: com.example.plants\nname: \"Save does nothing\"\n---\n- launchApp:\n    clearState: true\n- tapOn:\n    point: \"50%,90%\"\n";
    const store = new Map<string, string>([[SHA("a"), FLOW]]);
    const read = (sha: string) => store.get(sha) ?? null;
    const who = { actor: "taylor", source: "test" };

    const crash = storeFinding(sample({ fingerprint: "r-crash", check: "crash" }), DRY).finding;
    const early = setVerdict(crash.id, "fixed", "too soon", null, { who, readArtifact: read });
    check("regressions: fixed before real is refused with 409", !early.ok && early.status === 409 && /after real/.test(early.error), JSON.stringify(early));

    const real = setVerdict(crash.id, "real", "seen it", null, { who, readArtifact: read });
    check("regressions: real keeps the replay flow as a candidate",
      real.ok && real.regression?.state === "candidate" && real.regression.flow === FLOW && real.regression.kind === "maestro"
        && real.regression.asserts === "no_crash" && /candidate/.test(real.change ?? ""), JSON.stringify(real));
    check("regressions: a candidate is not in the active list", listRegressions({ app: "plants" }).ok &&
      (listRegressions({ app: "plants" }) as { items: unknown[] }).items.length === 0);
    const fixed = setVerdict(crash.id, "fixed", "PR #12", null, { who, readArtifact: read });
    check("regressions: fixed after real makes it active",
      fixed.ok && fixed.finding.verdict === "fixed" && fixed.regression?.state === "active" && fixed.regression.activated_at !== null);
    const active = listRegressions({ app: "plants", platform: "android" });
    check("regressions: the nightly's pull lists it with its flow",
      active.ok && active.items.length === 1 && active.items[0].finding_id === crash.id && active.items[0].flow === FLOW);
    check("regressions: listing refuses a state it does not know", !listRegressions({ state: "sideways" }).ok);
    check("regressions: fixed counts as real in precision", precision({ app: "plants" }).classes.find((c) => c.check === "crash")?.real === 1);

    const job = { job_id: "nightly-ui-1", device_id: "pixel", build: "1.1 (5)", detail: "" };
    const passed = recordRegressionRun(crash.id, { ...job, outcome: "passed", detail: "no crash" });
    check("regressions: a pass is recorded and changes nothing else",
      passed.ok && !passed.reopened && passed.finding.verdict === "fixed" && passed.regression.runs === 1 && passed.regression.last_outcome === "passed");
    const back = recordRegressionRun(crash.id, { ...job, job_id: "nightly-ui-2", outcome: "reproduced", detail: "the app crashed again during the flow: NPE" });
    check("regressions: reproduced reopens the finding, counts it and adds the build",
      back.ok && back.reopened && back.finding.verdict === null && back.finding.status === "open" && back.finding.seen_count === crash.seen_count + 1
        && back.finding.builds_seen.includes("1.1 (5)") && back.regression.state === "active", JSON.stringify(back));
    const twice = recordRegressionRun(crash.id, { ...job, job_id: "nightly-ui-2", device_id: "galaxy", outcome: "reproduced", detail: "again" });
    check("regressions: a second device in the same job does not reopen it twice", twice.ok && !twice.reopened && twice.finding.seen_count === crash.seen_count + 1);
    check("regressions: a run for a finding with no test is 404", (() => {
      const r = recordRegressionRun(99999, { ...job, outcome: "passed" }); return !r.ok && r.status === 404;
    })());

    const detail = findingDetail(crash.id, read)!;
    const events = detail.history.map((h) => `${h.event}:${h.verdict ?? "-"}`).join(",");
    check("history: every verdict and the regression, in order", events === "verdict:real,verdict:fixed,regressed:-", events);
    check("history: says which build it regressed on and who judged it",
      /regressed on build 1\.1 \(5\)/.test(detail.history[2].note ?? "") && detail.history[0].actor === "taylor", JSON.stringify(detail.history));
    check("detail: the replay flow is inline, and the evidence links to /api/v1",
      detail.replay_flow?.text === FLOW && detail.evidence.some((e) => e.role === "shot" && e.url === `/api/v1/artifacts/${SHA("b")}/content`),
      JSON.stringify(detail.replay_flow));
    check("detail: counts", detail.counts.seen === crash.seen_count + 1 && detail.counts.regression_runs === 3, JSON.stringify(detail.counts));

    const refixed = setVerdict(crash.id, "fixed", "PR #13", null, { readArtifact: read });
    check("regressions: a regressed finding may be marked fixed again directly", refixed.ok && refixed.regression?.state === "active");
    const retired = setVerdict(crash.id, "not_a_bug", null, null, { readArtifact: read });
    check("regressions: not_a_bug retires an active test", retired.ok && retired.regression?.state === "retired" && /retired/.test(retired.change ?? ""));
    const again = setVerdict(crash.id, "real", null, null, { readArtifact: read });
    check("regressions: real brings a retired test back as a candidate", again.ok && again.regression?.state === "candidate");

    const gone = storeFinding(sample({ fingerprint: "r-gone", replay: { kind: "maestro", sha256: SHA("9"), attempts: 2, reproduced: 2 }, artifacts: {} }), DRY).finding;
    const noFlow = setVerdict(gone.id, "real", null, null, { readArtifact: read });
    check("regressions: real with no stored flow says why and keeps no test",
      noFlow.ok && noFlow.regression === null && /not in the artifact store/.test(noFlow.change ?? ""), JSON.stringify(noFlow));
    const fixedNoFlow = setVerdict(gone.id, "fixed", null, null, { readArtifact: read });
    check("regressions: fixed with no flow is still recorded", fixedNoFlow.ok && fixedNoFlow.finding.verdict === "fixed" && getRegression(gone.id) === null);

    // A finding marked real before regressions existed goes straight to active on fixed.
    const legacy = storeFinding(sample({ fingerprint: "r-legacy", check: "frozen" }), DRY).finding;
    db.prepare("UPDATE findings SET verdict = 'real' WHERE id = ?").run(legacy.id);
    const lf = setVerdict(legacy.id, "fixed", null, null, { readArtifact: read });
    check("regressions: fixed on a pre-regression real finding makes an active test", lf.ok && lf.regression?.state === "active" && lf.regression.asserts === "replays");

    // Filters.
    const fixedOnly = listFindings({ verdict: "fixed" });
    check("list: the verdict filter", fixedOnly.ok && fixedOnly.body.findings.every((f) => f.verdict === "fixed") && fixedOnly.body.total === 2,
      JSON.stringify(fixedOnly.ok && fixedOnly.body.total));
    check("list: a bad verdict filter is refused", !listFindings({ verdict: "meh" }).ok);
    const page2 = listFindings({ limit: 1, offset: 1 });
    check("list: offset pages, total counts every match", page2.ok && page2.body.findings.length === 1 && page2.body.total === 3);
    check("list: rows carry their regression state", fixedOnly.ok && fixedOnly.body.findings.some((f) => f.regression?.state === "active"));
    check("list: since accepts a span", listFindings({ since: "24h" }).ok && !listFindings({ since: "yesterday-ish" }).ok);
  });

  // --- small parsers ---
  {
    const now = new Date("2026-10-15T12:00:00Z");
    check("since: 24h is a day back", parseSince("24h", now)?.toISOString() === "2026-10-14T12:00:00.000Z");
    check("since: 7d and 90m", parseSince("7d", now)?.toISOString() === "2026-10-08T12:00:00.000Z" && parseSince("90m", now)?.toISOString() === "2026-10-15T10:30:00.000Z");
    check("since: ISO passes through, nonsense is null", parseSince("2026-10-01", now) !== null && parseSince("soon", now) === null);
    const vb = parseVerdictBody({ verdict: "fixed", note: "  PR #9 " });
    check("verdict body: fixed and a trimmed note", vb.ok && vb.verdict === "fixed" && vb.note === "PR #9");
    check("verdict body: missing verdict, bad verdict, bad duplicate_of are refused",
      !parseVerdictBody({}).ok && !parseVerdictBody({ verdict: "meh" }).ok && !parseVerdictBody({ verdict: "duplicate", duplicate_of: "x" }).ok);
    const run = parseRegressionRun({ job_id: "j", device_id: "d", outcome: "reproduced" });
    check("regression run: build defaults to installed", run.ok && run.run.build === "installed");
    check("regression run: an unknown outcome is refused", !parseRegressionRun({ job_id: "j", device_id: "d", outcome: "meh" }).ok);
  }

  // --- the migration: a database whose findings table predates `fixed` ---
  {
    closeDb();
    const dir = mkdtempSync(path.join(tmpdir(), "fleet-findings-migrate-"));
    try {
      mkdirSync(dir, { recursive: true });
      const seed = new DatabaseSync(path.join(dir, "fleet.db"));
      seed.exec(`CREATE TABLE findings (
        id INTEGER PRIMARY KEY AUTOINCREMENT, fingerprint TEXT NOT NULL UNIQUE, app TEXT NOT NULL, build TEXT NOT NULL,
        platform TEXT NOT NULL, device_id TEXT NOT NULL, job_id TEXT NOT NULL, last_job_id TEXT, mission_id TEXT NOT NULL,
        check_name TEXT NOT NULL, subclass TEXT, severity TEXT NOT NULL CHECK (severity IN ('high','medium','low')),
        title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', screen TEXT NOT NULL DEFAULT '', screen_name TEXT NOT NULL DEFAULT '',
        steps TEXT NOT NULL DEFAULT '[]', replay TEXT, artifacts TEXT NOT NULL DEFAULT '{}',
        first_seen TEXT NOT NULL DEFAULT (datetime('now')), last_seen TEXT NOT NULL DEFAULT (datetime('now')),
        seen_count INTEGER NOT NULL DEFAULT 1, builds_seen TEXT NOT NULL DEFAULT '[]',
        verdict TEXT CHECK (verdict IS NULL OR verdict IN ('real','duplicate','not_a_bug','agent_mistake')),
        verdict_note TEXT, verdict_at TEXT, duplicate_of INTEGER, issue TEXT, issue_state TEXT, issue_at TEXT)`);
      seed.exec(`INSERT INTO findings (fingerprint, app, build, platform, device_id, job_id, mission_id, check_name, severity, title, verdict, verdict_note, verdict_at)
                 VALUES ('old-1', 'plants', '1', 'android', 'd', 'j', 'm', 'crash', 'high', 'Old crash', 'real', 'from before', '2026-10-01 08:00:00')`);
      seed.close();
      openDb(dir);
      const r = setVerdict(1, "fixed", null, null, { readArtifact: () => null });
      check("migration: an old database accepts fixed", r.ok && r.finding.verdict === "fixed", JSON.stringify(r));
      const h = findingDetail(1, () => null)!.history;
      check("migration: the verdict given before history existed is in the history",
        h.length === 2 && h[0].verdict === "real" && h[0].note === "from before" && h[0].at === "2026-10-01T08:00:00Z", JSON.stringify(h));
    } finally {
      closeDb();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
