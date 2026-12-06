/**
 * How a job closes: done, failed or skipped.
 *
 * The shapes below are the ones the live brain held for two weeks as `done`:
 * the tvloop nightly's single host row saying `skipped: no Roku developer
 * password on this host`, and explore's `skipped: no device matches this job`.
 * Plus the one the summary always knew was a skip and the queue did not -- a
 * ui-test whose every device said `skipped:` under a plain `ok: true` host row.
 */
import { parseJunit, reportVerdict } from "./junit.js";
import { closingStatus, compileSkipMarker, isSkipError, markerOf, skipReasonText, splitMarkerSkips, type ResultRow } from "./skip.js";

type Check = (name: string, cond: boolean, detail?: string) => void;

const row = (device_id: string, payload: Record<string, unknown>): ResultRow => ({ device_id, payload });

export function runSkipChecks(check: Check) {
  check("a skip error is recognised by its prefix", isSkipError("skipped: locked") && !isSkipError("failed: skipped:") && !isSkipError(null));

  // The tvloop nightly: one host row, ok, skipped.
  const tv = row("host:fleet-host", { final: true, ok: true, error: "skipped: no Roku developer password on this host" });
  const c1 = closingStatus([tv], tv.payload);
  check("a final row that says skipped closes the job as skipped",
    c1.status === "skipped" && c1.reason === "skipped: no Roku developer password on this host", JSON.stringify(c1));

  // Every device skipped, the host row says nothing.
  const devs = [
    row("phone-a", { ok: true, error: "skipped: com.example not installed" }),
    row("phone-b", { ok: true, error: "skipped: com.example not installed" }),
  ];
  const host = row("host:mac", { final: true, ok: true });
  const c2 = closingStatus([...devs, host], host.payload);
  check("every device skipping under a plain ok host row is a skip", c2.status === "skipped", JSON.stringify(c2));
  check("and the shared reason is named once", c2.reason === "skipped: com.example not installed", String(c2.reason));

  const mixedReasons = [row("a", { ok: true, error: "skipped: locked" }), row("b", { ok: true, error: "skipped: not installed" })];
  const c3 = closingStatus([...mixedReasons, host], host.payload);
  check("different reasons are counted, not concatenated", c3.status === "skipped" && /and 1 other reason/.test(c3.reason ?? ""), String(c3.reason));

  // One device ran.
  const ran = [row("a", { ok: true, error: "skipped: locked" }), row("b", { ok: true, test: { passed: 3, failed: 0 } })];
  check("one device that ran makes it done", closingStatus([...ran, host], host.payload).status === "done");

  // A plain pass.
  const pass = row("phone", { final: true, ok: true, metrics: { decode_tok_s: 12 } });
  check("a plain pass is done", closingStatus([pass], pass.payload).status === "done");

  // Failures: the final row wins, and says why from wherever it can.
  const failDev = row("988a1b35", { ok: false, test: { passed: 0, failed: 1 }, error: 'smoke: Assertion is false: "Fleet Runner" is visible' });
  const failHost = row("host:fleet-host", { final: true, ok: false });
  const c4 = closingStatus([failDev, failHost], failHost.payload);
  check("a failing final row is a failure", c4.status === "failed");
  check("whose reason comes from the failing device when the host row has none",
    c4.reason === '988a1b35: smoke: Assertion is false: "Fleet Runner" is visible', String(c4.reason));
  const own = row("host:x", { final: true, ok: false, error: "workload 'x' not supported by this executor yet" });
  check("a failing row's own error is kept", closingStatus([own], own.payload).reason === "workload 'x' not supported by this executor yet");
  const bare = row("phone", { final: true, ok: false });
  check("a failure with nothing to say has a null reason, not an invented one", closingStatus([bare], bare.payload).reason === null);
  // ok:false with a skipped: error is a failure: ok is the verdict.
  const odd = row("phone", { final: true, ok: false, error: "skipped: but the runner said ok false" });
  check("ok:false is a failure even when the text says skipped", closingStatus([odd], odd.payload).status === "failed");

  // A device's progress rows do not outvote its final row.
  const progress = [row("p", { iter: 1, ok: true }), row("p", { iter: 0, final: true, ok: true, error: "skipped: charging" })];
  check("a device's final row beats its progress rows", closingStatus(progress, progress[1].payload).status === "skipped");

  check("the prefix comes off for a sentence that already says skipped",
    skipReasonText("skipped: no Roku developer password on this host") === "no Roku developer password on this host" &&
      skipReasonText(null) === "no reason given" && skipReasonText("dependency b skipped") === "dependency b skipped");

  runMarkerSkipChecks(check);
}

/**
 * suite.skip_marker: a flow that stopped itself on purpose. The report below is
 * the shape the social hub's Instagram flows leave when they end early
 * (`assertVisible: "IGSKIP:already-following"`), which the brain stored as a
 * failure 70 times in two weeks.
 */
const IG_SKIP_REPORT = `<?xml version='1.0' encoding='UTF-8'?>
<testsuites>
  <testsuite name="Test Suite" device="444f4b3854573398" tests="1" failures="1" time="41.2">
    <testcase id="growth-instagram-x-04-follow" name="growth-instagram-x-04-follow" classname="growth-instagram-x-04-follow" status="ERROR">
      <failure>Assertion is false: &quot;IGSKIP:already-following&quot; is visible</failure>
    </testcase>
  </testsuite>
</testsuites>
`;

