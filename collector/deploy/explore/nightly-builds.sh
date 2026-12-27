#!/bin/bash
# Build tonight's apps from develop on ultra and hand them to the brain.
#
# The explore nights ask for `"sha256": "latest"`, which the brain resolves to
# the newest artifact uploaded under an app name. CI on ultra keeps reports,
# not installable builds, so this builds them here: one checkout per repo under
# ~/explore/builds, reset to origin/develop, the app's folder built for the
# emulator or the simulator, uploaded with the app name and `develop-<short sha>`
# as the build.
#
# Dozehound is one repo (addisdev/dozehound) since 2026-10-24: its tvOS and
# Fire TV apps build from tvos/ and firetv/ of one checkout,
# ~/explore/builds/dozehound, and the sha is the last commit that touched that
# folder or, for tvOS, anything outside it that its project.yml names (the shared
# code in apple/, the sounds, the demo seed), so a backend-only commit does not
# rebuild tvOS and a shared-code one does. The app names, which
# the brain keys builds by, stay dozehound-tvos and dozehound-firetv; the Xcode
# project, scheme and app inside have been SleepyMeadow since 2026-12-23. The old
# per-app clones of the archived repos are no longer read. First time:
#
#   git clone https://github.com/addisdev/dozehound.git ~/explore/builds/dozehound
#
# The two Android phone apps (2026-12-25) build from android/ of their one repo,
# from a sparse checkout: a full clone is 0.8 GB (Jerv) and 1.5 GB (Aliquant),
# this is 0.1 and 0.3. First time:
#
#   cd ~/explore/builds
#   git clone --filter=blob:none --no-checkout --single-branch -b develop https://github.com/addisdev/jerv.git
#   git -C jerv sparse-checkout set android contracts && git -C jerv checkout develop
#   git clone --filter=blob:none --no-checkout --single-branch -b develop https://github.com/addisdev/aliquant.git
#   git -C aliquant sparse-checkout set android contracts backend/Fixtures/money-date && git -C aliquant checkout develop
#
# A build that fails is reported and skipped, and the night that needs it
# skips too (explore-night.ts --fresh-build) rather than testing an old build
# again. An unchanged sha is not rebuilt; its last build is uploaded again so
# the brain shows it as tonight's.
#
#   nightly-builds.sh [--tunnel jump:host:port] [app ...]
#
# Apps: greenfolio-ios, dozehound-tvos, jerv-android and aliquant-android by
# default; dozehound-firetv when named. The Fire TV app has no offline mode and
# refuses to start without a real https backend, so it is not built nightly until
# explore may read the production catalog (WB-297).
set -uo pipefail

BRAIN="${FLEET_URL:-http://127.0.0.1:18788}"
BUILDS="${EXPLORE_BUILDS:-$HOME/explore/builds}"
STATE="$BUILDS/.uploaded"
export PATH="/opt/homebrew/bin:$PATH"
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
XCODEGEN="${XCODEGEN:-xcodegen}"   # the tests put a fake one here

tunnel=""
apps=()
while [ $# -gt 0 ]; do
  case "$1" in
    --tunnel) tunnel="$2"; shift 2 ;;
    *) apps+=("$1"); shift ;;
  esac
