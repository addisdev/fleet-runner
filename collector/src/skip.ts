/**
 * What a skip is, decided in one place.
 *
 * A runner that could not run a job says so with a result row whose `ok` is
 * true and whose `error` begins `skipped:` -- the app is not installed, the
 * device was locked, nothing attached matched, the host was under pressure, no
 * Roku password. `ok: true` because nothing went wrong with the code; the
 * prefix because nothing was tested either.
 *
 * For a long time that row closed the job as `done`, and the job list, the
 * status counts and the morning digest all counted it as a pass. Two nightlies
 * "passed" in two seconds every night for two weeks while testing nothing. Only
 * the v1 summary and `fleetr`'s exit 4 read the prefix. Now the queue reads it
 * too, when the job closes, and the job's status says `skipped`.
 *
 * Pure: no database, so `db.ts` can run it in the startup backfill without an
 * import cycle, and a test can feed it rows directly.
 */

export const SKIP_PREFIX = "skipped:";

/** True for an error string that says nothing ran. */
export function isSkipError(error: unknown): error is string {
  return typeof error === "string" && error.startsWith(SKIP_PREFIX);
}

/**
 * The other kind of skip: the flow RAN and stopped itself on purpose.
 *
 * Maestro has no way to end a flow early with a pass, so a flow that decides
 * there is nothing to do ("already following", a dry run, no recent post) can
 * only say so by failing an assertion on a marker string. Stored as failures,
 * those drowned the real ones: 70 of 164 failed device results in two weeks on
 * the live brain were a flow saying "nothing to do here".
 *
 * A ui-test spec opts in with `suite.skip_marker`, a regular expression. When
 * the text of a failing flow matches it, the executor records that flow as
 * skipped, not failed, and when nothing else on the device passed or failed,
 * the device's row carries `ok: true` and `skip_marker: <the matched text>`.
 * Its `error` and the uploaded JUnit report are left exactly as Maestro wrote
 * them, so a consumer that reads the marker out of either keeps working.
 *
 * It is NOT the `skipped:` prefix: that one says nothing ran, this one says the
 * flow ran and chose to do nothing. Both close a job as `skipped` (never a
 * pass, never a failure); the row's `skip_marker` is how a reader tells them
 * apart.
 */
export function markerOf(payload: Record<string, unknown>): string | null {
  const m = payload.skip_marker;
  return typeof m === "string" && m.trim() ? m : null;
}

/** The longest `suite.skip_marker` the brain accepts: a marker pattern, not a program. */
export const SKIP_MARKER_MAX = 200;

/**
 * `suite.skip_marker` compiled, or why it cannot be. Shared by the enqueue
 * check and the executor, so a pattern the brain accepted is one the executor
 * can use.
 *
 * Refused: a non-string, an empty or over-long one, one that does not compile,
 * and one that matches the empty string (`.*`, `x?`) -- that would match every
 * failure there is and turn a broken suite into a run of quiet skips.
 */
export function compileSkipMarker(source: unknown): RegExp | string {
  if (typeof source !== "string" || !source.trim()) return "suite.skip_marker must be a non-empty string (a regular expression)";
  if (source.length > SKIP_MARKER_MAX) return `suite.skip_marker is ${source.length} characters; at most ${SKIP_MARKER_MAX}`;
  let re: RegExp;
  try {
    re = new RegExp(source);
  } catch (e) {
    return `suite.skip_marker is not a valid regular expression: ${(e as Error).message}`;
  }
  if (re.test("")) return "suite.skip_marker matches the empty string, so it would turn every failure into a skip; make it name the marker (e.g. IGSKIP:[^\"]*)";
  return re;
}

/**
 * Which of a report's failures are deliberate skips: the ones whose text
 * matches the marker. `marker` is the matched text of the first of them -- the
 * whole marker when the pattern covers it, which is why the docs suggest
 * `IGSKIP:[^"]*` over a bare `IGSKIP`.
 */
