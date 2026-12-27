// The night that collects what pull requests owe a real phone.
//
// A merged pull request may say `Device: owed — <what to try, in one
// sentence>`. This reads those lines, has the explorer try each one on a real
// phone once a build has the change, and keeps one comment per pull request
// with the answers: works, does not work, or could not be tried. The rules an
// answer has to pass are in src/workloads/explore/owed.ts.
//
//   npx tsx scripts/owed-lines.ts --config <file> [--warm "<cmd>"] [--release "<cmd>" | none]
//     [--until 07:30] [--max-minutes N] [--no-post] [--dry-run]
//   npx tsx scripts/owed-lines.ts --ledger
//
// --dry-run reads GitHub and the brain and prints what it would queue and
// post. It queues, posts, warms and writes nothing, the state file included.
// --no-post does the night but only prints the comments; the next run without
// it posts them. --ledger prints every line with its answer and picture.
//
// GitHub is reached through `gh`, with whatever login the host already has;
// this never sees a token. A pull request's text reaches `gh` only inside a
// JSON body on stdin.
//
// Env: OWED_CONFIG, OWED_STATE_DIR (default ~/.fleet/owed-lines), OWED_GH (the
// gh to run), FLEET_URL (the brain), and HARNESS_GATEWAY / HARNESS_KEY, which
// the night queue sets and the judge is asked through.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { NIGHT, lastLine, nightEnd, nightManifestMinutes, nightStart, releaseCommand, warmRefusedForMemory } from "../src/workloads/explore/night.js";
import {
  MARKER, NEED_WORDS, cardFor, comment, commitsIn, didNotRun, installRefusal, isClaim, jobAppKey, jobFor, lineId, missionId, modelSaid, needOf, parseOwed, readConfig, readRow,
  settleClaim, tally, type Claim, type MissionRow, type Outcome, type OwedApp, type OwedConfig, type OwedLine,
} from "../src/workloads/explore/owed.js";

