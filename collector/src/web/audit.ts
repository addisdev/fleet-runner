// web-audit: crawl-and-audit for the fleet's own sites.
//
// The crawl uses a real browser, not fetch — these sites are SPAs, and the
// aliquant smoke spec already documents the trap: a blank body with a correct
// title is what a naive fetch would see and bless. Every page's checks run
// against the RENDERED document. (The raw-HTML perspective belongs to
// web-unfurl, deliberately.)
//
// The limits, and whether a check is a `must` or a `should`, are in
// site-rules.json and nowhere else. They follow the fleet's red-means-something
// rule: a `must` is an `error` and fails the run, a `should` is a `warn`,
// recorded in the report and the metrics, and does not.
//
// Deferred rather than imported at the top: a host with no browser must still
// be able to run every other workload, and must say so in a sentence rather
// than failing to load. See src/browser.ts.
import { chromiumLaunchOptions, playwright } from "../browser.js";
import { leaseBudgetS, log, NAME, postBeacon, postResult } from "../fleet-client.js";
import type { Job } from "../executor.js";
import { countBySeverity, readSiteConfig, resolveSiteDir, uploadReport, type Finding } from "./shared.js";
import { llmsAddresses, parseRobots, parseSitemap, robotsAllows, saysNoindex, type Robots } from "./site-files.js";
import { CHECKS, CRAWLERS, LIMITS, RULES_VERSION, SKIP_PATHS, lengthProblem, type CheckId, type Level } from "./site-rules.js";

export type AuditConfig = {
  // The address this spec is for. A job whose targets.url is on another site
  // is refused, so one site is never judged by another's settings.
  url?: string;
  // The name the crawl gives in every request. Unset, the browser's own.
  user_agent?: string;
  // The least time between two requests the crawl starts itself (a page's own
  // pictures and scripts load as they do for anybody). Default 0.
  delay_ms?: number;
  // Judge robots.txt by site-rules.json's crawler lists: search and AI search
  // crawlers in, AI training crawlers out. Off by default, because that is one
  // owner's choice and not a fault in anybody else's site.
  ai_crawlers?: boolean;
  max_pages?: number;
  exclude?: string[];           // regexes matched against the pathname
  external_links?: "check" | "skip";
  allow_external?: string[];    // hostnames (or regexes) never checked
  max_external?: number;
  mobile?: boolean;             // the mobile-friendliness pass; default on
  // false = this site is DELIBERATELY not for search engines (an app
  // subdomain behind a login, say). The robots.txt full block flips from the
  // audit's worst error to the expected state, and every check marked
  // index_only in site-rules.json goes quiet — while everything that matters
  // regardless of indexing (broken links, empty renders, JSON-LD, titles, the
  // whole mobile pass) still runs. Default true.
  indexable?: boolean;
};

type PageRecord = {
  url: string;
  status: number | null;
  redirects: number;
  // Set when the address leads to another page of this site. That page is
  // audited under its own address, so nothing below is filled in here.
  redirected_to: string | null;
  // Not a page (a PDF, a feed, a picture): only its status is judged.
  file: boolean;
  title: string | null;
  description: string | null;
  canonical: string | null;
  og_image: string | null;
  h1_count: number;
  noindex: boolean;
  linked_from: string[];
  findings: AuditFinding[];
};

type AuditFinding = Finding & { check: CheckId };

export type SiteAudit = {
  started_at: string;
  pages: Map<string, PageRecord>;
  site: AuditFinding[];
  findings: AuditFinding[];
  not_checked: string[];
};

/** Everything the desktop pass reads out of one rendered page. */
const EXTRACT = `(() => {
  const meta = (sel) => document.querySelector(sel)?.getAttribute("content") ?? null;
  return {
    title: document.title || null,
    description: meta('meta[name="description"]'),
    robots: [...document.querySelectorAll('meta[name="robots" i], meta[name="googlebot" i], meta[name="bingbot" i]')].map((m) => m.getAttribute("content") ?? "").join("\\n"),
    og: Object.fromEntries(["title", "description", "image"].map((k) => [k, meta('meta[property="og:' + k + '"]') ?? meta('meta[name="og:' + k + '"]')])),
    noAlt: [...document.querySelectorAll("img:not([alt])")].map((i) => i.getAttribute("src") ?? i.currentSrc ?? ""),
    canonical: document.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? null,
    h1Count: document.querySelectorAll("h1").length,
    jsonLd: [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => s.textContent ?? ""),
    anchors: [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")).filter(Boolean),
    bodyTextLength: (document.body?.innerText ?? "").trim().length,
  };
})()`;