const TWO_FLOWS = `<testsuites><testsuite name="s" tests="3" failures="2">
  <testcase name="like"><failure>Assertion is false: &quot;IGSKIP:no-recent-post:plantshop&quot; is visible</failure></testcase>
  <testcase name="comment"><failure>Element not found: Text matching regex: Post</failure></testcase>
  <testcase name="browse"/>
</testsuite></testsuites>`;

function runMarkerSkipChecks(check: Check) {
  // --- the pattern ---------------------------------------------------------
  const re = compileSkipMarker('(?:IG|PT|FB)SKIP:[^"]*');
  check("marker: a marker pattern compiles", re instanceof RegExp, String(re));
  check("marker: one that matches everything is refused", typeof compileSkipMarker(".*") === "string" && typeof compileSkipMarker("x?") === "string");
  check("marker: one that does not compile is refused", /not a valid regular expression/.test(String(compileSkipMarker("IGSKIP:("))));
  check("marker: an empty or non-string one is refused", typeof compileSkipMarker("") === "string" && typeof compileSkipMarker(7) === "string");
  check("marker: an over-long one is refused", typeof compileSkipMarker("a".repeat(201)) === "string");
  const rx = re as RegExp;

  // --- splitting a report --------------------------------------------------
  const split = splitMarkerSkips(parseJunit(TWO_FLOWS).failures, rx);
  check("marker: matching failures are skips, the rest stay failures",
    split.skipped.length === 1 && split.real.length === 1 && split.real[0].name === "comment", JSON.stringify(split));
  check("marker: the matched text is the marker, whole", split.marker === "IGSKIP:no-recent-post:plantshop", String(split.marker));
  check("marker: no pattern, nothing moves", splitMarkerSkips(parseJunit(TWO_FLOWS).failures, null).real.length === 2);

  // --- a device's verdict --------------------------------------------------
  const ig = parseJunit(IG_SKIP_REPORT);
  const before = reportVerdict(ig, null);
  check("verdict: without skip_marker a marker failure is a failure, as before",
    before.failed === 1 && before.skipped === 0 && before.marker === null &&
      before.failure === 'growth-instagram-x-04-follow: Assertion is false: "IGSKIP:already-following" is visible' &&
      before.failingFlow === "growth-instagram-x-04-follow", JSON.stringify(before));
  const after = reportVerdict(ig, rx);
  check("verdict: with it, the flow skipped and nothing failed",
    after.failed === 0 && after.passed === 0 && after.skipped === 1 && after.marker === "IGSKIP:already-following", JSON.stringify(after));
  check("verdict: the reason keeps Maestro's own words, so a reader of error still finds the marker",
    after.failure === before.failure && after.failingFlow === undefined, JSON.stringify(after));
  const both = reportVerdict(parseJunit(TWO_FLOWS), rx);
  check("verdict: a real failure beside a skip still fails, and is the reason",
    both.failed === 1 && both.skipped === 1 && both.passed === 1 && both.failingFlow === "comment" &&
      both.failure === "comment: Element not found: Text matching regex: Post", JSON.stringify(both));
  const other = reportVerdict(ig, compileSkipMarker("PTSKIP:[^\"]*") as RegExp);
  check("verdict: a pattern that does not match changes nothing", other.failed === 1 && other.skipped === 0, JSON.stringify(other));

  // --- how the job closes --------------------------------------------------
  check("closing: markerOf reads the row's field", markerOf({ skip_marker: "IGSKIP:dry-run" }) === "IGSKIP:dry-run" && markerOf({ skip_marker: " " }) === null && markerOf({}) === null);
  const skipDev = row("444f4b", { ok: true, skip_marker: "IGSKIP:already-following", error: before.failure, test: { passed: 0, failed: 0, skipped: 1 } });
  const okHost = row("host:ultra-phone", { final: true, ok: true });
  const c = closingStatus([skipDev, okHost], okHost.payload);
  check("closing: every device stopping on its marker closes the job as skipped, with the marker as the reason",
    c.status === "skipped" && c.reason === "skipped: IGSKIP:already-following", JSON.stringify(c));
  const nothingRan = row("b", { ok: true, error: "skipped: device locked by another job" });
  check("closing: a marker skip and a nothing-ran skip together are still a skip",
    closingStatus([skipDev, nothingRan, okHost], okHost.payload).status === "skipped");
  const passDev = row("c", { ok: true, test: { passed: 1, failed: 0 } });
  check("closing: one device that passed makes it done", closingStatus([skipDev, passDev, okHost], okHost.payload).status === "done");
  const failDev = row("d", { ok: false, error: "comment: Element not found" });
  const failHost = row("host:ultra-phone", { final: true, ok: false });
  check("closing: one device that failed makes it failed", closingStatus([skipDev, failDev, failHost], failHost.payload).status === "failed");
  const oddFail = row("e", { ok: false, skip_marker: "IGSKIP:x" });
  check("closing: ok:false wins over a marker", closingStatus([oddFail, failHost], failHost.payload).status === "failed");
}
