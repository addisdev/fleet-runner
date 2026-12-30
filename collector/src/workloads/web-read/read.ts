/**
 * Load one public page in a fresh browser and say what it became.
 *
 * Navigation is decided over the DevTools protocol rather than with
 * `page.route`, because Playwright does not hand redirects to a route handler:
 * by the time a script could see the sixth hop, or one to a private address,
 * the request would already have been sent. Pausing the document request itself
 * shows every hop before it leaves and every status before the page is shown,
 * so a refusal stops the job without running the page that carries it.
 */
import { chromiumLaunchOptions, playwright } from "../../browser.js";
import { NotPublicError, publicAddressOf, REAL_NET, startPublicProxy, type Net } from "../../web/public-net.js";
import { challengeIn, challengeUrl, REFUSED_STATUS, type Built } from "./challenge.js";

export const MAX_REDIRECTS = 5;
const LOAD_TIMEOUT_MS = 30_000;
/** Launching, reading back and closing, on top of the load and the wait. */
const SLACK_MS = 20_000;

export type Outcome = "ok" | "refused" | "left-site" | "error";
export type ReadRequest = { url: string; userAgent: string; waitMs: number; maxBytes: number };
export type PageRead = {
  outcome: Outcome;
  /** Why it is not `ok`. */
  reason?: string;
  /** The main document's HTTP status, or null when none arrived. */
  status: number | null;
  final_url: string | null;
  redirects: number;
  ms: number;
  /** Only on `ok`: a page that was refused or left is not quoted. */
  page?: { title: string; text: string; html: string; bytes: number; truncated: boolean };
};

type End = { outcome: Outcome; reason?: string; page?: PageRead["page"] };

/** The host a robots.txt would speak for, with `www.` treated as the same site. */
const siteOf = (url: string): string => {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return "";
  }
};

/** At most `max` bytes of UTF-8, never ending inside a character. */
export function cutBytes(text: string, max: number): { text: string; bytes: number; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= max) return { text, bytes: buf.length, truncated: false };
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), bytes: buf.length, truncated: true };
}

// A string, so the bundler cannot rewrite it into something the page lacks.
const BUILT = `({
  url: location.href,
  title: document.title,
  html: document.documentElement ? document.documentElement.outerHTML : "",
  text: document.body ? document.body.innerText : "",
})`;

const firstLine = (e: unknown) => (e as Error).message.split("\n")[0].slice(0, 300);

/** Why a URL may not be opened at all, or null. */
async function unopenable(url: string, net: Net): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "not a URL";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return `${u.protocol} is not http or https`;
  if (u.username || u.password) return "the URL carries a sign-in";
  try {
    await publicAddressOf(u.hostname, net);
    return null;
  } catch (e) {
    return e instanceof NotPublicError ? e.message : `cannot resolve ${u.hostname}: ${firstLine(e)}`;
  }
}

