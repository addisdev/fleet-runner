# fleet-runner (taylab-studio/fleet-runner)

A shelf of old phones, tablets, TVs, watches and Macs turned into a device lab: a collector (the queue and dashboard), the `fleet` command and MCP server, and runners for each platform. Read `AGENTS.md` for the layout and rules; `CONTRIBUTING.md` for the suites.

## Build and test
- `cd collector && npm test` (about five minutes, on its own temporary database)
- `cd fleet && npm test`; `cd runner-machine && npm test`
- Android: `cd runner-android && ./gradlew :app:testDebugUnitTest -Pfleet.skipNative`. Run the suite you touched.

## PR rules
- Branch from `develop`; `main` is the released trunk.
- Add a `CHANGELOG.md` entry under `## [Unreleased]` for anything user-visible, or label the PR `no-changelog`.
- Edit the API only in `collector/src/api/v1/routes.ts`, then `npm run gen:api`.

## Never
- Hand-edit `openapi.json` or `api.gen.ts`.
- Use a self-hosted runner: this repo is public, and CI stays on GitHub's machines.
- Report a skipped job as a pass.
- Commit a token, a device id or anything about a private host.
