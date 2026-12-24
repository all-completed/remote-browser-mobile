#!/usr/bin/env bash
# Boot a headless, rootable Android emulator on a CI runner and wait for it.
#   scripts/tls-probe/emulator.sh <platform>     e.g. 34 or 37.0
# Uses only Google's own SDK tools, so no third-party action runs next to the release token.
set -euo pipefail
API="$1"
SDK="${ANDROID_HOME:?}"
IMAGE="system-images;android-${API};google_apis;x86_64"
# avdmanager and emulator pick different default directories on GitHub's runners.
export ANDROID_AVD_HOME="${RUNNER_TEMP:-/tmp}/avd"
mkdir -p "$ANDROID_AVD_HOME"
export PATH="$SDK/cmdline-tools/latest/bin:$SDK/emulator:$SDK/platform-tools:$PATH"

[ -w /dev/kvm ] || sudo chmod 666 /dev/kvm
(yes 2>/dev/null || true) | sdkmanager --licenses >/dev/null || true
sdkmanager --install platform-tools emulator "$IMAGE" >/dev/null
echo no | avdmanager create avd --force --name probe --package "$IMAGE" >/dev/null

nohup emulator -avd probe -no-window -no-audio -no-boot-anim -no-snapshot -no-metrics \
  -gpu swiftshader_indirect -memory 3072 -cores 2 -partition-size 4096 >"${RUNNER_TEMP:-/tmp}/emulator.log" 2>&1 &
EMULATOR=$!

for _ in $(seq 1 100); do
  if [ "$(timeout 10 adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] \
    && timeout 10 adb shell pm path android >/dev/null 2>&1; then
    adb shell input keyevent 82 || true
    echo "emulator is up: android-${API}"
    exit 0
  fi
  kill -0 "$EMULATOR" 2>/dev/null || break
  sleep 3
done
echo "::error::the android-${API} emulator did not boot"
tail -40 "${RUNNER_TEMP:-/tmp}/emulator.log"
exit 1