export async function readPage(req: ReadRequest, net: Net = REAL_NET): Promise<PageRead> {
  const started = Date.now();
  let status: number | null = null;
  let finalUrl: string | null = null;
  let redirects = 0;
  const done = (end: End): PageRead => ({
    ...end, status, final_url: finalUrl, redirects, ms: Date.now() - started,
  });

  const bad = await unopenable(req.url, net);
  if (bad) return done({ outcome: "error", reason: bad });

  // The first reason to stop wins; everything after it is the browser winding down.
  let stopped = false;
  let stop!: (end: End) => void;
  const stopping = new Promise<End>((resolve) => {
    stop = (end) => {
      stopped = true;
      resolve(end);
    };
  });

  const { chromium } = await playwright();
  const proxy = await startPublicProxy(net);
  const limit = LOAD_TIMEOUT_MS + req.waitMs + SLACK_MS;
  const timer = setTimeout(
    () => stop({ outcome: "error", reason: `the page did not finish in ${Math.round(limit / 1000)} s` }), limit,
  );
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

  const drive = async (): Promise<End> => {
    browser = await chromium.launch({
      ...chromiumLaunchOptions(),
      proxy: { server: proxy.url },
      // WebRTC would otherwise send UDP past the proxy.
      args: ["--webrtc-ip-handling-policy=disable_non_proxied_udp"],
    });
    // A new context is a new profile: no cookies, no storage, no permissions.
    const context = await browser.newContext({ userAgent: req.userAgent, acceptDownloads: false });
    const page = await context.newPage();
    context.on("page", (popup) => void popup.close().catch(() => {}));

    const cdp = await context.newCDPSession(page);
    const mainFrame = (await cdp.send("Page.getFrameTree")).frameTree.frame.id;
    // Where the page is allowed to be: the site asked for, or wherever plain
    // redirects from it have led.
    const home = siteOf(req.url);
    let here = home;
    let begun = false;
    const elsewhere = (url: string) => siteOf(url) !== home && siteOf(url) !== here;

    cdp.on("Fetch.requestPaused", (e) => {
      const go = () => cdp.send("Fetch.continueRequest", { requestId: e.requestId });
      const refuse = () => cdp.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "Aborted" });
      const end = (outcome: Outcome, reason: string) => {
        stop({ outcome, reason });
        return refuse();
      };
      const decide = async (): Promise<unknown> => {
        if (e.frameId !== mainFrame) return go();
        if (stopped) return refuse();
        const url = e.request.url;

        if (e.responseStatusCode !== undefined) {
          if (e.responseStatusCode >= 300 && e.responseStatusCode < 400) return go();
          status = e.responseStatusCode;
          finalUrl = url;
          if (REFUSED_STATUS.has(status)) return end("refused", `HTTP ${status}`);
          return go();
        }
        if (e.responseErrorReason !== undefined) return go();

        // Nothing is ever submitted, not even by the page itself. It cannot be
        // refused quietly either: submitting cancels the load of the page.
        if (e.request.method !== "GET") return end("error", "the page tried to submit a form");
        if (e.redirectedRequestId !== undefined) {
          if (redirects >= MAX_REDIRECTS) return end("error", `more than ${MAX_REDIRECTS} redirects`);
          redirects++;
        } else if (begun && elsewhere(url)) {
          return end("left-site", `the page moved to ${new URL(url).host}`);
        }
        const challenged = challengeUrl(url);
        if (challenged) return end("refused", challenged);
        const why = await unopenable(url, net);
        if (why) return end("error", why);
        begun = true;
        here = siteOf(url);
        return go();
      };
      // Rejects only when the browser has gone, and then there is nothing to tell it.
      void decide().catch(() => {});
    });
    await cdp.send("Fetch.enable", {
      patterns: [
        { urlPattern: "*", resourceType: "Document", requestStage: "Request" },
        { urlPattern: "*", resourceType: "Document", requestStage: "Response" },
      ],
    });

    const look = async (): Promise<Built> => ({
      ...((await page.evaluate(BUILT)) as Omit<Built, "frames">),
      frames: page.frames().slice(1).map((f) => f.url()),
    });
    // Every document is looked at as soon as it is parsed: a challenge that
    // solves itself during the wait must not be mistaken for the page behind it.
    page.on("domcontentloaded", () => {
      void look().then((built) => {
        const why = challengeIn(built);
        if (why) stop({ outcome: "refused", reason: why });
      }).catch(() => {});
    });

    await page.goto(req.url, { waitUntil: "commit", timeout: LOAD_TIMEOUT_MS });
    await page.waitForLoadState("load", { timeout: LOAD_TIMEOUT_MS });
    await new Promise((r) => setTimeout(r, req.waitMs));
    // A script may have moved the page within its own site during the wait.
    await page.waitForLoadState("load", { timeout: LOAD_TIMEOUT_MS });
    const built = await look();

    const why = challengeIn(built);
    if (why) return { outcome: "refused", reason: why };
    if (elsewhere(built.url)) return { outcome: "left-site", reason: "the page moved off its site" };
    finalUrl = built.url;
    const html = cutBytes(built.html, req.maxBytes);
    const text = cutBytes(built.text, req.maxBytes);
    return {
      outcome: "ok",
      page: { title: built.title, text: text.text, html: html.text, bytes: html.bytes, truncated: html.truncated || text.truncated },
    };
  };

  try {
    const driven = drive().catch((e): End => ({ outcome: "error", reason: firstLine(e) }));
    // Stopping aborts the navigation, which also ends `driven` with an error of
    // its own, so a stop that has happened is always the answer.
    const first = await Promise.race([stopping, driven]);
    return done(stopped ? await stopping : first);
  } finally {
    clearTimeout(timer);
    await browser?.close().catch(() => {});
    await proxy.close();
  }
}
