// web-audit's rules, against sites in this process with one fault planted of
// each kind. A fault the audit misses fails, and so does a finding nobody
// planted: an audit that cries on a sound page is one nobody reads.
//
// The half that drives a browser says SKIPPED where there is none, which
// includes CI. The parsers, the site specs and the schedules are checked
// everywhere.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const servers: Server[] = [];
const serve = (handler: (req: IncomingMessage, res: ServerResponse) => void) => new Promise<string>((resolve) => {
  const srv = createServer(handler);
  servers.push(srv);
  srv.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`));
});

// A collector that only takes notes. fleet-client reads its address on import,
// so this and the specs directory come before the audit is loaded.
const posted: any[] = [];
const artifacts = new Map<string, any>();
const temp = mkdtempSync(path.join(tmpdir(), "fleet-site-audit-"));
process.env.FLEET_WEB = "1";
process.env.FLEET_WEB_SPECS_DIR = temp;
process.env.FLEET_URL = await serve((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c)).on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString() || "null");
    if (req.url === "/results") posted.push(body);
    else artifacts.set(String(req.headers["x-artifact-name"]), body);
    res.setHeader("content-type", "application/json").end(JSON.stringify({ sha256: `sha-of-${req.headers["x-artifact-name"]}` }));
  });
});

const { llmsAddresses, parseRobots, parseSitemap, robotsAllows, saysNoindex } = await import("../src/web/site-files.js");
const { CHECKS, CRAWLERS, lengthProblem } = await import("../src/web/site-rules.js");
const { auditSite, runWebAudit } = await import("../src/web/audit.js");
const { browserAvailable } = await import("../src/browser.js");
const { specProblems } = await import("../src/api/v1/spec-check.js");
const { siteAuditSchedules } = await import("./site-audit-schedules.js");
type Config = import("../src/web/audit.js").AuditConfig;

let failed = 0;
const check = (name: string, cond: boolean, detail = "") => {
  if (!cond) failed++;
  console.log(`  ${cond ? "ok  " : "FAIL"}  ${name}${cond ? "" : ` ${detail}`}`);
};

// --- robots.txt, sitemaps, llms.txt ---------------------------------------
const HOUSE = `# who may read
User-agent: *
${CRAWLERS.search.map((c) => `User-agent: ${c}`).join("\n")}
Content-Signal: search=yes,ai-input=yes,ai-train=no
Allow: /

${CRAWLERS.training.map((c) => `User-agent: ${c}`).join("\n")}
Disallow: /
`;
{
  const house = parseRobots(HOUSE);
  check("the house robots.txt lets search in and keeps training out",
    CRAWLERS.search.every((c) => robotsAllows(house, c)) && CRAWLERS.training.every((c) => !robotsAllows(house, c)) && robotsAllows(house, "*"));
  const r = parseRobots("User-agent: a\nDisallow:\n\nUser-agent: B\nDisallow: /\nAllow: /open\n\nUser-agent: b\nDisallow: /open/shut$\n\nUser-agent: *\nDisallow: /*.pdf$\nSitemap: https://x.example/s.xml # here");
  check("robots.txt: an empty Disallow allows", robotsAllows(r, "A", "/any"));
  check("robots.txt: groups for one crawler are read together, longest rule first",
    !robotsAllows(r, "b", "/") && robotsAllows(r, "b", "/open/up") && !robotsAllows(r, "b", "/open/shut"));
  check("robots.txt: wildcards, and * for everybody else", !robotsAllows(r, "c", "/a/b.pdf") && robotsAllows(r, "c", "/a/b.pdf.html"));
  check("robots.txt: the sitemap line", r.sitemaps[0] === "https://x.example/s.xml", JSON.stringify(r.sitemaps));
  const map = parseSitemap(`<urlset><url><loc>https://x.example/?a=1&amp;b=2</loc><image:image><image:loc>https://x.example/i.png</image:loc></image:image><lastmod>2026-01-02</lastmod></url><url>\n<loc> https://x.example/two </loc></url></urlset>`);
  check("sitemap: addresses and dates", JSON.stringify(map.entries) === JSON.stringify([{ loc: "https://x.example/?a=1&b=2", lastmod: "2026-01-02" }, { loc: "https://x.example/two", lastmod: null }]), JSON.stringify(map));
  check("sitemap: an index", parseSitemap("<sitemapindex><sitemap><loc>https://x.example/a.xml</loc></sitemap></sitemapindex>").children[0] === "https://x.example/a.xml");
  const found = llmsAddresses("- [A](/a): one\n- [B](https://b.example/x#part \"t\")\nSee https://c.example/y. <!-- [no](/no) --> [mail](mailto:a@example.com)", "https://x.example/llms.txt");
  check("llms.txt: linked, relative and bare addresses", JSON.stringify(found) === JSON.stringify(["https://x.example/a", "https://b.example/x", "https://c.example/y"]), JSON.stringify(found));
  const hidden = llmsAddresses("[A](/a) <!-- [no](/no) --> [B](/b) <!-- <!-- [no](/no2) --> [C](/c) <!-- [no](/no3)", "https://x.example/llms.txt");
  check("llms.txt: a comment hides its addresses, and one never closed hides the rest", JSON.stringify(hidden) === JSON.stringify(["https://x.example/a", "https://x.example/b", "https://x.example/c"]), JSON.stringify(hidden));
  const url = (n: string) => `<url><loc>https://x.example/${n}</loc></url>`;
  const shown = parseSitemap(`<urlset><!-- ${url("no")} -->${url("a")}<!--x-->${url("b")}<!-- ${url("no2")}</urlset>`).entries.map((e) => e.loc);
  check("sitemap: the same for its comments", JSON.stringify(shown) === JSON.stringify(["https://x.example/a", "https://x.example/b"]), JSON.stringify(shown));
  check("noindex: for everybody, for one crawler, and not at all",
    saysNoindex("noindex, nofollow") && saysNoindex("none") && saysNoindex("googlebot: nofollow, noindex") && !saysNoindex("otherbot: noindex, nofollow") && !saysNoindex("index, follow") && !saysNoindex(null)
    && saysNoindex("max-snippet: 5, noindex"));
  check("lengths: the limits themselves are fine, one past them is not",
    [30, 65].every((n) => !lengthProblem("title", "x".repeat(n))) && [29, 66].every((n) => lengthProblem("title", "x".repeat(n)))
    && [70, 165].every((n) => !lengthProblem("description", "x".repeat(n))) && [69, 166].every((n) => lengthProblem("description", "x".repeat(n))));
}

// --- the site specs and their schedules ------------------------------------
{
  const dir = path.join(ROOT, "examples/web-specs/sites");
  const schedules = siteAuditSchedules();
  const sites = readdirSync(dir).sort();
  check("every site spec has a weekly schedule", sites.length > 0 && sites.every((s) => schedules[`weekly-site-audit-${s}`]) && Object.keys(schedules).length === sites.length);
  check("no two crawls start together", new Set(Object.values(schedules).map((s) => s.cron)).size === sites.length);
  for (const s of sites) {
    const spec = JSON.parse(readFileSync(path.join(dir, s, "audit.json"), "utf8")) as Config;
    const url = new URL(spec.url!);
    check(`${s}: indexable, named, paced, and judged by the crawler rule`,
      url.protocol === "https:" && url.hostname === s && spec.indexable === true && spec.ai_crawlers === true
      && /^TaylabReach\/\S+ \(\+https:\/\/taylab\.tech\/bot\)$/.test(spec.user_agent ?? "") && spec.delay_ms! >= 5000
      && !(spec.exclude ?? []).some((p) => new RegExp(p).test(url.pathname)));
    const problems = specProblems({ job_id: `check-${s}`, ...schedules[`weekly-site-audit-${s}`].template });
    check(`${s}: the scheduled job is one the collector takes`, problems.length === 0, JSON.stringify(problems));
  }
}

// --- the crawl ---------------------------------------------------------------
type Page = {
  title?: string; description?: string; canonical?: string | null; head?: string; body?: string; h1?: string;
  viewport?: string; og?: string; status?: number; headers?: Record<string, string>; raw?: string; type?: string; drop?: (hit: number) => boolean;
};
const UA = "SiteAuditTest/1.0 (+https://example.com)";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** A site from a table of pages. Whatever a page does not say is sound. */
async function site(pages: (origin: string) => Record<string, Page>) {
  const seen: { path: string; ua?: string; at: number }[] = [];
  let table: Record<string, Page> = {};
  const origin = await serve((req, res) => {
    const at = req.url!;
    seen.push({ path: at, ua: req.headers["user-agent"], at: Date.now() });
    if (at === "/card.png") return void res.setHeader("content-type", "image/png").end(PNG);
    const p = table[at] ?? table["*"];
    if (!p) return void res.writeHead(404, { "content-type": "text/html" }).end("<title>Not found</title>gone");
    if (p.drop?.(seen.filter((s) => s.path === at).length)) return void req.socket.destroy();
    for (const [k, v] of Object.entries(p.headers ?? {})) res.setHeader(k, v);
    if (p.raw !== undefined) return void res.writeHead(p.status ?? 200, { "content-type": p.type ?? "text/plain" }).end(p.raw);
    const title = p.title ?? `A sound page title for the address ${at}`;
    const description = p.description ?? `What a person finds at ${at}, said in one sentence that is long enough for a search result.`;
    res.writeHead(p.status ?? 200, { "content-type": "text/html" }).end(`<!doctype html><html><head>
      ${title && `<title>${title}</title>`}${description && `<meta name="description" content="${description}">`}
      ${p.viewport ?? '<meta name="viewport" content="width=device-width">'}
      ${p.canonical === null ? "" : `<link rel="canonical" href="${p.canonical ?? at}">`}
      ${p.og ?? '<meta property="og:title" content="t"><meta property="og:description" content="d"><meta property="og:image" content="/card.png">'}
      ${p.head ?? ""}</head><body style="font-size:16px">${p.h1 ?? "<h1>Heading</h1>"}${p.body ?? "<p>Some words.</p>"}</body></html>`);
  });
  table = pages(origin);
  return { origin, seen };
}
const links = (...to: string[]) => to.map((t) => `<p style="font-size:30px"><a href="${t}">to ${t}</a></p>`).join("");
const sitemap = (origin: string, paths: string[], lastmod = "<lastmod>2026-01-02</lastmod>") =>
  ({ type: "application/xml", raw: `<urlset>${paths.map((p) => `<url><loc>${p.startsWith("http") ? p : origin + p}</loc>${lastmod}</url>`).join("")}</urlset>` });

/** Run the audit and compare "check page" lines, both ways. */
async function expectFindings(name: string, origin: string, config: Config, want: string[], start = "/") {
  const audit = await auditSite(origin + start, { user_agent: UA, ai_crawlers: true, ...config }, { pageTimeoutMs: 20_000 });
  const got = audit.findings.map((f) => `${f.check} ${(f.page ?? "-").replace(origin, "")}`).sort();
  const missed = want.filter((w) => !got.includes(w));
  const extra = got.filter((g) => !want.includes(g));
  check(name, missed.length === 0 && extra.length === 0,
    `\n        missed: ${missed.join(" | ") || "none"}\n        not planted: ${audit.findings.filter((f) => extra.includes(`${f.check} ${(f.page ?? "-").replace(origin, "")}`)).map((f) => `${f.check} ${f.page ?? ""} ${f.detail}`).join(" | ") || "none"}`);
  for (const g of got) covered.add(g.split(" ")[0]);
  return audit;
}
const covered = new Set<string>();

const browser = await browserAvailable();
if (!browser.ok) {
  console.log(`  SKIPPED the crawl of the planted sites: ${browser.detail}`);
} else {
  // Another site: one address that exists, one that does not, one that turns
  // crawlers away, and one its robots.txt closes.
  const other = await site(() => ({
    "/robots.txt": { raw: "User-agent: *\nDisallow: /closed\n" }, "/here": {}, "/wall": { status: 403 }, "/closed": {},
  }));

  // 1. A sound site has no findings, whatever harmless things it does.
  const sound = await site((o) => ({
    "/robots.txt": { raw: `${HOUSE}\nSitemap: ${o}/index.xml\n` },
    "/index.xml": { type: "application/xml", raw: `<sitemapindex><sitemap><loc>${o}/pages.xml</loc></sitemap></sitemapindex>` },
    "/pages.xml": sitemap(o, ["/", "/orphan", "/new", "/private/listed"]),
    "/llms.txt": { raw: `# Site\n- [Home](/): start\n- [Elsewhere](${other.origin}/here)\n- ${other.origin}/wall\n- ${other.origin}/closed\n- https://skipped.example/x\n` },
    "/": { body: `<img src="/card.png" alt="">${links("/old", "/data.csv", "/feed.xml", "/#part", "/?ref=x", "/hidden", "/private/x", "/cdn-cgi/l/email-protection", `${other.origin}/gone`)}` },
    "/?ref=x": { title: "A sound page title for the address /", canonical: "/" },
    "/old": { status: 302, headers: { location: "/new" }, raw: "" },
    "/new": {},
    // A small radio button in a label a thumb can hit, around it or beside it.
    "/orphan": { body: '<p>Words.</p><label style="display:block;padding:8px"><input type="radio"> iPhone</label><input type="checkbox" id="c"><label for="c" style="display:inline-block;padding:8px">Android</label>' },
    "/hidden": { title: "Short", description: "", canonical: null, og: "", head: '<meta name="robots" content="noindex">' },
    "/data.csv": { type: "text/csv", headers: { "content-disposition": "attachment" }, raw: "a,b\n" },
    "/feed.xml": { type: "application/xml", raw: "<rss/>" },
  }));
  const soundConfig: Config = { exclude: ["^/private/"], external_links: "skip", allow_external: ["^skipped\\.example$"] };
  const clean = await expectFindings("a sound site has no findings", sound.origin, soundConfig, []);
  check("a page only the sitemap names is audited", clean.pages.get(`${sound.origin}/orphan`)?.h1_count === 1);
  check("a download, a feed and a redirect are not judged as pages",
    clean.pages.get(`${sound.origin}/data.csv`)?.file === true && clean.pages.get(`${sound.origin}/feed.xml`)?.file === true
    && clean.pages.get(`${sound.origin}/old`)?.redirected_to === `${sound.origin}/new`);
  check("excluded paths are never requested", !sound.seen.some((s) => /private|cdn-cgi/.test(s.path)));
  check("what was not checked is said", clean.not_checked.length === 2 && /closed/.test(clean.not_checked[0]) && !other.seen.some((s) => s.path === "/closed"), JSON.stringify(clean.not_checked));
  const names = [...sound.seen, ...other.seen].filter((s) => s.path !== "/favicon.ico" && s.ua !== UA);
  check("every request gives the reader's name", names.length === 0, JSON.stringify(names.slice(0, 3)));

  // 2. The same site cut short.
  await expectFindings("a crawl that stopped early says so", sound.origin, { ...soundConfig, max_pages: 1, mobile: false }, ["coverage -"]);

  // 3. One planted fault of each kind, one page each.
  const faults: Record<string, Page> = {
    "/untitled": { title: "" },
    "/short-title": { title: "Too short" },
    "/long-title": { title: "A title that goes on and on, well past what any search result will ever show" },
    "/undescribed": { description: "" },
    "/short-description": { description: "Too short." },
    "/long-description": { description: "word ".repeat(40) },
    "/no-canonical": { canonical: null },
    "/canonical-elsewhere": { canonical: "https://elsewhere.example/" },
    "/no-h1": { h1: "" },
    "/two-h1": { h1: "<h1>One</h1><h1>Two</h1>" },
    "/bad-json-ld": { head: '<script type="application/ld+json">{"a":</script>' },
    "/no-open-graph": { og: '<meta property="og:title" content="t">' },
    "/dead-card": { og: '<meta property="og:title" content="t"><meta property="og:description" content="d"><meta property="og:image" content="/missing.png">' },
    "/card-is-a-page": { og: '<meta property="og:title" content="t"><meta property="og:description" content="d"><meta property="og:image" content="/two-h1">' },
    "/no-alt": { body: '<img src="/card.png"><p>Words.</p>' },
    "/empty": { h1: "", body: "" },
    "/twin-a": { title: "Two pages that share the same title", description: "Two pages that share this same description, which is long enough to be sound." },
    "/twin-b": { title: "Two pages that share the same title", description: "Two pages that share this same description, which is long enough to be sound." },
    "/noindex-meta": { head: '<meta name="robots" content="noindex">' },
    "/noindex-header": { headers: { "x-robots-tag": "noindex, nofollow" } },
    "/no-viewport": { viewport: "" },
    "/wide": { body: '<div style="width:1200px">Words.</div>' },
    // Artwork that runs off a page which clips its own width scrolls nothing: no finding. Words that do are cut off.
    "/clipped-art": { head: "<style>body{overflow-x:clip}</style>", body: '<svg style="position:absolute;right:-80px" width="300" height="50" aria-hidden="true"></svg><div style="overflow-x:auto"><p style="width:1200px">A box that scrolls by itself.</p></div><p>Words.</p>' },
    "/clipped-words": { head: "<style>body{overflow-x:hidden}</style>", body: '<p style="width:1200px">Words that run off the edge.</p>' },
    "/tiny-text": { h1: "<h1>Heading</h1>", body: `${'<p style="font-size:8px">small words</p>'.repeat(5)}` },
    "/tiny-target": { body: '<button style="width:10px;height:10px;padding:0"></button><p>Words.</p>' },
    "/tiny-label": { body: '<label style="display:block;width:20px;height:20px;overflow:hidden"><input type="radio" style="width:13px;height:13px;margin:0"></label><p>Words.</p>' },
    "/drops": { drop: () => true },
    "/drops-on-a-phone": { drop: (hit) => hit > 1 },
    "/hop": { status: 302, headers: { location: "/hop2" }, raw: "" },
    "/hop2": { status: 302, headers: { location: "/twin-a" }, raw: "" },
  };
  const faulty = await site((o) => ({
    ...faults,
    "/": { body: links(...Object.keys(faults).filter((p) => p !== "/hop2"), "/unlisted", "/dead", `${other.origin}/gone`) },
    "/unlisted": {},
    "/robots.txt": { raw: `User-agent: *\nAllow: /\n\nUser-agent: PerplexityBot\nDisallow: /\n\nUser-agent: GPTBot\nDisallow: /\n\nSitemap: ${o}/dated.xml\nSitemap: ${o}/undated.xml\nSitemap: ${o}/missing.xml\n` },
    "/dated.xml": sitemap(o, ["/", "/dead-in-sitemap", "https://elsewhere.example/page", ...Object.keys(faults).filter((p) => !p.startsWith("/hop"))]),
    "/undated.xml": sitemap(o, ["/twin-a"], ""),
    "/llms.txt": { raw: `- [Gone](/gone-from-llms)\n- [Theirs](${other.origin}/gone)\n` },
  }));
  await expectFindings("every planted fault is found, and nothing else", faulty.origin, {}, [
    "title /untitled", "title-length /short-title", "title-length /long-title",
    "description /undescribed", "description-length /short-description", "description-length /long-description",
    "canonical /no-canonical", "canonical-origin /canonical-elsewhere",
    "headings /no-h1", "headings /two-h1", "structured-data /bad-json-ld",
    "open-graph /no-open-graph", "open-graph-image /dead-card", "open-graph-image /card-is-a-page", "image-alt /no-alt",
    "headings /empty", "render /empty", "duplicate-title -", "duplicate-description -",
    "sitemap-noindex /noindex-meta", "sitemap-noindex /noindex-header",
    "mobile-viewport /no-viewport", "mobile-overflow /wide", "mobile-overflow /clipped-words", "mobile-text /tiny-text", "mobile-tap-targets /tiny-target", "mobile-tap-targets /tiny-label",
    "load /drops", "mobile-load /drops-on-a-phone", "redirects /hop",
    "status /dead", "broken-link /dead", "status /dead-in-sitemap", "sitemap-entry /dead-in-sitemap", "sitemap-entry https://elsewhere.example/page",
    "sitemap /missing.xml", "sitemap-lastmod /undated.xml", "sitemap-coverage -",
    "robots-ai-search -", "robots-ai-training -", "llms-link /gone-from-llms", `llms-external ${other.origin}/gone`, "external-link -",
  ]);

  // 4. A site with none of the three files, whose app answers every path.
  const bare = await site(() => ({ "*": { canonical: "/", title: "The one page of a single-page app" } }));
  await expectFindings("files a single-page app only pretends to have are missing", bare.origin, { ai_crawlers: false }, ["robots -", "sitemap /sitemap.xml", "llms -"]);

  // 5. A site that shuts everybody out, and one that should and does not.
  const shut = await site((o) => ({ "/robots.txt": { raw: "User-agent: *\nDisallow: /\n" }, "/sitemap.xml": sitemap(o, ["/"]), "/llms.txt": { raw: "# Site" }, "/": {} }));
  await expectFindings("a site closed to every crawler", shut.origin, { mobile: false }, ["robots-blocked -", "robots-ai-search -"]);
  const app = await site(() => ({ "/robots.txt": { raw: "User-agent: *\nAllow: /\n" }, "/": { title: "App", description: "", canonical: null, og: "" } }));
  await expectFindings("a site that is not for search engines is judged as one", app.origin, { indexable: false, mobile: false }, ["robots-open -"]);

  const missing = Object.keys(CHECKS).filter((c) => !covered.has(c));
  check("every check in site-rules.json was seen to fire", missing.length === 0, missing.join(", "));

  // 6. The pace, measured where it matters: at the site.
  sound.seen.length = 0;
  await auditSite(sound.origin + "/", { ...soundConfig, user_agent: UA, delay_ms: 200, max_pages: 3, mobile: false });
  const asked = sound.seen.filter((s) => !["/card.png", "/favicon.ico", "/new"].includes(s.path)).map((s) => s.at);
  const gaps = asked.slice(1).map((t, i) => t - asked[i]);
  check("requests keep their distance", gaps.length >= 4 && gaps.every((g) => g >= 150), gaps.join(", "));

  // 7. As a job: the report, the rows and the verdict.
  const spec = (name: string, config: Config) => {
    mkdirSync(path.join(temp, name), { recursive: true });
    writeFileSync(path.join(temp, name, "audit.json"), JSON.stringify(config));
  };
  const job = (id: string, flows: string, url: string) => runWebAudit({ job_id: id, workload: "web-audit", suite: { kind: "playwright", flows }, targets: { url } } as any);
  spec("sites/shut", { url: shut.origin, user_agent: UA, mobile: false });
  await job("job-1", "sites/shut", `${shut.origin}/`);
  const run = artifacts.get("job-1-site-audit.json");
  const validate = new Ajv({ strict: false }).compile(JSON.parse(readFileSync(path.join(ROOT, "schemas/site-audit.schema.json"), "utf8")));
  check("the rows match their schema", validate(run) === true, JSON.stringify(validate.errors));
  check("a row says site, date, page, check, level and detail",
    run?.rows.length === 1 && run.rows[0].site === "127.0.0.1" && run.rows[0].date === run.started_at.slice(0, 10) && run.rows[0].page === null
    && run.rows[0].check === "robots-blocked" && run.rows[0].level === "must" && run.rows[0].detail.length > 0, JSON.stringify(run?.rows));
  const row = posted.find((p) => p.kind === "result" && p.device_id === "web:audit");
  check("a must finding fails the job, and both files are named on its result",
    row?.ok === false && row.metrics.issues_error === 1 && row.test.artifacts.length === 2 && row.test.artifacts.includes("sha-of-job-1-site-audit.json"), JSON.stringify(row));
  const refusal = (flows: string, url: string) => job("job-2", flows, url).then(() => "", (e: Error) => e.message);
  check("a spec this host does not have is a failure, not a crawl without a name", /no sites\/nowhere\/audit\.json/.test(await refusal("sites/nowhere", sound.origin)));
  check("a spec for another site is refused", /is for .*, not /.test(await refusal("sites/shut", sound.origin)));
}

for (const s of servers) { s.closeAllConnections(); s.close(); }
rmSync(temp, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
