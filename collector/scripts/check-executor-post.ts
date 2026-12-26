// The host executor outlives a collector that is away when a job ends.
//
// It runs the real program (src/executor.ts) against a stand-in collector, with
// an empty PATH and a made-up home, so it finds no adb, simctl or phone of the
// machine it runs on. A result that cannot be delivered used to end the
// process: the loop awaited `postResult` outside any catch.
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX = path.join(ROOT, "node_modules/tsx/dist/cli.mjs");

let failures = 0;
const check = (name: string, cond: boolean, detail = "") => {
  console.log(`  ${cond ? "ok  " : "FAIL"}  ${name}${cond || !detail ? "" : ` (${detail})`}`);
  if (!cond) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Two jobs nobody can run, then nothing. `answer` decides what happens to each posted result. */
async function play(answer: (n: number, res: ServerResponse) => void, env: Record<string, string> = {}) {
  const jobs = ["job-1", "job-2"].map((job_id) => ({ schema: 1, job_id, workload: "no-such-workload", executor: "host" }));
  const posted: { job_id: string; ok: boolean }[] = [];
  let tries = 0;
  const body = (req: IncomingMessage) => new Promise<string>((done) => { let s = ""; req.on("data", (d) => { s += d; }); req.on("end", () => done(s)); });
  const server = createServer(async (req, res) => {
    if (req.url?.startsWith("/executor/next-job")) {
      const job = jobs.shift();
      if (job) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(job));
      await sleep(300);
      return void res.writeHead(204).end();
    }
    const text = await body(req);
    if (req.url !== "/results") return void res.writeHead(200).end("{}");
    answer(++tries, res);
    if (res.statusCode === 200 && !res.destroyed) posted.push(JSON.parse(text));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const home = await mkdtemp(path.join(tmpdir(), "fleet-post-"));
  const child = spawn(process.execPath, [TSX, "src/executor.ts"], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: path.join(home, "none"), HOME: home, USERPROFILE: home, TMPDIR: tmpdir(), TEMP: tmpdir(), SystemRoot: process.env.SystemRoot ?? "",
      FLEET_STATE_DIR: home, FLEET_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, FLEET_EXECUTOR_NAME: "stand-in", ...env },
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  let exit: number | null | undefined;
  child.on("exit", (code) => { exit = code; });
  return {
    posted,
    tries: () => tries,
    exited: () => exit,
    out: () => out.slice(-600),
    /** Wait until `done()`, or the program ends, or a minute has passed. */
    until: async (done: () => boolean) => { for (let i = 0; i < 600 && !done() && exit === undefined; i++) await sleep(100); },
    stop: async () => { child.kill("SIGKILL"); server.closeAllConnections(); server.close(); await rm(home, { recursive: true, force: true }); },
  };
}

const ok = (res: ServerResponse) => void res.writeHead(200).end("{}");

console.log("a collector that is away when the job ends");
{
  const p = await play((n, res) => (n === 1 ? void res.destroy() : n === 2 ? void res.writeHead(503).end() : ok(res)));
  await p.until(() => p.posted.length === 2);
  check("the executor is still running", p.exited() === undefined, `exit ${p.exited()}: ${p.out()}`);
  check("both results arrived, in order", p.posted.map((r) => r.job_id).join() === "job-1,job-2", JSON.stringify(p.posted));
  await p.stop();
}

console.log("a collector that refuses the result");
{
  const p = await play((n, res) => (n <= 2 ? void res.writeHead(400).end() : ok(res)));
  await p.until(() => p.posted.length === 1);
  check("the executor goes on to the next job", p.exited() === undefined && p.posted.some((r) => r.job_id === "job-2"), `exit ${p.exited()}: ${p.out()}`);
  check("a refusal is not sent again and again", p.tries() === 3, String(p.tries()));
  await p.stop();
}

// Windows has no load average, so a host there is never too busy.
if (process.platform !== "win32") {
  console.log("the same for a host too busy to take the job");
  const p = await play((n, res) => (n === 1 ? void res.writeHead(400).end() : ok(res)), { FLEET_MAX_LOAD: "0.0001" });
  await p.until(() => p.posted.length === 1);
  check("the executor goes on to the next job", p.exited() === undefined && p.posted[0]?.job_id === "job-2" && p.posted[0]?.ok === true, `exit ${p.exited()}: ${p.out()}`);
  await p.stop();
}

console.log(failures ? `\n${failures} FAILED` : "\nALL PASS");
process.exit(failures ? 1 : 0);
