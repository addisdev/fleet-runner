/**
 * web-read, against a server in this process and nothing else.
 *
 * Two halves. The decisions that need no browser (what counts as a public
 * address, what counts as a challenge, how a result closes a job) always run.
 * The reading itself drives a real headless Chromium, and is SKIPPED, out loud,
 * where there is none: a mocked browser would agree with whatever this file
 * believes about redirects, which is the thing worth checking.
 *
 * The pages live on made-up public names. Only the network underneath is
 * swapped (names resolve to a public address, sockets open to this process), so
 * the address check is the real one and is never switched off.
 */
import { readFileSync } from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { browserAvailable } from "../src/browser.js";
import { closingStatus } from "../src/skip.js";
import { isPublicAddress, publicAddressOf, startPublicProxy, type Net } from "../src/web/public-net.js";
import { challengeIn, type Built } from "../src/workloads/web-read/challenge.js";
import { runWith } from "../src/workloads/web-read/index.js";
import { cutBytes } from "../src/workloads/web-read/read.js";
import type { Job, WorkloadCtx } from "../src/workloads/types.js";

let failed = 0;
let passed = 0;
const check = (name: string, cond: boolean, detail = "") => {
  console.log(`  ${cond ? "ok  " : "FAIL"}  ${name}${cond || !detail ? "" : ` — ${detail}`}`);
  if (cond) passed++;
  else failed++;
};

const UA = "ExampleReader/1.0 (+https://example.com/reader)";
const SECRET = "words nobody may quote";

// --- the site ---------------------------------------------------------------