const run = promisify(execFile);
const STARTED = new Date(Date.now() - process.uptime() * 1000);
const a = process.argv.slice(2);
const arg = (k: string) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
const BASE = (process.env.FLEET_URL ?? "http://127.0.0.1:18788").replace(/\/+$/, "");
const STATE_DIR = process.env.OWED_STATE_DIR ?? path.join(os.homedir(), ".fleet", "owed-lines");
const STATE_FILE = path.join(STATE_DIR, "state.json");
const GH = process.env.OWED_GH ?? "gh";
const POLL_MS = Number(process.env.OWED_POLL_MS ?? 20_000);
const DRY = a.includes("--dry-run");
const NO_POST = a.includes("--no-post");
const DAY = 86_400_000;
const log = (m: string) => console.log(`[owed-lines ${new Date().toTimeString().slice(0, 8)}] ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (e: unknown) => (e as Error).message ?? String(e);

// --- the state on this host ------------------------------------------------

type Pending = { app: string; build?: string; build_sha256: string; cards: string; queued_at: string; lines: Record<string, string> };
type State = {
  schema: 1;
  /** Per app: when its pull requests were last listed. */
  listed: Record<string, string>;
  /** The ledger: every line ever read, by id. */
  lines: Record<string, OwedLine>;
  /** Jobs whose report has not been read to the end yet: mission id to line id. */
  jobs: Record<string, Pending>;
  comments: Record<string, { id: number; hash: string }>;
  /** `repo:merge...build` to whether that build has that merge. It never changes. */
  contains: Record<string, boolean>;
};

function loadState(): State {
  if (!existsSync(STATE_FILE)) return { schema: 1, listed: {}, lines: {}, jobs: {}, comments: {}, contains: {} };
  // An unreadable ledger stops the night: starting over would try and post everything again.
  const s = JSON.parse(readFileSync(STATE_FILE, "utf8")) as State;
  if (s.schema !== 1) throw new Error(`${STATE_FILE} is schema ${String(s.schema)}, not 1`);
  return s;
}
function save(s: State): void {
  if (DRY) return;
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(s, null, 1));
  renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
}

/** One run at a time: two would each see the same line as owed. */
function lock(): () => void {
  mkdirSync(STATE_DIR, { recursive: true });
  const file = path.join(STATE_DIR, "lock");
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST" || attempt > 0) throw new Error(`another run holds ${file}`);
      const pid = Number(readFileSync(file, "utf8"));
      let alive = false;
      try { process.kill(pid, 0); alive = pid > 0; } catch { /* gone */ }
      if (alive) throw new Error(`another run (pid ${pid}) is working on these lines`);
      rmSync(file, { force: true });
    }
  }
}

// --- GitHub and the brain --------------------------------------------------

/** One `gh api` call. Arguments are this script's own; anything a person wrote goes in `body`. */
function gh<T>(endpoint: string, o: { method?: string; body?: unknown; jq?: string } = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    const args = ["api", endpoint, ...(o.method ? ["--method", o.method] : []), ...(o.jq ? ["--jq", o.jq] : []), ...(o.body ? ["--input", "-"] : [])];
    const p = spawn(GH, args, { stdio: ["pipe", "pipe", "pipe"], timeout: 60_000 });
    const out: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (c: Buffer) => out.push(c));
    p.stderr.on("data", (c: Buffer) => { err += c; });
    p.stdin.on("error", () => { /* it exited before reading; its exit code says why */ });
    p.on("error", (e) => reject(new Error(`cannot run ${GH}: ${e.message}`)));
    p.on("close", (code) => {
      if (code !== 0) return reject(new Error(`GitHub: ${endpoint.split("?")[0]}: ${lastLine(err).slice(0, 200) || `exit ${code}`}`));
      try { resolve(JSON.parse(Buffer.concat(out).toString("utf8")) as T); }
      catch { reject(new Error(`GitHub: ${endpoint.split("?")[0]}: the answer was not JSON`)); }
    });
    p.stdin.end(o.body ? JSON.stringify(o.body) : undefined);
  });
}

/** A read, tried three times: this host's network drops a connection now and then. A write is not repeated here, or it could be made twice. */
async function read<T>(endpoint: string, jq: string): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await gh<T>(endpoint, { jq }); }
    catch (e) {
      if (attempt >= 3 || !/timeout|timed out|TLS|EOF|connection|HTTP 5\d\d/i.test(msg(e))) throw e;
      await sleep(POLL_MS / 4 * attempt);
    }
  }
}

type Merged = { number: number; user: string | null; body: string | null };
type Pull = { merged_at: string; merge: string | null; head: string | null; private: boolean };

/**
 * Pull requests merged into the app's branch since `since`. A search, because
 * the plain list cannot be asked for merged ones and sorts by last touched:
 * on a busy repository it took eight pages to find 56.
 */
async function mergedSince(app: OwedApp, since: Date): Promise<Merged[]> {
  const q = `repo:${app.repo} is:pr is:merged base:${app.base} merged:>=${since.toISOString().slice(0, 19)}Z`;
  const out: Merged[] = [];
  for (let page = 1; ; page++) {
    const got = await read<{ incomplete: boolean; total: number; items: Merged[] }>(
      `search/issues?q=${encodeURIComponent(q)}&per_page=100&page=${page}`,
      "{incomplete:.incomplete_results,total:.total_count,items:[.items[]|{number,user:.user.login,body}]}");
    // A partial answer must not count as "listed": its missing lines would never be read.
    if (got.incomplete) throw new Error(`GitHub: ${app.repo}: the search came back incomplete`);
    if (got.total > 1000) throw new Error(`GitHub: ${app.repo}: more than 1,000 pull requests since ${since.toISOString().slice(0, 10)}`);
    out.push(...got.items);
    if (got.items.length < 100) return out;
  }
}

async function brain<T>(p: string, o: { method?: string; body?: unknown } = {}): Promise<{ status: number; json: T }> {
  const res = await fetch(`${BASE}${p}`, {
    method: o.method ?? "GET", signal: AbortSignal.timeout(30_000),
    headers: {
      ...(o.body ? { "content-type": "application/json" } : {}),
      ...(process.env.FLEET_DASH_TOKEN ? { "x-fleet-token": process.env.FLEET_DASH_TOKEN } : {}),
      ...(process.env.FLEET_TOKEN ? { authorization: `Bearer ${process.env.FLEET_TOKEN}` } : {}),
    },
    ...(o.body ? { body: JSON.stringify(o.body) } : {}),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) as T };
}

type Build = { sha256: string; build: string | null; platform: string | null; channel?: string | null };

/** The newest merged build of an app; a pull request's own build is not one. */
async function newestBuild(app: OwedApp): Promise<Build | null> {
  const r = await brain<{ artifacts?: Build[] }>(`/api/artifacts?app=${encodeURIComponent(app.artifact)}&per_page=20`);
  if (r.status !== 200) throw new Error(`the brain answered ${r.status} for ${app.artifact}'s builds`);
  return r.json.artifacts?.find((x) => x.channel !== "pr") ?? null;
}

