// web-read: a public page that builds itself with scripts, as text.
//
// For a reader that follows robots.txt and has already been told it may read
// the page, but got an empty shell because the page is drawn by its scripts.
// This job does not read robots.txt; that decision is the caller's, made before
// the job is queued, and under the same name the job then sends.
//
// It is a reader and nothing more. It sends the caller's own name, starts with
// an empty profile, never clicks, types or signs in, and takes a human check as
// the site's answer rather than as something to get past.
//
// `refused` and `left-site` close the job as skipped: nothing broke here, and
// nothing was read either, so neither a pass nor a failure would be true.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SKIP_PREFIX } from "../../skip.js";
import { REAL_NET, type Net } from "../../web/public-net.js";
import type { Job, WorkloadCtx } from "../types.js";
import { readPage } from "./read.js";

const DEVICE = "web:read";
/** Text on the row itself, for a caller that wants one answer; the artifact has all of it. */
export const ROW_TEXT_CHARS = 100_000;

const clamp = (raw: unknown, fallback: number, min: number, max: number) => {
  const n = Number(raw ?? fallback);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
};

export async function run(job: Job, ctx: WorkloadCtx): Promise<void> {
  return runWith(job, ctx, REAL_NET);
}

export async function runWith(job: Job, ctx: WorkloadCtx, net: Net): Promise<void> {
  const url = job.targets?.url;
  if (!url) throw new Error("web-read needs targets.url");
  const userAgent = job.params?.user_agent;
  // Checked here too: the older enqueue route does not read the manifest.
  if (typeof userAgent !== "string" || !/^[\x21-\x7e][\x20-\x7e]{0,499}$/.test(userAgent)) {
    throw new Error("web-read needs params.user_agent: the name this reader goes by, in printable ASCII");
  }

  // Browsers only exist on FLEET_WEB hosts: same rule as web-test.
  if (process.env.FLEET_WEB !== "1") {
    await ctx.postResult({
      job_id: job.job_id, device_id: `host:${ctx.host}`, iter: 0, final: true, ok: false,
      error: `executor ${ctx.host} has no browsers; pin web-read with targets.executor`,
    });
    ctx.log(`refused web-read ${job.job_id}: no browsers on ${ctx.host}`);
    return;
  }

  const { page, ...read } = await readPage({
    url,
    userAgent,
    waitMs: clamp(job.params?.wait_ms, 3000, 0, 15_000),
    maxBytes: clamp(job.params?.max_bytes, 2_000_000, 1, 10_000_000),
  }, net);

  let content: Record<string, unknown> = {};
  let artifacts: string[] | undefined;
  if (page) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "fleet-web-read-"));
    try {
      const store = (name: string, body: string) => {
        const file = path.join(dir, name);
        writeFileSync(file, body);
        return ctx.uploadArtifact(file, `${job.job_id}-${name}`);
      };
      const html = await store("page.html", page.html);
      const text = await store("page.txt", page.text);
      artifacts = [html, text];
      content = {
        title: page.title,
        text: page.text.slice(0, ROW_TEXT_CHARS),
        text_cut: page.text.length > ROW_TEXT_CHARS,
        text_sha256: text,
        html_sha256: html,
        bytes: page.bytes,
        truncated: page.truncated,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const ok = read.outcome !== "error";
  const error = read.outcome === "ok" ? undefined
    : read.outcome === "error" ? read.reason
    : `${SKIP_PREFIX} ${read.outcome}: ${read.reason}`;
  await ctx.postResult({
    job_id: job.job_id, device_id: DEVICE, iter: 0, ok, error, artifacts,
    web_read: { ...read, ...content },
  });
  await ctx.postResult({ job_id: job.job_id, device_id: `host:${ctx.host}`, iter: 0, final: true, ok, error });
  ctx.log(`web-read ${job.job_id}: ${read.outcome}${read.reason ? ` (${read.reason})` : ""} in ${read.ms} ms`);
}