done
[ ${#apps[@]} -eq 0 ] && apps=(greenfolio-ios dozehound-tvos jerv-android aliquant-android)

log() { echo "[$(date +%H:%M:%S)] $*"; }

ssh_pid=""
cleanup() { [ -n "$ssh_pid" ] && kill "$ssh_pid" 2>/dev/null; }
trap cleanup EXIT
if ! curl -sf -m 3 "$BRAIN/api/health" >/dev/null; then
  [ -z "$tunnel" ] && { log "the brain does not answer at $BRAIN and no --tunnel was given"; exit 2; }
  IFS=: read -r jump host port <<<"$tunnel"
  local_port="${BRAIN##*:}"
  /usr/bin/ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
    -L "$local_port:$host:$port" "$jump" &
  ssh_pid=$!
  for _ in $(seq 30); do sleep 1; curl -sf -m 3 "$BRAIN/api/health" >/dev/null && break; done
  curl -sf -m 3 "$BRAIN/api/health" >/dev/null || { log "no route to the brain through $jump"; exit 2; }
  log "tunnel to $host:$port through $jump is up"
fi

mkdir -p "$STATE"

# upload <app> <platform> <file> <build>
upload() {
  local out
  out=$(curl -sf -X POST "$BRAIN/artifacts" \
    -H "content-type: application/octet-stream" \
    -H "x-artifact-name: $(basename "$3")" \
    -H "x-artifact-app: $1" -H "x-artifact-platform: $2" -H "x-artifact-build: $4" \
    --data-binary "@$3") || { log "$1: upload failed"; return 1; }
  log "$1: uploaded $4 ($out)"
}

# The .app from a simulator build, zipped with its folder: simctl installs a
# folder, and the explore workload unpacks the zip before installing.
# Secrets.xcconfig is gitignored and has to exist before xcodegen. Explore
# writes its own from the template, with the backend at a loopback port where
# nothing listens and a dummy key: the app counts as configured (Dozehound
# refuses to start otherwise; plain http is allowed to loopback), and no
# request from an explored build can reach a production backend. Collector
# keys stay empty, so no telemetry leaves either.
#
# <name> is the project, the scheme and the app: <name>.xcodeproj, <name>.app.
# This checkout outlives a rename, so what an earlier night generated is still
# in it: on 2026-12-23 Dozehound.xcodeproj sorted before SleepyMeadow.xcodeproj
# and failed the build, and the old Dozehound.app would have gone up as
# tonight's. So both are asked for by name, and generated projects and the last
# <name>.app are removed first. Only a project git ignores is removed; a
# committed one is source.
# xcode_build <dir> <name> <sdk> <destination> <out zip> <build log>
xcode_build() {
  local dir="$1" name="$2" sdk="$3" dest="$4" zip="$5" blog="$6" derived="$1/.derived" t
  local products="$derived/Build/Products/Debug-$sdk" app
  for t in "$dir"/*/Config/Secrets.xcconfig.template; do
    [ -f "$t" ] || continue
    sed -E -e 's#^(SUPABASE_URL *=).*#\1 http:/$()/127.0.0.1:9#' \
      -e 's#^(SUPABASE_ANON_KEY *=).*#\1 explore-offline#' \
      -e 's#^(COLLECTOR_KEY[A-Z_]* *=).*#\1#' "$t" >"${t%.template}"
  done
  for t in "$dir"/*.xcodeproj; do
    [ -d "$t" ] && git -C "$dir" check-ignore -q "$t" && rm -rf "$t"
  done
  rm -rf "$products/$name.app"
  ( cd "$dir" && "$XCODEGEN" generate --quiet ) || return 1
  [ -d "$dir/$name.xcodeproj" ] || { log "no $name.xcodeproj in $dir after xcodegen; was the project renamed?"; return 1; }
  # A destination, not -sdk: -sdk would build an embedded watch app against
  # the phone's SDK too, and it fails on WatchKit.
  xcodebuild -project "$dir/$name.xcodeproj" -scheme "$name" \
    -destination "$dest" -configuration Debug -derivedDataPath "$derived" \
    CODE_SIGNING_ALLOWED=NO build >"$blog" 2>&1 || { tail -30 "$blog"; return 1; }
  app="$products/$name.app"
  [ -d "$app" ] || { log "the build made no $name.app in $products"; return 1; }
  rm -f "$zip" && ditto -c -k --keepParent "$app" "$zip"
}

# A debug APK that can reach no backend, copied to <out>.
#
# An address is a -P property, and Gradle says nothing about a -P that no
# script reads. So a property the app renames would build quietly against its
# default, and Aliquant's default for a debug build is production. Each recipe
# therefore names the fields the app must have been compiled with
# (`BACKEND = "lab"`), they are read back from the BuildConfig Gradle generated,
# and a build that differs is refused before it is uploaded.
#
# The build folders are removed afterwards: ultra is short on disk, and Gradle's
# own cache keeps the next build quick.
# gradle_build <dir> <out apk> <build log> <gradle args> <BuildConfig field>...
gradle_build() {
  local dir="$1" out="$2" blog="$3" args="$4" apk="$1/app/build/outputs/apk/debug/app-debug.apk" want config rc=0
  shift 4
  rm -rf "$dir"/build "$dir"/*/build
  # shellcheck disable=SC2086  # the arguments are words, by design
  if ! ( cd "$dir" && ./gradlew -q --no-daemon :app:assembleDebug $args >"$blog" 2>&1 ); then
    tail -30 "$blog"; rc=1
  fi
  config=$(find "$dir/app/build/generated/source/buildConfig/debug" -name BuildConfig.java 2>/dev/null | head -1)
  for want in "$@"; do
    [ $rc = 0 ] || break
    grep -qF " $want;" "${config:-/dev/null}" || { log "refused: the build was not compiled with $want, so it may reach a real backend"; rc=1; }
  done
  [ $rc = 0 ] && { rm -f "$out"; cp "$apk" "$out" || rc=1; }
  rm -rf "$dir"/build "$dir"/*/build
  return $rc
}

# What an app in <folder> of <repo> is built from: the folder, and every ../path
# its project.yml names. Read from there rather than listed here, so a renamed or
# added path is followed. Until 2026-12-24 only the folder counted, and a commit
# to the shared Apple code alone had the last build published again as tonight's.
# A path named only for the tests or in a comment costs a rebuild, nothing more.
sources() {
  echo "$2"
  [ -f "$1/$2/project.yml" ] || return 0
  grep -oE '\.\./[A-Za-z0-9_./-]+' "$1/$2/project.yml" | sed -E -e 's#^\.\./##' -e 's#[./]+$##' | grep -vE '^(\.\.|$)' | sort -u
}

failed=0
synced=" "   # checkouts already reset to origin/develop in this run
for name in "${apps[@]}"; do
  # <checkout> <folder>: the app's repo under $BUILDS and where in it the app lives.
  case "$name" in
    dozehound-tvos) repo="$BUILDS/dozehound" folder=tvos ;;
    dozehound-firetv) repo="$BUILDS/dozehound" folder=firetv ;;
    jerv-android) repo="$BUILDS/jerv" folder=android ;;
    aliquant-android) repo="$BUILDS/aliquant" folder=android ;;
    *) repo="$BUILDS/$name" folder=. ;;
  esac
  dir="$repo/$folder"
  [ -d "$repo/.git" ] || { log "$name: no checkout at $repo"; failed=1; continue; }
  case "$synced" in
    *" $repo "*) ;;
    *)
      # Three tries: the home gateway sometimes refuses new connections for a
      # few minutes at a time.
      fetched=0
      for try in 1 2 3; do
        git -C "$repo" fetch -q origin develop 2>"$BUILDS/$name.fetch.log" && { fetched=1; break; }
        sleep $(( try * 20 ))
      done
      [ $fetched = 1 ] && git -C "$repo" reset -q --hard origin/develop || { log "$name: fetch failed: $(tail -1 "$BUILDS/$name.fetch.log")"; failed=1; continue; }
      synced="$synced$repo "
      ;;
  esac
  [ -d "$dir" ] || { log "$name: no $folder/ in $repo"; failed=1; continue; }
  if [ "$folder" = . ]; then
    sha=$(git -C "$repo" rev-parse --short=10 HEAD)
  else
    paths=()
    # Debug builds carry the money-date fixtures (app/build.gradle.kts, MoneyDateFixtures).
    [ "$name" = aliquant-android ] && paths+=(backend/Fixtures/money-date)
    while IFS= read -r p; do paths+=("$p"); done < <(sources "$repo" "$folder")
    sha=$(git -C "$repo" rev-list -1 --abbrev-commit --abbrev=10 HEAD -- "${paths[@]}")
  fi
  [ -n "$sha" ] || { log "$name: git named no commit to build"; failed=1; continue; }
  build="develop-$sha"
  blog="$BUILDS/$name.build.log"
  case "$name" in
    dozehound-firetv) file="$dir/app/build/outputs/apk/debug/app-debug.apk"; platform=android ;;
    greenfolio-ios) file="$BUILDS/$name-$sha.zip"; platform=ios ;;
    dozehound-tvos) file="$BUILDS/$name-$sha.zip"; platform=tvos ;;
    jerv-android | aliquant-android) file="$BUILDS/$name-$sha.apk"; platform=android ;;
    *) log "$name: no recipe"; failed=1; continue ;;
  esac
  # Unchanged: upload the same bytes again rather than nothing. The brain
  # ignores the duplicate but stamps it as published now, and that stamp is
  # how the explore nights (`explore-night.ts --fresh-build`) tell "develop did
  # not move" from "this job did not run tonight".
  if [ "$(cat "$STATE/$name" 2>/dev/null)" = "$build" ] && [ -f "$file" ]; then
    upload "$name" "$platform" "$file" "$build" && log "$name: $build unchanged; republished for tonight" || failed=1
    continue
  fi
  log "$name: building $build"
  started=$(date +%s)
  case "$name" in
    dozehound-firetv)
      ( cd "$dir" && ./gradlew -q --no-daemon :app:assembleDebug >"$blog" 2>&1 ) || { tail -30 "$blog"; log "$name: build failed"; failed=1; continue; } ;;
    # Every Jerv debug build is a sandbox build: it refuses any server that is not
    # loopback or a private address, so production is out of reach whatever is set
    # here. The sandbox is then pointed at a port on the phone itself where nothing
    # listens, and so is the flags document, which is production's by default.
    jerv-android)
      gradle_build "$dir" "$file" "$blog" \
        "-PJERV_SANDBOX_URL=http://127.0.0.1:9 -PJERV_CONFIG_URL=http://127.0.0.1:9/flags.json -PCOLLECTOR_KEY=" \
        'JERV_SANDBOX_URL = "http://127.0.0.1:9"' 'JERV_CONFIG_URL = "http://127.0.0.1:9/flags.json"' \
        'JERV_SUPABASE_URL = ""' 'COLLECTOR_KEY = ""' || { log "$name: build failed"; failed=1; continue; } ;;
    # Aliquant's debug build talks to production unless told otherwise. `lab` is the
    # device lab's throwaway stack on the phone's own loopback (127.0.0.1:54421),
    # which only its stranger runs forward with adb reverse: here nothing answers.
    # A lab build also never opens Play's purchase sheet. `labId` names the package
    # com.taylab.aliquant.lab: a phone that has the store's copy refuses a debug
    # build of the same package, whatever its version (2026-12-27).
    aliquant-android)
      gradle_build "$dir" "$file" "$blog" \
        "-Paliquant.backend=lab -Paliquant.labId=on -Paliquant.community=off -Paliquant.spine=off" \
        'BACKEND = "lab"' 'APPLICATION_ID = "com.taylab.aliquant.lab"' 'COLLECTOR_KEY = ""' 'COMMUNITY = false' 'IDENTITY_SPINE = false' || { log "$name: build failed"; failed=1; continue; } ;;
    greenfolio-ios)
      xcode_build "$dir" GreenFolio iphonesimulator "generic/platform=iOS Simulator" "$file" "$blog" || { log "$name: build failed"; failed=1; continue; } ;;
    dozehound-tvos)
      xcode_build "$dir" SleepyMeadow appletvsimulator "generic/platform=tvOS Simulator" "$file" "$blog" || { log "$name: build failed"; failed=1; continue; } ;;
  esac
  log "$name: built in $(( $(date +%s) - started )) s"
  upload "$name" "$platform" "$file" "$build" && echo "$build" >"$STATE/$name" || failed=1
  # Keep the newest build only.
  ls -t "$BUILDS/$name"-*.zip "$BUILDS/$name"-*.apk 2>/dev/null | tail -n +2 | xargs rm -f
done
exit $failed