/** Whether `build` was made from a commit that has `merge` in its history. */
async function hasMerge(s: State, repo: string, merge: string, build: string | null): Promise<boolean> {
  if (!merge) return false;
  for (const commit of commitsIn(build)) {
    const key = `${repo}:${merge}...${commit}`;
    if (s.contains[key] === undefined) {
      try {
        const r = await read<{ status: string }>(`repos/${repo}/compare/${merge}...${commit}?per_page=1`, "{status}");
        s.contains[key] = r.status === "ahead" || r.status === "identical";
      } catch (e) {
        // No such commit: the label's word was not a commit after all.
        if (!/HTTP 404|HTTP 422|not found/i.test(msg(e))) throw e;
        s.contains[key] = false;
      }
    }
    if (s.contains[key]) return true;
  }
  return false;
}

// --- the night -------------------------------------------------------------

const problems: string[] = [];
/** Something a person should see. A limit or a busy phone is not: tomorrow's run settles it. */
const problem = (m: string) => {
  log(m);
  if (!/rate limit/i.test(m)) problems.push(m);
};

function answer(line: OwedLine, o: Outcome, cfg: OwedConfig, extra: Partial<OwedLine> = {}): void {
  // Evidence of an earlier night does not belong to this answer.
  for (const k of ["picture", "sheet", "detail", "explorer_said", "waiting"] as const) delete line[k];
  Object.assign(line, extra, { answer: o.answer, reason: o.reason, answered_at: new Date().toISOString(), ...(o.detail ? { detail: o.detail } : {}) });
  line.state = o.again && line.tries < cfg.max_tries ? "owed" : "answered";
  log(`${line.repo}#${line.pr}: ${o.answer}: ${o.reason}${o.detail ? ` [${o.detail}]` : ""}`);
}

/** Read the pull requests and put every new line on the ledger. */
async function collect(s: State, cfg: OwedConfig): Promise<void> {
  for (const app of cfg.apps) {
    const now = new Date();
    const last = s.listed[app.key];
    // A day of overlap: a pull request is merged while a run is listing them.
    const since = new Date(last ? Date.parse(last) - DAY : now.getTime() - cfg.first_run_days * DAY);
    let pulls: Merged[];
    try { pulls = await mergedSince(app, since); }
    catch (e) { problem(`${app.key}: ${msg(e)}; its pull requests are read next time`); continue; }
    const authors = new Set(app.authors.map((x) => x.toLowerCase()));
    let found = 0, others = 0, missed = false;
    for (const p of pulls) {
      const { lines, ignored } = parseOwed(p.body);
      if (!authors.has((p.user ?? "").toLowerCase())) { others += lines.length; continue; }
      if (ignored) log(`${app.repo}#${p.number}: ${ignored} line(s) past the tenth ignored`);
      const ids = new Set<string>();
      let pull: Pull | undefined;
      for (const l of lines) {
        const id = lineId(app.repo, p.number, l.text);
        ids.add(id);
        found++;
        if (s.lines[id] && s.lines[id].state !== "withdrawn") continue;
        try {
          pull ??= await read<Pull>(`repos/${app.repo}/pulls/${p.number}`, "{merged_at,merge:.merge_commit_sha,head:.head.sha,private:.base.repo.private}");
        } catch (e) { missed = true; problem(`${app.repo}#${p.number}: ${msg(e)}; it is read next time`); break; }
        const line: OwedLine = {
          id, app: app.key, repo: app.repo, pr: p.number, private: pull.private, merge_sha: pull.merge ?? "", head_sha: pull.head ?? "", merged_at: pull.merged_at,
          text: l.text, state: "owed", tries: 0,
        };
        s.lines[id] = line;
        const need = needOf(l.text);
        if (l.tooLong) answer(line, { answer: "could not be tried", reason: "The line is longer than one short sentence, so the lab did not guess at it.", again: false }, cfg);
        else if (need) answer(line, { answer: "could not be tried", reason: NEED_WORDS[need], again: false }, cfg);
      }
      for (const l of Object.values(s.lines)) {
        if (!missed && l.repo === app.repo && l.pr === p.number && l.state === "owed" && !ids.has(l.id)) l.state = "withdrawn";
      }
    }
    if (!missed) s.listed[app.key] = now.toISOString();
    log(`${app.key}: ${pulls.length} pull request(s) merged into ${app.base} since ${since.toISOString().slice(0, 16)}Z, ${found} owed line(s)${others ? `; ${others} by other authors left alone` : ""}`);
  }
  save(s);
}