/** The mobile-friendliness pass' page-side measurements. Simplified versions
 *  of what Google's mobile-friendly test measures; the tap-target rule in
 *  particular is reduced to "smaller than 24css px in both dimensions",
 *  which catches the obvious offenders without the full spacing analysis. */
const EXTRACT_MOBILE = `((limits) => {
  // The yardstick is screen.width (the device's ideal viewport), NOT
  // innerWidth: mobile Chrome EXPANDS the layout viewport to fit overflowing
  // content — a 1200px div on a 412px phone reports innerWidth 1208 — so
  // scrollWidth > innerWidth is a test that can never fire. Verified against
  // the stub: viewport meta present, 1200px div, innerWidth 1208.
  const vw = screen.width;
  const doc = document.documentElement;
  let smallText = 0, textNodes = 0;
  for (const el of document.querySelectorAll("p, li, span, td, a, label")) {
    const t = (el.childNodes[0]?.nodeType === 3 ? el.childNodes[0].textContent : "").trim();
    if (!t) continue;
    textNodes++;
    if (parseFloat(getComputedStyle(el).fontSize) < limits.small_text_px) smallText++;
    if (textNodes >= 400) break;
  }
  let tinyTargets = 0, targets = 0;
  for (const el of document.querySelectorAll("a[href], button, input, select")) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    targets++;
    // A tap on a control's label is a tap on the control: a 13px radio button
    // in a 34px label is fine, and its own box says nothing about it.
    const tiny = (box) => box.width < limits.tap_target_px && box.height < limits.tap_target_px;
    if ([r, ...[...(el.labels ?? [])].map((l) => l.getBoundingClientRect())].every(tiny)) tinyTargets++;
    if (targets >= 400) break;
  }
  // A page that clips its own width (overflow-x hidden or clip on html, or on
  // body when html leaves it alone) does not scroll sideways, though
  // scrollWidth still counts what is clipped. Artwork that runs off the edge
  // is fine there; words or controls that do are cut off, which is worse.
  const cuts = (el) => ["hidden", "clip"].includes(getComputedStyle(el).overflowX);
  const clipped = cuts(doc) || (getComputedStyle(doc).overflowX === "visible" && !!document.body && cuts(document.body));
  // Inside a box with its own scrolling or clipping, the edge is that box's.
  const ownBox = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement)
      if (getComputedStyle(p).overflowX !== "visible") return true;
    return false;
  };
  const cutOff = () => [...document.querySelectorAll("h1, h2, h3, p, li, td, label, a[href], button, input, select")].some((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left < vw && r.right > vw + 1 && !el.closest("[aria-hidden='true']") && !ownBox(el);
  });
  const wide = doc.scrollWidth > vw + 1;
  return {
    hasViewportMeta: !!document.querySelector('meta[name="viewport"]'),
    contentWiderThanViewport: wide && (!clipped || cutOff()),
    clipped,
    scrollWidth: doc.scrollWidth,
    viewportWidth: vw,
    smallTextPct: textNodes ? Math.round((smallText / textNodes) * 100) : 0,
    tinyTargets,
  };
})(${JSON.stringify(LIMITS)})`;