type Seen = { host: string; path: string; method: string; ua?: string; cookie?: string };
let seen: Seen[] = [];
const html = (body: string, title = "Fixture") =>
  `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const go = (to: string) => html(`<p>${SECRET}</p><script>location.href = ${JSON.stringify(to)}</script>`);

const PAGES: Record<string, { status?: number; headers?: http.OutgoingHttpHeaders; body?: string }> = {
  "/shell": { body: html(`<div id="app"></div><script src="/app.js"></script>`, "Shell") },
  "/app.js": {
    headers: { "content-type": "text/javascript" },
    body: `setTimeout(() => { document.getElementById("app").innerHTML = "<h1>Built by a script</h1><p hidden>not shown</p>"; }, 150)`,
  },
  "/hop1": { status: 302, headers: { location: "/hop2" } },
  "/hop2": { status: 301, headers: { location: "http://moved.example/landed" } },
  "/landed": { body: html(`<p>Landed</p>`) },
  "/within": { body: go("/landed") },
  "/away": { body: go("http://other.example/landed") },
  "/forbidden": { status: 403, body: html(SECRET) },
  "/busy": { status: 429, body: html(SECRET) },
  // Solves itself at once, which is exactly what must not be waited for.
  "/challenge": { body: html(`${SECRET}<script>setTimeout(() => { location.href = "/landed" }, 200)</script>`, "Just a moment...") },
  "/to-private": { status: 302, headers: { location: "http://inside.example/landed" } },
  "/fetches-private": { body: html(`<p id="r">waiting</p><script>fetch("http://inside.example/landed", { mode: "no-cors" }).then(() => r.textContent = "reached", () => r.textContent = "blocked")</script>`) },
  "/cookie": {
    headers: { "set-cookie": "who=me; Path=/" },
    body: html(`<p id="r"></p><script>r.textContent = "stored: " + localStorage.getItem("k"); localStorage.setItem("k", "v")</script>`),
  },
  "/posts": { body: html(`<p>Still here</p><form method="post" action="/landed"></form><script>document.forms[0].submit()</script>`) },
  "/file": { headers: { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=x.bin" }, body: "x" },
  "/missing": { status: 404, body: html("<p>No such page</p>") },
};
for (let i = 1; i <= 7; i++) PAGES[`/chain${i}`] = { status: 302, headers: { location: `/chain${i + 1}` } };
for (let i = 3; i <= 7; i++) PAGES[`/five${i}`] = { status: 302, headers: { location: i === 7 ? "/landed" : `/five${i + 1}` } };

const site = http.createServer((req, res) => {
  const path = req.url ?? "/";
  seen.push({ host: req.headers.host ?? "", path, method: req.method ?? "", ua: req.headers["user-agent"], cookie: req.headers.cookie });
  const page = PAGES[path] ?? { status: 404, body: "" };
  res.writeHead(page.status ?? 200, { "content-type": "text/html; charset=utf-8", ...page.headers });
  res.end(page.body ?? "");
});
await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
const sitePort = (site.address() as AddressInfo).port;

const fakeNet: Net = {
  lookup: async (host) => {
    if (host === "inside.example") return ["192.168.1.10"];
    if (host === "mixed.example") return ["93.184.216.34", "10.0.0.5"];
    if (host.endsWith(".example")) return ["93.184.216.34"];
    throw new Error("no such name");
  },
  connect: () => net.connect({ host: "127.0.0.1", port: sitePort }),
};

// --- running a job ----------------------------------------------------------

type Row = Record<string, any>;
async function read(url: string, params: Record<string, unknown> = {}) {
  const rows: Row[] = [];
  const uploads: Record<string, string> = {};
  const ctx = {
    host: "test-host",
    log: () => {},
    postResult: async (row: Row) => { rows.push(JSON.parse(JSON.stringify(row))); },
    uploadArtifact: async (file: string, name: string) => {
      uploads[name] = readFileSync(file, "utf8");
      return `sha-of-${name}`;
    },
  } as unknown as WorkloadCtx;
  seen = [];
  await runWith({
    job_id: "t", workload: "web-read", targets: { url },
    params: { user_agent: UA, wait_ms: 500, ...params },
  } as Job, ctx, fakeNet);
  const final = rows.find((r) => r.final) ?? {};
  const closing = closingStatus(rows.map((r) => ({ device_id: r.device_id, payload: r })), final);
  return { rows, uploads, closing, page: (rows.find((r) => r.web_read)?.web_read ?? {}) as Row, seen: [...seen] };
}
const quotesNothing = (r: Awaited<ReturnType<typeof read>>) =>
  !JSON.stringify(r.rows).includes(SECRET) && Object.keys(r.uploads).length === 0 && !("text" in r.page) && !("title" in r.page);

// --- without a browser ------------------------------------------------------

console.log("  -- no browser needed");
for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.0.1", "169.254.169.254", "100.100.1.1", "0.0.0.0", "224.0.0.251",
  "::1", "::", "fe80::1%en0", "fd00::1", "::ffff:192.168.0.1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "2002:a00:1::", "nonsense"])
  check(`${ip} is not public`, !isPublicAddress(ip));
for (const ip of ["93.184.216.34", "172.32.0.1", "100.128.0.1", "2606:2800:220:1::1"]) check(`${ip} is public`, isPublicAddress(ip));
for (const host of ["inside.example", "mixed.example", "[::1]", new URL("http://2130706433/").hostname])
  check(`${host} is refused`, await publicAddressOf(host, fakeNet).then(() => false, () => true));

{
  const proxy = await startPublicProxy(fakeNet);
  const port = Number(new URL(proxy.url).port);
  const say = (line: string) => new Promise<string>((resolve) => {
    let got = "";
    const s = net.connect({ host: "127.0.0.1", port }, () => s.write(`${line}\r\nHost: x\r\n\r\n`));
    s.on("data", (d) => { got += d; if (got.includes("\r\n\r\n")) s.destroy(); });
    s.on("error", () => {});
    s.on("close", () => resolve(got));
  });
  check("the proxy tunnels to a public host", (await say("CONNECT a.example:443 HTTP/1.1")).startsWith("HTTP/1.1 200"));
  check("and drops a tunnel to a private one", (await say("CONNECT inside.example:443 HTTP/1.1")) === "");
  check("and a plain request to a private one", (await say("GET http://inside.example/ HTTP/1.1")) === "");
  await proxy.close();
}

const built = (over: Partial<Built>): Built => ({ url: "https://a.example/", title: "A page", html: "<p>hi</p>", text: "hi", frames: [], ...over });
const HCAPTCHA = "https://newassets.hcaptcha.com/captcha/v1/x";
check("an ordinary page is no challenge", challengeIn(built({})) === null);
check("a /sorry/ address is", challengeIn(built({ url: "https://a.example/sorry/index?q=1" })) !== null);
check("a cf-chl marker is", challengeIn(built({ html: `<div class="cf-chl-managed">` })) !== null);
check("cf-chl written about in an article is not", challengeIn(built({ html: "<p>The cf-chl-managed class</p>" })) === null);
check("a captcha that is the page is", challengeIn(built({ frames: [HCAPTCHA] })) !== null);
check("a captcha under a real article is not", challengeIn(built({ frames: [HCAPTCHA], text: "word ".repeat(400) })) === null);
check("an invisible badge is not", challengeIn(built({ frames: ["https://www.google.com/recaptcha/api2/anchor?size=invisible"] })) === null);
{
  const c = cutBytes("aé€", 4);
  check("a cut never splits a character", c.text === "aé" && c.bytes === 6 && c.truncated, JSON.stringify(c));
}

const webBefore = process.env.FLEET_WEB;
delete process.env.FLEET_WEB;
{
  const r = await read("http://a.example/shell");
  check("a host without FLEET_WEB fails and says so", r.closing.status === "failed" && /no browsers/.test(r.closing.reason ?? ""));
}
process.env.FLEET_WEB = "1";
check("a job with no user_agent is refused",
  await read("http://a.example/shell", { user_agent: undefined }).then(() => false, (e) => /user_agent/.test(e.message)));
check("a user_agent with a line break is refused",
  await read("http://a.example/shell", { user_agent: "x\r\nCookie: y" }).then(() => false, (e) => /user_agent/.test(e.message)));
for (const url of ["http://127.0.0.1:8788/", "http://inside.example/", "file:///etc/hosts", "http://me:pw@a.example/"]) {
  const r = await read(url);
  check(`${url} is refused before anything is opened`,
    r.page.outcome === "error" && r.closing.status === "failed" && r.seen.length === 0, JSON.stringify(r.page));
}

// --- with a real browser ----------------------------------------------------

const browser = await browserAvailable();
if (!browser.ok) {
  console.log(`  SKIPPED — the reading itself: ${browser.detail}`);
} else {
  console.log(`  -- in a real browser: ${browser.detail}`);
  {
    const r = await read("http://a.example/shell");
    check("a script-built page is read as built", r.page.outcome === "ok" && r.page.text === "Built by a script" && r.page.title === "Shell", JSON.stringify(r.page));
    check("its HTML is the built one", (r.uploads["t-page.html"] ?? "").includes("<h1>Built by a script</h1>"));
    check("its text is an artifact too", r.uploads["t-page.txt"] === "Built by a script");
    check("the job passes", r.closing.status === "done" && r.page.status === 200 && r.page.final_url === "http://a.example/shell");
    check("every request carries exactly the name given", r.seen.length >= 2 && r.seen.every((s) => s.ua === UA), JSON.stringify(r.seen));
  }
  {
    const r = await read("http://a.example/shell", { max_bytes: 40 });
    check("max_bytes cuts the HTML and says so",
      r.page.truncated === true && r.page.bytes > 40 && Buffer.byteLength(r.uploads["t-page.html"]) === 40, JSON.stringify(r.page));
  }
  {
    const r = await read("http://a.example/hop1");
    check("two redirects are followed, to another host too",
      r.page.outcome === "ok" && r.page.redirects === 2 && r.page.final_url === "http://moved.example/landed" && r.page.text === "Landed", JSON.stringify(r.page));
  }
  {
    const r = await read("http://a.example/five3");
    check("five redirects are followed", r.page.outcome === "ok" && r.page.redirects === 5, JSON.stringify(r.page));
  }
  {
    const r = await read("http://a.example/chain1");
    check("a sixth is never requested",
      r.page.outcome === "error" && /redirects/.test(r.page.reason) && !r.seen.some((s) => s.path === "/chain7"), JSON.stringify([r.page, r.seen.map((s) => s.path)]));
  }
  {
    const r = await read("http://a.example/within");
    check("a script may move the page within its site", r.page.outcome === "ok" && r.page.text === "Landed", JSON.stringify(r.page));
  }
  {
    const r = await read("http://a.example/away");
    check("a script moving to another site ends the job left-site", r.page.outcome === "left-site" && quotesNothing(r), JSON.stringify(r.page));
    check("the other site is never contacted", !r.seen.some((s) => s.host === "other.example"));
    check("left-site closes as skipped, not passed", r.closing.status === "skipped");
  }
  for (const [path, status] of [["/forbidden", 403], ["/busy", 429]] as const) {
    const r = await read(`http://a.example${path}`);
    check(`HTTP ${status} is refused, with no content`, r.page.outcome === "refused" && r.page.status === status && quotesNothing(r), JSON.stringify(r.page));
    check(`and closes as skipped, not passed`, r.closing.status === "skipped");
  }
  {
    const r = await read("http://a.example/challenge", { wait_ms: 1500 });
    check("a challenge page is refused, even one that would solve itself", r.page.outcome === "refused" && quotesNothing(r), JSON.stringify(r.page));
  }
  {
    const r = await read("http://a.example/to-private");
    check("a redirect to a private address is refused", r.page.outcome === "error" && /not a public address/.test(r.page.reason), JSON.stringify(r.page));
    check("and never requested", !r.seen.some((s) => s.host === "inside.example"));
  }
  {
    const r = await read("http://a.example/fetches-private");
    check("a script cannot reach a private address either",
      r.page.text === "blocked" && !r.seen.some((s) => s.host === "inside.example"), JSON.stringify(r.page));
  }
  {
    const first = await read("http://a.example/cookie");
    const second = await read("http://a.example/cookie");
    check("no cookie survives into a second job", 
      second.seen[0]?.path === "/cookie" && second.seen[0].cookie === undefined, JSON.stringify(second.seen));
    check("nor storage", first.page.text === "stored: null" && second.page.text === "stored: null", JSON.stringify(second.page));
  }
  {
    const r = await read("http://a.example/posts");
    check("a form the page submits itself is not sent, and ends the job",
      r.page.outcome === "error" && /submit a form/.test(r.page.reason) && !r.seen.some((s) => s.method === "POST"), JSON.stringify([r.page, r.seen]));
  }
  {
    const r = await read("http://a.example/file");
    check("a download is an error, not a page", r.page.outcome === "error" && r.closing.status === "failed", JSON.stringify(r.page));
  }
  {
    const r = await read("http://a.example/missing");
    check("a 404 page is read, and its status says so", r.page.outcome === "ok" && r.page.status === 404, JSON.stringify(r.page));
  }
}

if (webBefore === undefined) delete process.env.FLEET_WEB;
else process.env.FLEET_WEB = webBefore;
site.closeAllConnections();
site.close();
console.log(failed ? `\nweb-read: ${failed} FAILED` : `\nweb-read: ALL PASS (${passed}${browser.ok ? "" : ", without a browser"})`);
process.exit(failed ? 1 : 0);