type Batch = { app: OwedApp; build: Build; lines: OwedLine[] };

/** Tonight's lines, oldest pull request first: those whose app has a build with the change, up to the night's limit. */
async function choose(s: State, cfg: OwedConfig): Promise<Batch[]> {
  const ready: { app: OwedApp; build: Build; line: OwedLine }[] = [];
  for (const app of cfg.apps) {
    const owed = Object.values(s.lines).filter((l) => l.app === app.key && l.state === "owed");
    if (!owed.length) continue;
    try {
      const build = await newestBuild(app);
      if (build?.platform && build.platform !== app.device.platform) throw new Error(`the newest ${app.artifact} build is for ${build.platform}, not ${app.device.platform}`);
      for (const line of owed) {
        // Or the pull request's own last commit. nightly-builds.sh names a build
        // after the last commit that changed the app's folder, and for a pull
        // request merged with a merge commit that can be the branch's commit,
        // which has the change and not the merge.
        if (build && (await hasMerge(s, app.repo, line.merge_sha, build.build) || await hasMerge(s, app.repo, line.head_sha, build.build))) { delete line.waiting; ready.push({ app, build, line }); continue; }
        line.waiting = `waiting for a build: ${!build ? "the lab has none" : commitsIn(build.build).length ? `the newest, ${build.build}, does not have this change` : `the newest, ${build.build ?? "unnamed"}, does not name a commit`}`;
        log(`${line.repo}#${line.pr}: ${line.waiting}`);
      }
    } catch (e) { problem(`${app.key}: ${msg(e)}; its lines stay owed`); }
  }
  const tonight = nightStart(new Date()).getTime();
  const used = Object.values(s.lines).filter((l) => l.queued_at && Date.parse(l.queued_at) >= tonight).length;
  const room = Math.max(0, cfg.max_lines - used);
  ready.sort((x, y) => x.line.merged_at.localeCompare(y.line.merged_at) || x.line.id.localeCompare(y.line.id));
  if (ready.length > room) log(`${ready.length} line(s) could be tried; ${room} tonight, the rest wait for the next night`);
  const batches: Batch[] = [];
  for (const r of ready.slice(0, room)) {
    const b = batches.find((x) => x.app === r.app);
    if (b) b.lines.push(r.line);
    else batches.push({ app: r.app, build: r.build, lines: [r.line] });
  }
  save(s);
  return batches;
}

