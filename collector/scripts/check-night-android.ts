// The nightly Android builds are explored by a model that taps anything, so
// they must not be able to reach a real backend. The addresses are Gradle -P
// properties, and Gradle ignores a -P that no script reads: an app that renames
// one would build against its default, which for Aliquant is production.
// nightly-builds.sh therefore reads BuildConfig back and refuses such a build.
// This runs the real script with a fake app repo, a fake gradlew and a fake
// collector, and checks that what is refused is never uploaded.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform === "win32") {
  console.log("  skipped — nightly-builds.sh is a bash script for a Mac");
  process.exit(0);
}

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../deploy/explore/nightly-builds.sh");
const dir = mkdtempSync(path.join(os.tmpdir(), "fleet-night-android-"));
const builds = path.join(dir, "builds");
const origin = path.join(dir, "origin");
const git = (...args: string[]) =>
  execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" });

let failed = 0;
let passed = 0;
const check = (name: string, cond: boolean, detail = "") => {
  if (cond) { passed++; return; }
  failed++;
  console.error(`  FAIL ${name}${detail ? `\n       ${detail.slice(0, 600)}` : ""}`);
};

// The fake gradlew honors `aliquant.backend` only while the build script "reads" it.
const gradlew = `#!/bin/bash
echo "$*" > args
backend="" id="com.taylab.aliquant"
if grep -q aliquant.backend app/build.gradle.kts; then
  for a in "$@"; do case "$a" in -Paliquant.backend=*) backend="\${a#*=}" ;; -Paliquant.labId=on) id="$id.lab" ;; esac; done
fi
out=app/build/generated/source/buildConfig/debug/com/example
mkdir -p "$out" app/build/outputs/apk/debug
cat > "$out/BuildConfig.java" <<J
  public static final String APPLICATION_ID = "$id";
  public static final String BACKEND = "$backend";
  public static final String COLLECTOR_KEY = "";
  public static final Boolean COMMUNITY = false;
  public static final Boolean IDENTITY_SPINE = false;
J
echo "apk:$backend" > app/build/outputs/apk/debug/app-debug.apk
`;
mkdirSync(path.join(origin, "android", "app"), { recursive: true });
mkdirSync(path.join(origin, "backend", "Fixtures", "money-date"), { recursive: true });
mkdirSync(builds);
writeFileSync(path.join(origin, "android", "gradlew"), gradlew);
chmodSync(path.join(origin, "android", "gradlew"), 0o755);
writeFileSync(path.join(origin, "android", "app", "build.gradle.kts"), "reads aliquant.backend\n");
writeFileSync(path.join(origin, "backend", "Fixtures", "money-date", "one.json"), "1\n");
execFileSync("git", ["init", "-q", "-b", "develop", origin], { stdio: "pipe" });
git("add", ".");
git("commit", "-q", "-m", "one");
execFileSync("git", ["clone", "-q", origin, path.join(builds, "aliquant")], { stdio: "pipe" });

const uploads: string[] = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.method === "POST" && req.url === "/artifacts") uploads.push(`${req.headers["x-artifact-app"]} ${req.headers["x-artifact-platform"]} ${body.trim()}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as { port: number }).port;
const build = () => new Promise<{ code: number; out: string }>((resolve) => {
  const p = spawn("bash", [script, "aliquant-android"], { env: { ...process.env, EXPLORE_BUILDS: builds, FLEET_URL: `http://127.0.0.1:${port}` } });
  let out = "";
  p.stdout.on("data", (c) => (out += c));
  p.stderr.on("data", (c) => (out += c));
  const kill = setTimeout(() => p.kill("SIGKILL"), 60_000);
  p.on("exit", (code) => { clearTimeout(kill); resolve({ code: code ?? -1, out }); });
});
const commit = (file: string, text: string) => { writeFileSync(path.join(origin, file), text); git("commit", "-q", "-am", "next"); };

try {
  const app = path.join(builds, "aliquant", "android");
  const first = await build();
  check("a build that took the lab backend is uploaded", first.code === 0 && uploads.join() === "aliquant-android android apk:lab", first.out + uploads.join());
  check("it was asked for the lab's own package name", readFileSync(path.join(app, "args"), "utf8").includes("-Paliquant.labId=on"));
  check("its build folder is removed", !existsSync(path.join(app, "app", "build")));

  const again = await build();
  check("an unchanged app is uploaded again without a build", again.code === 0 && uploads.length === 2 && /unchanged/.test(again.out), again.out);

  commit("backend/Fixtures/money-date/one.json", "2\n");
  const fixtures = await build();
  check("a change to the fixtures the debug build carries is a new build", fixtures.code === 0 && / built in /.test(fixtures.out), fixtures.out);

  // The app renames its property: Gradle says nothing, the guard does.
  commit("android/app/build.gradle.kts", "reads aliquant.server\n");
  const before = uploads.length;
  const renamed = await build();
  check("a build that ignored the property is refused", renamed.code !== 0 && /refused: .*BACKEND = "lab"/.test(renamed.out), renamed.out);
  check("and is never uploaded", uploads.length === before, uploads.join());
  check("though gradle was handed the property", readFileSync(path.join(app, "args"), "utf8").includes("-Paliquant.backend=lab"));
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `  ${failed} of ${passed + failed} nightly Android build checks failed` : `  ok — ${passed} nightly Android build checks`);
process.exit(failed ? 1 : 0);