export function splitMarkerSkips<F extends { message: string }>(
  failures: F[], re: RegExp | null,
): { skipped: F[]; real: F[]; marker: string | null } {
  if (!re) return { skipped: [], real: failures, marker: null };
  const skipped: F[] = [];
  const real: F[] = [];
  let marker: string | null = null;
  for (const f of failures) {
    const m = re.exec(f.message);
    if (m && m[0]) {
      skipped.push(f);
      marker ??= m[0];
    } else real.push(f);
  }
  return { skipped, real, marker };
}

export type ResultRow = { device_id: string; payload: Record<string, unknown> };

export type Closing =
  | { status: "failed"; reason: string | null }
  | { status: "done"; reason: null }
  | { status: "skipped"; reason: string };

const clip = (s: string, n = 500) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

/**
 * How a job closes, from every result row it posted (in `iter, rowid` order)
 * and the final row that closes it.
 *
 * - The final row says `ok: false`: **failed**. Its error, or the first failing
 *   device's, is the reason.
 * - The final row's own error begins `skipped:`: **skipped**.
 * - Otherwise the per-device verdicts decide, read the way the v1 summary reads
 *   them: the newest row per device, with the host executor's `host:<name>`
 *   row standing in only when no device reported. Every one of those skipped
 *   and none failed: **skipped** -- a ui-test whose every phone lacked the app
 *   posts a plain `ok: true` host row over device rows that all say why. A row
 *   carrying `skip_marker` (its flow stopped itself on its declared marker,
 *   see `markerOf`) counts as skipped here too, with `skipped: <marker>` as the
 *   reason.
 * - Anything else: **done**.
 *
 * The same rule as `summarize()` in `api/v1/routes.ts`, so a job's status and
 * its summary verdict cannot disagree about whether anything ran.
 */
export function closingStatus(rows: ResultRow[], final: Record<string, unknown>): Closing {
  const byDevice = new Map<string, Record<string, unknown>>();
  for (const r of rows) {
    const prev = byDevice.get(r.device_id);
    if (!prev || !prev.final || r.payload.final) byDevice.set(r.device_id, r.payload);
  }
  let entries = [...byDevice];
  if (entries.some(([d]) => !d.startsWith("host:"))) entries = entries.filter(([d]) => !d.startsWith("host:"));

  if (final.ok === false) {
    const own = typeof final.error === "string" && final.error.trim() ? final.error : null;
    const failing = entries.find(([, p]) => p.ok === false && typeof p.error === "string" && p.error.trim());
    const reason = own ?? (failing ? `${failing[0]}: ${String(failing[1].error)}` : null);
    return { status: "failed", reason: reason ? clip(reason) : null };
  }
  if (isSkipError(final.error)) return { status: "skipped", reason: clip(final.error) };

  const skipReason = (p: Record<string, unknown>): string | null => {
    if (p.ok === false) return null;
    if (isSkipError(p.error)) return p.error;
    const marker = markerOf(p);
    return marker ? `${SKIP_PREFIX} ${marker}` : null;
  };
  if (entries.length > 0 && entries.every(([, p]) => skipReason(p) !== null)) {
    const reasons = [...new Set(entries.map(([, p]) => skipReason(p) as string))];
    const reason = reasons.length === 1 ? reasons[0] : `${reasons[0]} (and ${reasons.length - 1} other reason${reasons.length === 2 ? "" : "s"})`;
    return { status: "skipped", reason: clip(reason) };
  }
  return { status: "done", reason: null };
}

/** The reason without its `skipped: ` prefix, for a sentence that already says "skipped". */
export function skipReasonText(reason: string | null | undefined): string {
  if (!reason) return "no reason given";
  return reason.startsWith(SKIP_PREFIX) ? reason.slice(SKIP_PREFIX.length).trim() || "no reason given" : reason;
}