/** Why the phone cannot be used now, or null. Asked first, so a missing phone costs no model and no try. */
async function phoneProblem(app: OwedApp, waitMin: number): Promise<string | null> {
  const d = app.device;
  const until = Date.now() + waitMin * 60_000;
  type Seen = { status?: string; platform?: string; reserved_for?: string | null; lock?: { job_id?: string } | null };
  let r = await brain<Seen>(`/api/devices/${encodeURIComponent(d.id)}`);
  // An exclusive job does not wait for a phone that is in use: it ends having tried nothing.
  while (r.json.lock && Date.now() < until) {
    await sleep(POLL_MS);
    r = await brain<Seen>(`/api/devices/${encodeURIComponent(d.id)}`);
  }
  if (r.status !== 200) return `the brain does not know ${d.name}`;
  if (r.json.status !== "online") return `${d.name} is ${r.json.status ?? "not online"}`;
  if (r.json.lock) return `${d.name} is in use by ${r.json.lock.job_id ?? "another job"}`;
  if (r.json.platform !== d.platform) return `${d.name} is ${r.json.platform ?? "of no known platform"}, not ${d.platform}`;
  if (r.json.reserved_for && r.json.reserved_for !== d.reservation) return `${d.name} is reserved for ${r.json.reserved_for}`;
  return null;
}

type JobReport = { status: string; last_error?: string | null; results?: { payload?: { missions?: MissionRow[]; error?: string } }[] };
const OVER = ["done", "failed", "cancelled", "skipped"];
type Judge = (png: Buffer, tried: string, claim: Claim, screen: string[]) => Promise<{ shows: boolean; seen: string; error?: string }>;

