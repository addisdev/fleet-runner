#!/usr/bin/env node
/**
 * Nothing in this public repository names a person, or a device somebody owns.
 *
 *   node scripts/check-private.mjs      # exit 1 on anything it finds
 *
 * Fixtures and docs get written by pasting what a real machine printed, and
 * that is how a first name, a sign-in address and the serial numbers of real
 * phones ended up here. So this looks for the SHAPES such text has, not for a
 * list of words: a list would publish exactly what it is meant to keep out.
 *
 * It cannot see a bare name in a sentence, or text inside a picture. Look at a
 * screenshot before adding it.
 *
 * Plain Node, no dependencies, like scripts/check-counts.mjs.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const RULES = [
  {
    what: "an email address",
    use: "one at example.com",
    find: /(?<![\w.+-])[\w.+-]+@(?:[A-Za-z][\w-]*\.)+[A-Za-z]{2,}\b/g,
    ok: (s) => /@(?:[\w-]+\.)*(?:example(?:\.\w+)?|test|invalid|local)$/i.test(s) || s === "git@github.com",
  },
  {
    what: "a phone's serial number",
    use: "0123456789abcdef01",
    find: /(?<![\w-])(?=[0-9]*[a-f])(?=[a-f]*[0-9])[0-9a-f]{16}(?:[0-9a-f]{2})?(?![\w-])/g,
    // The PNG header, and the collector id the docs show (random, not hardware).
    ok: (s) => s.startsWith("0123456789abcdef") || s === "89504e470d0a1a0a" || s === "81fcc8c99b4559f4",
  },
  {
    what: "a Roku's serial number",
    use: "X00000000001",
    find: /\bX0[0-9A-Z]{10}\b/g,
    ok: (s) => s.startsWith("X0000"),
  },
  {
    what: "a machine named after a person",
    use: "spare-macbook",
    find: /\b[a-z]+(?:s-|['\u2019]s )(?:macbook|imac|iphone|ipad|mac-(?:mini|studio|pro))\b/gi,
    ok: () => false,
  },
];

/** Problems, as strings. `files` is `[{ path, text }]`. The match itself is not printed: CI logs are public too. */
export function check(files) {
  const problems = [];
  for (const f of files) {
    f.text.split("\n").forEach((line, i) => {
      for (const r of RULES) {
        for (const m of line.matchAll(r.find)) {
          if (!r.ok(m[0])) problems.push(`${f.path}:${i + 1}: ${r.what} (use ${r.use})`);
        }
      }
    });
  }
  return problems;
}

// CHANGELOG.md is not checked yet: other open pull requests have it.
const SKIP = /(?:^|\/)(?:CHANGELOG\.md|package-lock\.json|Cargo\.lock|project\.pbxproj)$|\.(?:png|jpe?g|gif|webp|ico|icns|jar|ttf|woff2?|zip)$/;

function main() {
  const names = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 }).split("\0");
  const files = [];
  for (const p of names) {
    if (!p || SKIP.test(p)) continue;
    let text;
    try {
      text = readFileSync(path.join(ROOT, p), "utf8");
    } catch {
      continue; // a submodule
    }
    files.push({ path: p, text });
  }
  const problems = check(files);
  if (problems.length) {
    for (const p of problems) console.error(`  ${p}`);
    console.error(`\n${problems.length} place(s) name a person or a real device. This repository is public: use a made-up value.`);
    return 1;
  }
  console.log(`ok -- ${files.length} files name nobody and no real device`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
