// The three files a site keeps for machines: robots.txt, its sitemaps, llms.txt.
// Parsing only; web-audit does the fetching.

export type Robots = {
  groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[];
  sitemaps: string[];
};

/** RFC 9309: consecutive user-agent lines share a group, and unknown lines are ignored. */
export function parseRobots(text: string): Robots {
  const out: Robots = { groups: [], sitemaps: [] };
  let group: Robots["groups"][number] | null = null;
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)) {
    const line = raw.replace(/#.*$/, "");
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "sitemap") {
      if (value) out.sitemaps.push(value);
    } else if (key === "user-agent") {
      if (!group || group.rules.length > 0) out.groups.push((group = { agents: [], rules: [] }));
      group.agents.push(value.toLowerCase());
    } else if ((key === "allow" || key === "disallow") && group) {
      // An empty Disallow means "nothing is disallowed". It still ends the
      // group's list of agents, so it is kept, as a rule that allows.
      group.rules.push({ allow: key === "allow" || value === "", path: value });
    }
  }
  return out;
}

function pathMatches(pattern: string, path: string): boolean {
  const end = pattern.endsWith("$");
  const body = (end ? pattern.slice(0, -1) : pattern)
    .split(/\*+/).map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${body}${end ? "$" : ""}`).test(path);
}

/** Whether robots.txt lets this crawler read this path: longest rule wins, a tie allows. */
export function robotsAllows(robots: Robots, agent: string, path = "/"): boolean {
  const named = robots.groups.filter((g) => g.agents.includes(agent.toLowerCase()));
  const groups = named.length > 0 ? named : robots.groups.filter((g) => g.agents.includes("*"));
  let best = { length: -1, allow: true };
  for (const r of groups.flatMap((g) => g.rules)) {
    if (!pathMatches(r.path, path)) continue;
    if (r.path.length > best.length || (r.path.length === best.length && r.allow)) {
      best = { length: r.path.length, allow: r.allow };
    }
  }
  return best.allow;
}

export type Sitemap = {
  /** Other sitemaps, when this file is an index. */
  children: string[];
  entries: { loc: string; lastmod: string | null }[];
};

const unescapeXml = (s: string) => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&amp;/g, "&").trim();

/** The text without its `<!-- -->` comments. One that is never closed hides the rest, as it does in a browser. */
function withoutComments(text: string): string {
  let kept = "";
  let at = 0;
  for (;;) {
    const open = text.indexOf("<!--", at);
    if (open < 0) return kept + text.slice(at);
    kept += text.slice(at, open);
    const close = text.indexOf("-->", open + 4);
    if (close < 0) return kept;
    at = close + 3;
  }
}

export function parseSitemap(xml: string): Sitemap {
  const body = withoutComments(xml);
  const tag = (block: string, name: string) => {
    const m = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`).exec(block);
    return m ? unescapeXml(m[1]) : null;
  };
  const blocks = (name: string) =>
    [...body.matchAll(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "g"))].map((m) => m[1]);
  return {
    children: blocks("sitemap").map((b) => tag(b, "loc") ?? "").filter(Boolean),
    entries: blocks("url").map((b) => ({ loc: tag(b, "loc") ?? "", lastmod: tag(b, "lastmod") })),
  };
}

/** Every address in an llms.txt: Markdown links, relative ones too, and bare addresses. */
export function llmsAddresses(text: string, base: string): string[] {
  const visible = withoutComments(text);
  const linked = [...visible.matchAll(/\]\(\s*<?([^)\s>]+)>?[^)]*\)/g)].map((m) => m[1]);
  const bare = [...visible.replace(/\]\([^)]*\)/g, "]").matchAll(/https?:\/\/[^\s<>()[\]"'`]+/g)]
    .map((m) => m[0].replace(/[.,;:!?]+$/, ""));
  const out = new Set<string>();
  for (const a of [...linked, ...bare]) {
    try {
      const u = new URL(a, base);
      u.hash = "";
      if (/^https?:$/.test(u.protocol)) out.add(u.toString());
    } catch { /* not an address */ }
  }
  return [...out];
}

/** Whether a robots directive (a meta tag or an X-Robots-Tag header) keeps a page out of search. */
export function saysNoindex(value: string | null | undefined): boolean {
  // The header may be aimed at one crawler ("otherbot: noindex, nofollow").
  // The name holds until the next name; only the search engines' count here.
  let agent = "";
  for (const part of (value ?? "").split(/[,\n]/)) {
    const m = /^\s*([\w-]+)\s*:\s*(.*)$/.exec(part);
    const named = m && !/^(unavailable_after|max-(snippet|image-preview|video-preview))$/i.test(m[1]);
    if (named) agent = m[1].toLowerCase();
    const directive = (named ? m[2] : part).trim().toLowerCase();
    if ((directive === "noindex" || directive === "none") && ["", "googlebot", "bingbot"].includes(agent)) return true;
  }
  return false;
}