async function file(sha: string): Promise<Buffer | null> {
  if (!/^[0-9a-f]{64}$/.test(sha)) return null;
  const res = await fetch(`${BASE}/artifacts/${sha}`, { signal: AbortSignal.timeout(30_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`the brain answered ${res.status} for a run's file`);
  return Buffer.from(await res.arrayBuffer());
}

/** A run's file, when it is a picture. */
async function artifact(sha: string): Promise<Buffer | null> {
  const b = await file(sha);
  return b?.subarray(1, 4).toString("latin1") === "PNG" ? b : null;
}

/** Keep the proof: a run's own pictures are cleaned up after seven days, and a comment outlives that. */
async function keep(sha: string, why: string): Promise<void> {
  const r = await brain(`/api/artifacts/${sha}/pin`, { method: "POST", body: { pinned: true, reason: why } });
  if (r.status !== 200) throw new Error(`the brain answered ${r.status} when asked to keep a picture`);
}

/** What the phone listed on the run's last screen. Empty when its executor is from before that was kept. */
async function endScreen(row: MissionRow): Promise<string[]> {
  const kept = await file(row.artifacts?.trajectory ?? "");
  try {
    const lines = kept && (JSON.parse(kept.toString("utf8")) as { end_screen?: unknown }).end_screen;
    return Array.isArray(lines) ? lines.map(String) : [];
  } catch { return []; }
}

/** Turn a finished job into answers. Leaves the job on the books while a picture could not be judged. */
async function settle(s: State, cfg: OwedConfig, jobId: string, judge: Judge): Promise<void> {
  const job = s.jobs[jobId];
  const app = cfg.apps.find((x) => x.key === job.app);
  const r = await brain<JobReport>(`/api/jobs/${encodeURIComponent(jobId)}`);
  if (r.status !== 200 && r.status !== 404) throw new Error(`the brain answered ${r.status} for ${jobId}`);
  const never = r.status === 404;
  if (!never && !OVER.includes(r.json.status)) return;
  const rows = new Map((r.json.results ?? []).flatMap((x) => x.payload?.missions ?? []).map((m) => [m.id ?? "", m]));
  const why = r.json.last_error ?? r.json.results?.find((x) => x.payload?.error)?.payload?.error ?? r.json.status;
  const old = Date.now() - Date.parse(job.queued_at) > 3 * DAY;
  let open = 0;
  for (const [mission, id] of Object.entries(job.lines)) {
    const line = s.lines[id];
    if (!line || line.state !== "queued") continue;
    const row = rows.get(mission);
    const facts: Partial<OwedLine> = { job_id: jobId, build: job.build, build_sha256: job.build_sha256, device: app?.device.name };
    if (never || (!row && r.json.status === "done" && rows.size > 0)) {
      // The job was never made, or it ran out of night before this card: not an answer.
      line.state = "owed";
      delete line.queued_at;
      log(`${line.repo}#${line.pr}: ${never ? "its job was never queued" : "the night ended before its turn"}; it stays owed`);
      continue;
    }
    if (!row) { answer(line, didNotRun(why ?? ""), cfg, facts); continue; }
    const read = readRow(row);
    const refused = installRefusal(row.error);
    if (refused) problem(`${line.app}: the phone would not take ${job.build ?? "the build"}: ${refused}`);
    const said = modelSaid(row.answer);
    if (said) facts.explorer_said = `${said.word}: ${said.rest}`.slice(0, 300);
    const sheet = /^[0-9a-f]{64}$/.test(row.artifacts?.sheet ?? "") ? row.artifacts!.sheet! : undefined;
    line.tries++;
    try {
      let outcome: Outcome;
      if (isClaim(read)) {
        const png = await artifact(read.picture);
        if (!png) outcome = { answer: "could not be tried", reason: "No picture of the result was kept.", again: true };
        else {
          const seen = await judge(png, line.text, read, read.answer === "works" ? await endScreen(row) : []);
          if (seen.error && !old) throw new Error(`nobody could look at the picture: ${seen.error}`);
          outcome = settleClaim(read, seen.error ? { shows: false, seen: seen.error } : seen);
        }
        if (outcome.answer !== "could not be tried") {
          await keep(read.picture, `the answer to ${line.repo}#${line.pr}`);
          if (sheet) await keep(sheet, `the answer to ${line.repo}#${line.pr}`);
          Object.assign(facts, { picture: read.picture, ...(sheet ? { sheet } : {}) });
        }
      } else outcome = read;
      answer(line, outcome, cfg, facts);
    } catch (e) {
      line.tries--;
      open++;
      problem(`${line.repo}#${line.pr}: ${msg(e)}; its report is read again next time`);
    }
    save(s);
  }
  if (!open) {
    rmSync(job.cards, { recursive: true, force: true });
    delete s.jobs[jobId];
  }
  save(s);
}

let me: string | null = null;

/** Write each pull request's comment where its words changed. One comment, found again by its marker. */
async function post(s: State, cfg: OwedConfig): Promise<void> {
  const byPr = new Map<string, OwedLine[]>();
  for (const l of Object.values(s.lines)) byPr.set(`${l.repo}#${l.pr}`, [...(byPr.get(`${l.repo}#${l.pr}`) ?? []), l]);
  for (const [key, lines] of byPr) {
    const body = comment(lines, cfg.lab_url);
    if (!body) continue;
    const hash = createHash("sha256").update(body).digest("hex");
    if (s.comments[key]?.hash === hash) continue;
    if (DRY || NO_POST) { console.log(`\n--- would ${s.comments[key] ? "edit the comment" : "comment"} on ${key}\n${body}\n---`); continue; }
    const { repo, pr } = lines[0];
    try {
      // Looked for every time: the id in the state is only as good as the last run's luck.
      me ??= (await read<{ login: string }>("user", "{login}")).login;
      let id: number | undefined;
      for (let page = 1; id === undefined; page++) {
        const got = await read<{ id: number; user: string | null; body: string | null }[]>(
          `repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`, "[.[]|{id,user:.user.login,body}]");
        // Ours, not one that quotes the marker or was written to look like it.
        id = got.find((c) => c.user === me && (c.body ?? "").startsWith(MARKER))?.id;
        if (got.length < 100) break;
      }
      const done = id === undefined
        ? await gh<{ id: number }>(`repos/${repo}/issues/${pr}/comments`, { method: "POST", body: { body }, jq: "{id}" })
        : await gh<{ id: number }>(`repos/${repo}/issues/comments/${id}`, { method: "PATCH", body: { body }, jq: "{id}" });
      s.comments[key] = { id: done.id, hash };
      save(s);
      log(`${key}: ${id === undefined ? "commented" : "edited the comment"}`);
    } catch (e) { problem(`${key}: the comment was not written: ${msg(e)}; tried again next time`); }
  }
}

/** Run the warm-up, retrying a refusal for memory for up to `NIGHT.warmWaitMin` minutes. */
async function warmUp(cmd: string): Promise<string | null> {
  const until = Date.now() + NIGHT.warmWaitMin * 60_000;
  for (;;) {
    const out = await run("/bin/bash", ["-c", cmd], { timeout: 15 * 60_000, maxBuffer: 4 << 20 })
      .then(() => null, (e: { stdout?: string; stderr?: string; message: string }) => `${e.stdout ?? ""}${e.stderr ?? ""}` || e.message);
    if (out === null) return null;
    if (!warmRefusedForMemory(out) || Date.now() + 60_000 > until) return lastLine(out);
    await sleep(60_000);
  }
}

function ledger(s: State): void {
  const lines = Object.values(s.lines).sort((x, y) => x.merged_at.localeCompare(y.merged_at));
  for (const l of lines) {
    console.log(`${l.repo}#${l.pr}  ${l.state === "withdrawn" ? "withdrawn" : l.answer ?? l.waiting ?? "not tried yet"}  "${l.text}"`);
    if (l.answer) console.log(`    ${l.reason ?? ""}${l.detail ? ` [${l.detail}]` : ""}\n    build ${l.build ?? "-"}  picture ${l.picture ?? "-"}  ${l.answered_at?.slice(0, 10) ?? ""}  tries ${l.tries}`);
  }
  console.log(tally(lines));
}

async function main(): Promise<number> {
  if (a.includes("--ledger")) { ledger(loadState()); return 0; }
  const file = arg("--config") ?? process.env.OWED_CONFIG;
  if (!file) throw new Error("--config <file> (or OWED_CONFIG) is required");
  const cfg = readConfig(JSON.parse(readFileSync(file, "utf8")));
  const maxArg = arg("--max-minutes");
  if (maxArg !== undefined && !(Number(maxArg) > 0)) throw new Error(`--max-minutes wants a positive number, got "${maxArg}"`);
  const { end } = nightEnd({ now: new Date(), startedAt: STARTED, until: arg("--until"), maxMinutes: maxArg ? Number(maxArg) : nightManifestMinutes() });
  const left = () => Math.floor((end.getTime() - Date.now()) / 60_000) - NIGHT.safetyMin;

  if (!DRY) process.once("exit", lock());
  const s = loadState();

  // The judge is the explorer's own, asked a narrower question. Loaded late:
  // a dry run and a night with nothing to read need none of it.
  const judge: Judge = async (png, tried, claim, screen) => {
    const { modelConfigs, gatewayKey } = await import("../src/workloads/explore/index.js");
    const { judgePicture, judgeWorks } = await import("../src/workloads/explore/judge.js");
    const { judge: j } = modelConfigs({ app_id: "owed", model: cfg.model, judge: cfg.judge });
    if (!j) return { shows: false, seen: "", error: "the config switches the judge off" };
    j.apiKey = await gatewayKey();
    return claim.answer === "works" ? judgeWorks(j, png, tried, screen) : judgePicture(j, png, tried, claim.conclusion);
  };

  const warm = arg("--warm");
  const release = releaseCommand(warm, arg("--release"));
  let warmed = false;
  let current: string | null = null;
  const cancel = async (jobId: string, reason: string) => {
    const r = await brain(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST", body: { reason } }).catch((e) => ({ status: 0, json: msg(e) }));
    log(`${jobId}: ${r.status === 200 ? "canceled" : "could not be canceled"}: ${reason}`);
  };
  const giveBack = async () => {
    if (!warmed || !release) return;
    warmed = false;
    await run("/bin/bash", ["-c", release], { timeout: 60_000 }).catch((e) => log(`release: ${lastLine(msg(e))}`));
  };
  // Stopped from outside: the job goes, the model goes, and the next run reads
  // the job's report from the state saved before it was queued.
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.once(sig, () => {
      log(`${sig}: stopping`);
      void (async () => { if (current) await cancel(current, "the night was stopped"); await giveBack(); })().finally(() => process.exit(143));
    });
  }
  /** Wait until a job is over, or cancel it when the night is. */
  const waitFor = async (jobId: string) => {
    current = jobId;
    for (;;) {
      const r = await brain<JobReport>(`/api/jobs/${encodeURIComponent(jobId)}`).catch(() => null);
      if (r && (r.status === 404 || OVER.includes(r.json.status))) break;
      if (left() < 0) { await cancel(jobId, "the night is over"); break; }
      await sleep(POLL_MS);
    }
    current = null;
  };

  await collect(s, cfg);

  for (const jobId of Object.keys(s.jobs)) {
    if (DRY) { log(`would read the report of ${jobId}`); continue; }
    try { await waitFor(jobId); await settle(s, cfg, jobId, judge); }
    catch (e) { problem(`${jobId}: ${msg(e)}`); }
  }
  await post(s, cfg);

  try {
    let batches = await choose(s, cfg);
    for (const b of [...batches]) {
      const why = await phoneProblem(b.app, DRY ? 0 : Math.min(30, left() - cfg.minutes_per_line)).catch((e) => msg(e));
      if (!why) continue;
      log(`${b.app.key}: ${why}; its ${b.lines.length} line(s) stay owed`);
      batches = batches.filter((x) => x !== b);
    }
    if (warm && batches.length && !DRY) {
      // As explore-night.ts does: the shelf keeps the model for as long as this process lives.
      process.env.SHELF_HOLD_PID = String(process.pid);
      const refused = await warmUp(warm);
      if (refused) { log(`the model would not load: ${refused}; nothing is tried tonight`); batches = []; } else warmed = true;
    }
    for (const b of batches) {
      const fits = Math.floor((left() - NIGHT.perSpecMin) / cfg.minutes_per_line);
      const lines = b.lines.slice(0, Math.max(0, fits));
      if (lines.length < b.lines.length) log(`${b.app.key}: time for ${lines.length} of ${b.lines.length} line(s) tonight`);
      if (!lines.length) continue;
      const jobId = `owed-${b.app.key}-${new Date().toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 6)}`;
      const root = path.join(STATE_DIR, "cards", jobId);
      const missions = lines.map((l) => missionId(l.pr, l.id));
      const spec = jobFor({ jobId, app: b.app, build: b.build, missions, missionsDir: root, minutes: lines.length * cfg.minutes_per_line, cfg });
      const cards = lines.map((l) => cardFor(l, b.app, cfg.steps, cfg.minutes_per_line));
      if (DRY) {
        log(`would queue one job for ${b.app.device.name}:`);
        console.log(JSON.stringify({ ...spec, cards }, null, 2));
        continue;
      }
      const dir = path.join(root, jobAppKey(b.app.key));
      mkdirSync(dir, { recursive: true });
      cards.forEach((c) => writeFileSync(path.join(dir, `${c.id}.json`), JSON.stringify(c, null, 1)));
      const now = new Date().toISOString();
      lines.forEach((l) => { l.state = "queued"; l.queued_at = now; });
      s.jobs[jobId] = { app: b.app.key, build: b.build.build ?? undefined, build_sha256: b.build.sha256, cards: root, queued_at: now, lines: Object.fromEntries(missions.map((m, i) => [m, lines[i].id])) };
      // On the books before it is queued: a crash in between leaves a job the
      // brain has never heard of, which the next run puts back, not a second job.
      save(s);
      try {
        const r = await brain<{ error?: unknown }>("/jobs", { method: "POST", body: spec });
        if (r.status >= 300) problem(`${b.app.key}: the brain refused the job: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
        else { log(`queued ${jobId} with ${lines.length} line(s)`); await waitFor(jobId); }
        await settle(s, cfg, jobId, judge);
      } catch (e) { problem(`${jobId}: ${msg(e)}`); }
      await post(s, cfg);
    }
  } finally {
    await giveBack();
  }
  log(tally(Object.values(s.lines)));
  if (DRY) log("dry run: nothing queued, posted, warmed or written");
  return problems.length ? 1 : 0;
}

main().then((code) => process.exit(code), (e) => {
  console.error(`[owed-lines] ${msg(e)}`);
  process.exit(2);
});
