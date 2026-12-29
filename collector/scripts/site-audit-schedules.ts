// The weekly crawl of every public site: one schedule per web-specs/sites/
// directory, so a new site joins by adding its audit.json.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SITES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../examples/web-specs/sites");

export function siteAuditSchedules(): Record<string, { cron: string; template: Record<string, unknown> }> {
  const out: Record<string, { cron: string; template: Record<string, unknown> }> = {};
  for (const [i, site] of readdirSync(SITES).sort().entries()) {
    const { url } = JSON.parse(readFileSync(path.join(SITES, site, "audit.json"), "utf8")) as { url: string };
    out[`weekly-site-audit-${site}`] = {
      // One site a night from 03:00, and a second at 04:00 once there are more
      // sites than nights. The executor runs one job at a time, so a slow crawl
      // delays the next one and never runs beside it.
      cron: `0 ${3 + Math.floor(i / 7)} * * ${i % 7}`,
      template: {
        schema: 1,
        workload: "web-audit",
        executor: "host",
        suite: { kind: "playwright", flows: `sites/${site}` },
        targets: { executor: "ultra-phone", url },
        // A crawl nobody claimed by morning waits for the next night.
        constraints: { window: { from: 3, to: 7 } },
        // Renewed by a beacon every minute: this is not the length of a crawl.
        lease: { ttl_s: 900, max_attempts: 1 },
      },
    };
  }
  return out;
}