const normalize = (u: URL): string => {
  u.hash = "";
  return u.toString();
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const some = (list: string[], n = 3) => list.slice(0, n).join(", ") + (list.length > n ? ` and ${list.length - n} more` : "");

/** Another site may turn a crawler away (401, 403, 429); only these two say the page is not there. */
const gone = (status: number) => status === 404 || status === 410;

/**
 * Crawl one site and judge it. No collector, no job: `tick` is called before
 * every request, for a caller that has a lease to keep alive.
 */
export async function auditSite(
  startUrl: string,
  config: AuditConfig,
  opts: { pageTimeoutMs?: number; tick?: () => Promise<void> } = {},
): Promise<SiteAudit> {
  const started_at = new Date().toISOString();
  const indexable = config.indexable !== false;
  const maxPages = Math.max(1, Number(config.max_pages ?? 200));
  const delayMs = Math.max(0, Number(config.delay_ms ?? 0));
  const exclude = [...SKIP_PATHS, ...(config.exclude ?? []).map((p) => new RegExp(p))];
  const allowExternal = (config.allow_external ?? []).map((p) => new RegExp(p));
  const excluded = (u: URL) => exclude.some((re) => re.test(u.pathname));
  const origin = new URL(startUrl).origin;
  const pageTimeoutMs = opts.pageTimeoutMs ?? 30_000;
  const userAgent = config.user_agent;

  const pages = new Map<string, PageRecord>();
  const external = new Map<string, string[]>(); // url -> linked_from
  // Recorded at DISCOVERY time, keyed by target: a link's target usually has
  // no page record yet when the link is found (it is still in the queue), so
  // writing into the record would lose almost every linked_from — which is
  // exactly what made the broken-link check silently never fire.
  const linkedFrom = new Map<string, string[]>();
  const queue: string[] = [];
  const queued = new Set<string>();
  const enqueue = (n: string) => { if (!queued.has(n)) { queued.add(n); queue.push(n); } };
  const site: AuditFinding[] = [];
  const notChecked: string[] = [];

  /** The one place a finding is made: its level, and whether it applies at all, come from the rule file. */
  const finding = (check: CheckId, detail: string, page?: string, noindex = false): AuditFinding[] => {
    const rule = CHECKS[check];
    if (rule.index_only && (!indexable || noindex)) return [];
    return [{ severity: rule.level === "must" ? "error" : "warn", check, ...(page ? { page } : {}), detail }];
  };
  const add = (check: CheckId, detail: string, page?: string) => { site.push(...finding(check, detail, page)); };

  let last = 0;
  const turn = async () => {
    const wait = last + delayMs - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    await opts.tick?.();
  };
  const get = async (url: string, method = "GET") => {
    await turn();
    return fetch(url, {
      method, redirect: "follow", signal: AbortSignal.timeout(15_000),
      headers: userAgent ? { "user-agent": userAgent } : {},
    });
  };
  const statusOf = async (url: string, method = "GET") => {
    const res = await get(url, method);
    await res.body?.cancel();
    return res.status;
  };
  /** A file for machines. A single-page app answers an unknown path with its own HTML and a 200: that is "no such file". */
  const machineFile = async (url: string | URL): Promise<{ text: string | null; why: string }> => {
    try {
      const res = await get(String(url));
      const text = await res.text();
      if (!res.ok) return { text: null, why: `HTTP ${res.status}` };
      if (/text\/html/i.test(res.headers.get("content-type") ?? "") || /^\s*<(!doctype html|html)/i.test(text)) {
        return { text: null, why: "it answers with an HTML page" };
      }
      return { text, why: "" };
    } catch (e) {
      return { text: null, why: (e as Error).message.slice(0, 100) };
    }
  };

  // robots.txt. For an indexable site a full block is the audit's worst error;
  // for a deliberately non-indexable one the full block IS the correct state,
  // and a robots.txt that permits crawling is the surprise.
  const robotsFile = await machineFile(new URL("/robots.txt", origin));
  const robots: Robots = parseRobots(robotsFile.text ?? "");
  if (robotsFile.text === null) add("robots", `no robots.txt (${robotsFile.why})`);
  const closed = !robotsAllows(robots, "*");
  if (closed) add("robots-blocked", "robots.txt disallows / for every crawler — the whole site is blocked from indexing");
  if (!indexable && !closed) add("robots-open", "audit.json declares this site non-indexable, but robots.txt permits crawling");
  if (config.ai_crawlers) {
    const shut = CRAWLERS.search.filter((c) => !robotsAllows(robots, c));
    if (shut.length > 0) add("robots-ai-search", `robots.txt keeps out ${some(shut, 20)}`);
    const open = CRAWLERS.training.filter((c) => robotsAllows(robots, c));
    if (open.length > 0) add("robots-ai-training", `robots.txt lets in ${some(open, 20)}`);
  }

  // The sitemaps, before the crawl: a page nobody links to is still a page the
  // site asks search engines to show, so the crawl starts from these too. A
  // non-indexable site needs no sitemap, so the whole comparison is skipped.
  const inSitemap = new Set<string>();
  if (indexable) {
    const files = [...new Set([...robots.sitemaps, ...(robots.sitemaps.length ? [] : ["/sitemap.xml"])])];
    const seen = new Set<string>();
    let readable = 0;
    while (files.length > 0) {
      let file: URL;
      const named = files.shift()!;
      try { file = new URL(named, origin); } catch { add("sitemap", `not an address: ${named.slice(0, 100)}`); continue; }
      if (seen.has(file.href)) continue;
      seen.add(file.href);
      if (file.origin !== origin || excluded(file)) { notChecked.push(`${file} (sitemap on another site, or excluded)`); continue; }
      if (seen.size > 50) { add("coverage", "more than 50 sitemaps; the rest were not read"); break; }
      const xml = await machineFile(file);
      if (xml.text === null) { add("sitemap", `${file} cannot be read: ${xml.why}`, file.href); continue; }
      const map = parseSitemap(xml.text);
      files.push(...map.children);
      if (map.entries.length === 0 && map.children.length === 0) { add("sitemap", `${file} lists nothing`, file.href); continue; }
      readable++;
      const undated = map.entries.filter((e) => !e.lastmod || Number.isNaN(Date.parse(e.lastmod)));
      if (undated.length > 0) {
        add("sitemap-lastmod", `${undated.length} of ${map.entries.length} entries have no lastmod date that can be read, e.g. ${undated[0].loc}`, file.href);
      }
      for (const { loc } of map.entries) {
        let u: URL;
        try { u = new URL(loc); } catch { add("sitemap-entry", `<loc> is not an address: ${loc.slice(0, 100)}`, file.href); continue; }
        if (u.origin !== origin) { add("sitemap-entry", `${file} lists an address on another site: ${loc}`, loc); continue; }
        if (!excluded(u)) inSitemap.add(normalize(u));
      }
    }
    if (readable === 0 && !site.some((f) => f.check === "sitemap")) add("sitemap", "robots.txt names no sitemap on this site");
  }
  enqueue(normalize(new URL(startUrl)));
  for (const n of inSitemap) enqueue(n);

  const { chromium, devices } = await playwright();
  const browser = await chromium.launch(chromiumLaunchOptions());
  const asReader = { acceptDownloads: false, ...(userAgent ? { userAgent } : {}) };
  try {
    const context = await browser.newContext(asReader);
    let page = await context.newPage();

    while (queue.length > 0 && pages.size < maxPages) {
      const url = queue.shift()!;
      const rec: PageRecord = {
        url, status: null, redirects: 0, redirected_to: null, file: false, title: null, description: null,
        canonical: null, og_image: null, h1_count: 0, noindex: false, linked_from: [], findings: [],
      };
      const note = (check: CheckId, detail: string) => { rec.findings.push(...finding(check, detail, url, rec.noindex)); };
      pages.set(url, rec);
      try {
        await turn();
        const res = await page.goto(url, { waitUntil: "load", timeout: pageTimeoutMs }).catch(async (e: Error) => {
          // A link to a file the browser saves rather than shows.
          if (!/download is starting/i.test(e.message)) throw e;
          rec.file = true;
          rec.status = await statusOf(url);
          return null;
        });
        rec.status ??= res?.status() ?? null;
        for (let r = res?.request().redirectedFrom(); r; r = r.redirectedFrom()) rec.redirects++;
        if (rec.redirects > LIMITS.redirect_hops) note("redirects", `${rec.redirects}-hop redirect chain`);
        if ((rec.status ?? 0) >= 400) {
          note("status", `HTTP ${rec.status}`);
          continue;
        }
        if (rec.file) continue;
        const here = new URL(page.url());
        if (here.origin !== origin) {
          rec.redirected_to = here.href;
          note("redirects", `redirected off-origin to ${here.href}`);
          continue;
        }
        const landed = normalize(new URL(here));
        if (landed !== url) {
          rec.redirected_to = landed;
          if (!excluded(here)) enqueue(landed);
          continue;
        }
        const headers = await res?.allHeaders() ?? {};
        if (headers["content-type"] && !/html/i.test(headers["content-type"])) {
          rec.file = true;
          continue;
        }

        const d = await page.evaluate(EXTRACT) as {
          title: string | null; description: string | null; robots: string;
          og: { title: string | null; description: string | null; image: string | null };
          noAlt: string[]; canonical: string | null; h1Count: number; jsonLd: string[];
          anchors: string[]; bodyTextLength: number;
        };
        rec.title = d.title?.trim() || null;
        rec.description = d.description?.trim() || null;
        rec.canonical = d.canonical;
        rec.h1_count = d.h1Count;
        rec.noindex = saysNoindex(d.robots) || saysNoindex(headers["x-robots-tag"]);

        if (!rec.title) note("title", "no <title>");
        else {
          const problem = lengthProblem("title", rec.title);
          if (problem) note("title-length", problem);
        }
        if (!rec.description) note("description", "no meta description");
        else {
          const problem = lengthProblem("description", rec.description);
          if (problem) note("description-length", problem);
        }
        if (!d.canonical) note("canonical", "no canonical link");
        else {
          let canon: URL | null = null;
          try { canon = new URL(d.canonical, url); } catch { /* reported below */ }
          if (canon?.origin !== origin) note("canonical-origin", `canonical points off-origin: ${canon ?? d.canonical.slice(0, 100)}`);
          else rec.canonical = normalize(canon);
        }
        const lacks = (["title", "description", "image"] as const).filter((k) => !d.og[k]?.trim());
        if (lacks.length > 0) note("open-graph", `no ${lacks.map((k) => `og:${k}`).join(", ")}`);
        if (d.og.image?.trim()) {
          try { rec.og_image = new URL(d.og.image, url).href; } catch { note("open-graph-image", `og:image is not an address: ${d.og.image.slice(0, 100)}`); }
        }
        if (d.noAlt.length > 0) note("image-alt", `${d.noAlt.length} image(s) with no alt attribute: ${some(d.noAlt.map((s) => s.slice(0, 120)))}`);
        if (d.h1Count !== LIMITS.h1) note("headings", d.h1Count === 0 ? "no h1" : `${d.h1Count} h1 elements`);
        if (d.bodyTextLength === 0) note("render", "rendered body is empty — the SPA-shipped-broken signature");
        for (const [i, raw] of d.jsonLd.entries()) {
          try { JSON.parse(raw); } catch { note("structured-data", `JSON-LD block ${i + 1} does not parse`); }
        }

        for (const href of d.anchors) {
          let u: URL;
          try { u = new URL(href, page.url()); } catch { continue; }
          if (!/^https?:$/.test(u.protocol)) continue;
          if (u.origin === origin) {
            if (excluded(u)) continue;
            const n = normalize(u);
            enqueue(n);
            if (!linkedFrom.has(n)) linkedFrom.set(n, []);
            linkedFrom.get(n)!.push(url);
          } else {
            if (!external.has(u.toString())) external.set(u.toString(), []);
            external.get(u.toString())!.push(url);
          }
        }
      } catch (e) {
        note("load", (e as Error).message.split("\n")[0].slice(0, 200));
        // A tab whose navigation failed is still on its way to the browser's
        // own error page, and that interrupts the next page's load: one bad
        // page would be reported as several. So the next one gets a new tab.
        await page.close().catch(() => {});
        page = await context.newPage();
      }
    }
    await context.close();

    const all = [...pages.values()];
    const read = all.filter((r) => !r.file && !r.redirected_to && r.status !== null && r.status < 400);
    if (read.length === 0) add("load", `no page of ${origin} could be audited`);
    if (queue.length > 0) {
      // No silent caps: the crawl stopped before the site did.
      add("coverage", `crawl stopped at max_pages=${maxPages} with ${queue.length} URLs still queued`);
    }

    // The pages that stand for themselves: what search engines would list.
    const listed = read.filter((r) => !r.noindex && (!r.canonical || r.canonical === r.url));

    // Site-level: duplicates read across every crawled page.
    for (const field of ["title", "description"] as const) {
      const byValue = new Map<string, string[]>();
      for (const r of listed) {
        const v = r[field];
        if (v) byValue.set(v, [...(byValue.get(v) ?? []), r.url]);
      }
      for (const [v, urls] of byValue) {
        if (urls.length > 1) add(`duplicate-${field}`, `${urls.length} pages share the ${field} ${JSON.stringify(v.slice(0, 60))}: ${some(urls, 4)}`);
      }
    }
    // Broken internal links: a 4xx page someone links to is an error; the
    // linked_from list is what makes the report actionable.
    for (const r of all) {
      r.linked_from = [...new Set(linkedFrom.get(r.url) ?? [])];
      if ((r.status ?? 0) >= 400 && r.linked_from.length > 0) {
        add("broken-link", `${r.url} is HTTP ${r.status}, linked from ${some(r.linked_from)}`, r.url);
      }
      if (!inSitemap.has(r.url)) continue;
      if ((r.status ?? 0) >= 400) add("sitemap-entry", `the sitemap lists ${r.url}, which answers HTTP ${r.status}`, r.url);
      if (r.noindex) add("sitemap-noindex", `the sitemap lists ${r.url}, which asks not to be indexed`, r.url);
    }
    if (inSitemap.size > 0) {
      const missing = listed.filter((r) => !inSitemap.has(r.url)).map((r) => r.url);
      if (missing.length > 0) add("sitemap-coverage", `${missing.length} crawled page(s) absent from the sitemap: ${some(missing)}`);
    }

    // One look at each Open Graph picture, however many pages share it.
    const images = new Map<string, string[]>();
    for (const r of read) if (indexable && !r.noindex && r.og_image) images.set(r.og_image, [...(images.get(r.og_image) ?? []), r.url]);
    for (const [image, on] of images) {
      let why: string | null = null;
      try {
        const res = await get(image);
        await res.body?.cancel();
        const type = res.headers.get("content-type") ?? "";
        if (res.status >= 400) why = `answers HTTP ${res.status}`;
        else if (!type.startsWith("image/")) why = `is ${type || "of no stated type"}, not an image`;
      } catch (e) {
        why = `cannot be fetched (${(e as Error).message.slice(0, 80)})`;
      }
      if (why) add("open-graph-image", `og:image ${image} ${why}; used by ${some(on)}`, on[0]);
    }

    // llms.txt, and every address in it.
    if (indexable) {
      const at = new URL("/llms.txt", origin).href;
      const llms = await machineFile(at);
      if (llms.text === null) add("llms", `no llms.txt (${llms.why})`);
      else {
        const addresses = llmsAddresses(llms.text, at);
        if (addresses.length > LIMITS.llms_addresses) {
          add("coverage", `llms.txt names ${addresses.length} addresses; the first ${LIMITS.llms_addresses} were checked`);
        }
        const otherRobots = new Map<string, Robots | null>();
        /** Another site's own rules come first: null means its robots.txt could not be read, so nothing there is. */
        const mayRead = async (u: URL) => {
          if (!otherRobots.has(u.origin)) {
            const res = await get(new URL("/robots.txt", u.origin).href).catch(() => null);
            const text = await res?.text().catch(() => null);
            otherRobots.set(u.origin, res?.ok && text != null ? parseRobots(text) : res && res.status >= 400 && res.status < 500 ? parseRobots("") : null);
          }
          const rules = otherRobots.get(u.origin);
          return !!rules && robotsAllows(rules, /^[\w-]+/.exec(userAgent ?? "")?.[0] ?? "*", u.pathname + u.search);
        };
        for (const address of addresses.slice(0, LIMITS.llms_addresses)) {
          const u = new URL(address);
          const ours = u.origin === origin;
          if (!ours && allowExternal.some((re) => re.test(u.hostname))) { notChecked.push(`${address} (allow_external)`); continue; }
          let why: string | null = null;
          try {
            if (!ours && !await mayRead(u)) { notChecked.push(`${address} (its robots.txt says no, or cannot be read)`); continue; }
            const status = (ours ? pages.get(normalize(new URL(u)))?.status : null) ?? await statusOf(address);
            if (ours ? status >= 400 : gone(status)) why = `HTTP ${status}`;
          } catch (e) {
            why = (e as Error).message.slice(0, 80);
          }
          if (why) add(ours ? "llms-link" : "llms-external", `llms.txt names ${address}, which does not answer (${why})`, address);
        }
      }
    }

    // External links: bounded, allowlisted, and only ever a warning — a
    // third party's flake must not fail our nightly.
    if ((config.external_links ?? "check") === "check") {
      const toCheck = [...external.entries()]
        .filter(([u]) => !allowExternal.some((re) => re.test(new URL(u).hostname)))
        .slice(0, Math.max(0, Number(config.max_external ?? 50)));
      for (const [u, from] of toCheck) {
        try {
          let status = await statusOf(u, "HEAD");
          // Some hosts refuse HEAD; that is their right, not a broken link.
          if (status === 405 || status === 501) status = await statusOf(u);
          if (status >= 400) add("external-link", `${u} -> HTTP ${status} (linked from ${from[0]})`);
        } catch {
          add("external-link", `${u} unreachable (linked from ${from[0]})`);
        }
      }
      if (external.size > toCheck.length) {
        add("coverage", `${external.size - toCheck.length} external links not checked (allowlisted or over max_external)`);
      }
    }

    // The mobile-friendliness pass: same URL list, rendered under a phone
    // profile, findings in their own check namespace.
    if (config.mobile !== false) {
      const mobileContext = await browser.newContext({ ...devices["Pixel 7"], ...asReader });
      let mPage = await mobileContext.newPage();
      for (const rec of read) {
        const note = (check: CheckId, detail: string) => { rec.findings.push(...finding(check, detail, rec.url, rec.noindex)); };
        try {
          await turn();
          await mPage.goto(rec.url, { waitUntil: "load", timeout: pageTimeoutMs });
          const m = await mPage.evaluate(EXTRACT_MOBILE) as {
            hasViewportMeta: boolean; contentWiderThanViewport: boolean;
            scrollWidth: number; clipped: boolean; viewportWidth: number; smallTextPct: number; tinyTargets: number;
          };
          // The flagship: without the meta, mobile browsers render at the
          // 980px fallback width — the web-shots stub demonstrated exactly
          // this, at 980css px on every mobile profile.
          if (!m.hasViewportMeta) note("mobile-viewport", "no viewport meta — mobile renders at the 980px fallback width");
          // Without the meta this is implied by the viewport error above;
          // flagging both would state one defect twice.
          else if (m.contentWiderThanViewport) {
            note("mobile-overflow", `content is ${m.scrollWidth}px wide on a ${m.viewportWidth}px-wide device (${m.clipped ? "words or controls are cut off" : "horizontal scrolling"})`);
          }
          if (m.smallTextPct > LIMITS.small_text_pct) note("mobile-text", `${m.smallTextPct}% of sampled text is below ${LIMITS.small_text_px}px`);
          if (m.tinyTargets > 0) note("mobile-tap-targets", `${m.tinyTargets} tap target(s) smaller than ${LIMITS.tap_target_px}px in both dimensions`);
        } catch (e) {
          note("mobile-load", (e as Error).message.split("\n")[0].slice(0, 150));
          await mPage.close().catch(() => {});
          mPage = await mobileContext.newPage();
        }
      }
      await mobileContext.close();
    }
  } finally {
    await browser.close().catch(() => {});
  }

  return { started_at, pages, site, findings: [...site, ...[...pages.values()].flatMap((r) => r.findings)], not_checked: notChecked };
}

/** One finding as a row. The shape is schemas/site-audit.schema.json, and other programs load it: add, never rename. */
export type SiteAuditRow = { site: string; date: string; page: string | null; check: CheckId; level: Level; detail: string };

/** The run as rows for a table. A clean site has no rows, which is why the run states what it is about as well. */
export function siteAuditRows(startUrl: string, jobId: string, audit: SiteAudit) {
  const site = new URL(startUrl).hostname.replace(/^www\./, "");
  const date = audit.started_at.slice(0, 10);
  return {
    schema: 1,
    site,
    date,
    started_at: audit.started_at,
    job_id: jobId,
    start_url: startUrl,
    rules_version: RULES_VERSION,
    pages_crawled: audit.pages.size,
    rows: audit.findings.map((f): SiteAuditRow => ({
      site, date, page: f.page ?? null, check: f.check, level: f.severity === "error" ? "must" : "should", detail: f.detail,
    })),
  };
}

export async function runWebAudit(job: Job) {
  const startUrl = job.targets?.url;
  if (!startUrl) throw new Error("web-audit needs targets.url");
  const flows = job.suite?.flows;
  const { dir, suite } = flows ? resolveSiteDir(flows) : { dir: null, suite: new URL(startUrl).hostname };
  const found = dir ? readSiteConfig<AuditConfig>(dir, "audit.json") : null;
  // A spec the job names and this host does not have would mean a crawl with
  // no name, no pace and none of its exclusions.
  if (dir && !found) throw new Error(`web-audit was given suite.flows "${flows}", and this executor has no ${flows}/audit.json in its web-specs directory`);
  const config = found ?? {};
  if (config.url && new URL(config.url).origin !== new URL(startUrl).origin) {
    throw new Error(`${flows}/audit.json is for ${config.url}, not ${startUrl}`);
  }

  // Browsers only exist on FLEET_WEB hosts — same honesty rule as web-test.
  if (process.env.FLEET_WEB !== "1") {
    await postResult({
      job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok: false,
      error: `executor ${NAME} has no browsers; pin web-audit with targets.executor`,
    });
    log(`refused web-audit ${job.job_id}: no browsers on ${NAME}`);
    return;
  }

  // The lease outlives any single page; the beacon is what lets the crawl
  // outlive the lease. At least four to a lease, and never more than one a
  // request.
  const beaconEveryMs = Math.min(60_000, leaseBudgetS(job) * 250);
  let beaconed = Date.now();
  const audit = await auditSite(startUrl, config, {
    pageTimeoutMs: Math.min(30_000, leaseBudgetS(job) * 1000),
    tick: async () => {
      if (Date.now() - beaconed < beaconEveryMs) return;
      beaconed = Date.now();
      await postBeacon(job.job_id, "web:audit", {}).catch(() => {});
    },
  });

  const { pages, site, findings: all } = audit;
  const totals = countBySeverity(all);
  const report = await uploadReport(`${job.job_id}-audit-report.json`, {
    suite, start_url: startUrl,
    pages_crawled: pages.size,
    pages: Object.fromEntries([...pages.entries()].map(([u, r]) => [u, { ...r, linked_from: r.linked_from.slice(0, 10) }])),
    site_findings: site,
    not_checked: audit.not_checked,
    totals,
  });
  const rows = await uploadReport(`${job.job_id}-site-audit.json`, siteAuditRows(startUrl, job.job_id, audit));
  const ok = totals.issues_error === 0;
  const firstError = all.find((f) => f.severity === "error");
  const failedPages = new Set(all.filter((f) => f.severity === "error").map((f) => f.page ?? "site"));
  await postResult({
    job_id: job.job_id, device_id: "web:audit", iter: 0, ok,
    metrics: { pages_crawled: pages.size, ...totals },
    test: { passed: [...pages.keys()].filter((u) => !failedPages.has(u)).length, failed: failedPages.size, artifacts: [report, rows] },
    error: ok ? undefined : `${totals.issues_error} error(s), e.g. ${firstError?.check}: ${firstError?.detail.slice(0, 140)}`,
  });
  log(`web-audit ${startUrl}: ${pages.size} pages, ${totals.issues_error} errors / ${totals.issues_warn} warnings`);
  await postResult({ job_id: job.job_id, device_id: `host:${NAME}`, iter: 0, final: true, ok });
}
