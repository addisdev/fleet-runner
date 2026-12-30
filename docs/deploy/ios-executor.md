# Standing up the iOS executor on a new Mac

The iOS executor must run on a Mac with **full Xcode** — `simctl` and
`devicectl` ship with it, and Command Line Tools alone are not enough. That is
why fleet-host cannot do this job and why iOS work is pinned with
`targets.executor` rather than left to whichever executor is free.

It also has to be the Mac the iPhone is **physically cabled to**. Presence,
installs and XCUITest all go over that cable.

## 1. The executor

Copy `deploy/com.addisdev.fleet-executor-ios.plist` to
`~/Library/LaunchAgents/` on the new host and adjust:

| Key | What it must be on the new host |
|---|---|
| `ProgramArguments[0]` | that host's `node` |
| `ProgramArguments[1]`, `WorkingDirectory` | where `fleet-collector` is checked out there |
| `FLEET_EXECUTOR_NAME` | keep `mac-xcode` to inherit existing job routing, or pick a new name and update the schedules that pin it |
| `FLEET_URL` | the collector. Loopback via the SSH tunnel if this host also hits the macOS local-network gate; the LAN address otherwise |
| `FLEET_IOS_PROJECT` | only needed for the generic FleetRunner bundle |
| `FLEET_DRIVER_PREBUILT` | only on a Mac with no signing identity: [a driver built elsewhere](#a-driver-for-a-real-iphone) |

Then:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.addisdev.fleet-executor-ios.plist
```

**Run one iOS executor at a time.** Two hosts sharing `FLEET_EXECUTOR_NAME`
both claim jobs pinned to that name, and each will run them on whatever it can
see. Bootout the old one before bootstrapping the new.

## 2. The phone

1. Cable it to the new host, unlock, tap **Trust**.
2. Settings → Privacy & Security → **Developer Mode** → on, restart, confirm.
3. Settings → Display & Brightness → Auto-Lock → **Never**. A locked phone
   stops xcodebuild dead with "Unlock to Continue", and a nightly at 02:30 has
   nobody to unlock it.
4. Register its UDID at developer.apple.com → Devices, or the build fails with
   "isn't registered in your developer account".

The executor reports what it can see every 60s, so the phone appears in the
fleet by itself. If it does not, the log says why:

```
iPhone 12 Pro is paired but not reachable (transport=wired, tunnel=disconnected)
  -- unlock it, trust this Mac, and check Developer Mode is on
```

Note that `tunnelState: disconnected` is normal for a wired phone that works
fine — devicectl opens the tunnel on demand. Membership is decided by
`transport`, not by that field.

## 3. Sign-in credentials

Suites that need an account skip every test that touches one — greenfolio's
skips 8 of 12 — so this is the difference between testing the app and testing
that the app launches.

The password lives in that host's login Keychain and nowhere else:

```bash
security add-generic-password -s fleet-ui-test -a showcase@example.com -w
```

`-w` prompts rather than taking the password as an argument, because argv is
world-readable via `ps`. The same reasoning as greenfolio's own
`ci/set-test-credentials.sh`.

Reading it from the executor works because a LaunchAgent runs inside your GUI
session, where the login keychain is already unlocked -- verified with a probe
agent, not assumed. It does **not** work if nobody has logged in since boot:
the login keychain stays locked and every lookup fails. The executor says which
of the two it hit, because the remedies are opposite:

```
no Keychain item for X ... add one with: security add-generic-password ...
the Keychain item for X exists but could not be read ... locked, or not allowed
```

The job then names only the account:

```json
"suite": {
  "kind": "xcuitest",
  "credentials": { "account": "showcase@example.com",
                   "email_var": "GREENFOLIO_TEST_EMAIL",
                   "password_var": "GREENFOLIO_TEST_PASSWORD" }
}
```

The executor resolves the password locally, passes it to xcodebuild as
`TEST_RUNNER_*`, and scrubs it from the log before that log becomes a
downloadable artifact. **A password must never appear in a job spec** — specs
are stored in SQLite, served by the API and rendered on the dashboard, so one
that lands there is published to everyone on the LAN. The collector refuses
such specs with a 400.

Writes stay off. `GREENFOLIO_UI_TEST_ALLOW_WRITES=1` un-skips a test that
creates data, and greenfolio's own script guards it for disposable accounts
only. Turn it on deliberately or not at all.

## 4. Targeting the phone rather than a simulator

Once a host has both, say which you mean:

```json
"targets": { "executor": "mac-xcode", "device_kind": "device", "match": "os ~ 'ios-18'" }
```

`match` is evaluated by the executor as well as at claim time, so it means the
same thing in both places. Without `device_kind` a job runs on every iOS target
attached — simulators included.

## A driver for a real iPhone

`explore` and `build-check` drive the screen through FleetDriver, a UI test, and a real
iPhone runs it only when it is signed for that phone. There are two ways to have one.

**Sign it here.** On a Mac with an Apple Development identity, set `FLEET_APPLE_TEAM_ID`
to the team id. The driver is built and signed the first time it is needed.

**Bring one from another Mac**, so that this one never holds a certificate. On a Mac that
can sign:

```bash
cd runner-ios
xcodebuild build-for-testing -project FleetRunner.xcodeproj -scheme FleetDriver \
  -destination 'generic/platform=iOS' -derivedDataPath ~/fleetdriver \
  -allowProvisioningUpdates CODE_SIGN_STYLE=Automatic DEVELOPMENT_TEAM=<team id> \
  CODE_SIGNING_REQUIRED=YES "CODE_SIGN_IDENTITY=Apple Development"
```

Copy `~/fleetdriver/Build/Products` to the same place under a folder on the executor, and
set `FLEET_DRIVER_PREBUILT` to that folder (the one that holds `Build`). It is used for real
iPhones only; a simulator's driver needs no signing and is still built on the spot, unless
the folder holds one of those too.

A signed driver stops working on the day its certificate or its profile runs out, whichever
is first. That day is in the executor's log each time the driver starts, and after it every
job says `skipped: the phone's driver was signed until ...`. To read it by hand:

```bash
R=<folder>/Build/Products/Debug-iphoneos/FleetDriverUITests-Runner.app
security cms -D -i "$R/embedded.mobileprovision" | plutil -extract ExpirationDate raw -
(cd "$(mktemp -d)" && codesign -d --extract-certificates=c "$R" && openssl x509 -inform der -in c0 -noout -enddate)
```

Build it again as well when anything in `runner-ios/FleetDriver/` changes: nothing here can
tell that a driver from another Mac is an old one.
