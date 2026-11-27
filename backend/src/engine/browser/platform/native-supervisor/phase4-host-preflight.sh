#!/usr/bin/env bash
# Operator-run, no production launch and no system configuration changes.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
mode=${1:---inspect}
if [[ $# -gt 1 || ( "$mode" != --inspect && "$mode" != --fixtures ) ]]; then
  echo 'Usage: bash phase4-host-preflight.sh [--inspect|--fixtures]' >&2; exit 2
fi
failed=0
ok() { printf 'PASS %s\n' "$1"; }
fail() { printf 'BLOCKED %s\n' "$1"; failed=1; }
if [[ $(uname -s) != Linux ]]; then echo 'BLOCKED Linux required'; exit 1; fi
printf 'Kernel: %s; architecture: %s\n' "$(uname -r)" "$(uname -m)"
case $(uname -m) in x86_64|aarch64) ok 'supported native architecture';; *) fail 'unsupported native architecture';; esac
if [[ $(id -u) == 0 ]]; then ok 'current supervisor test identity is root'; else fail 'current supervisor test identity is not root'; fi
if command -v go >/dev/null 2>&1; then go version; else fail 'Go toolchain missing'; fi
if [[ $(stat -fc %T /sys/fs/cgroup 2>/dev/null || true) == cgroup2fs ]]; then ok 'cgroup v2 filesystem'; else fail 'cgroup v2 filesystem unavailable'; fi
if awk '$5=="/sys/fs/cgroup" {n++; split($6,a,","); for(i in a) if(a[i]=="ro") ro=1; split($0,b," - "); split(b[2],c," "); split(c[3],d,","); for(i in d) if(d[i]=="ro") ro=1} END{exit !(n==1 && !ro)}' /proc/self/mountinfo; then
  ok 'cgroup mount is not marked read-only';
else fail 'cgroup mount is read-only or ambiguous'; fi
parent=${OPENWA_TEST_CGROUP_PARENT:-}
uid=${OPENWA_TEST_CHILD_UID:-}
gid=${OPENWA_TEST_CHILD_GID:-}
if [[ -n "$parent" && "$parent" == /sys/fs/cgroup/* && "$parent" != /sys/fs/cgroup/ && -d "$parent" && $(realpath -e -- "$parent" 2>/dev/null || true) == "$parent" && $(stat -fc %T -- "$parent" 2>/dev/null || true) == cgroup2fs ]]; then
  ok 'canonical dedicated cgroup parent';
  if [[ -w "$parent" && -w "$parent/cgroup.subtree_control" && -r "$parent/cgroup.events" && $(stat -c %u -- "$parent") == $(id -u) ]]; then ok 'parent access/owner observation'; else fail 'parent access or owner invalid'; fi
  if [[ $(cat "$parent/cgroup.subtree_control" 2>/dev/null || true) =~ (^|[[:space:]])pids($|[[:space:]]) && $(cat "$parent/cgroup.subtree_control" 2>/dev/null || true) =~ (^|[[:space:]])memory($|[[:space:]]) ]]; then ok 'pids and memory controllers enabled for children'; else fail 'required child controllers missing'; fi
  if [[ $(awk '$1=="populated" {print $2}' "$parent/cgroup.events" 2>/dev/null || true) == 0 && -z $(find "$parent" -mindepth 1 -maxdepth 1 -type d -print -quit 2>/dev/null) ]]; then ok 'test parent currently empty'; else fail 'test parent is not empty or status unknown'; fi
else fail 'set OPENWA_TEST_CGROUP_PARENT to an existing dedicated canonical cgroup-v2 child'; fi
if [[ "$uid" =~ ^[1-9][0-9]{0,9}$ && "$gid" =~ ^[1-9][0-9]{0,9}$ ]] && (( uid <= 4294967294 && gid <= 4294967294 )) && [[ "$uid" != "$(id -u)" ]]; then ok 'non-root test UID/GID configured'; else fail 'set valid dedicated non-root test UID/GID'; fi
if command -v unshare >/dev/null 2>&1; then ok 'unshare tool present'; else fail 'unshare tool missing'; fi
# Only report relevant process security facts, never dump environment or secrets.
awk '/^(CapEff|NoNewPrivs|Seccomp):/ {print}' /proc/self/status
if (( failed )); then echo 'RESULT: host prerequisites blocked; no fixture executed'; exit 1; fi
if [[ "$mode" == --inspect ]]; then echo 'RESULT: preliminary observations only; run --fixtures on a dedicated test host'; exit 0; fi
# Explicitly opt in. Namespaces are created only in a disposable child. Existing
# fixture tests own their cleanup and retain records on uncertain termination.
if ! unshare --net --ipc --mount true; then echo 'BLOCKED namespace creation denied'; exit 1; fi
export CGO_ENABLED=0 OPENWA_REQUIRE_LANDLOCK=1 OPENWA_TEST_COMBINED_ISOLATION=1 OPENWA_TEST_OFFLINE_ISOLATION=1 OPENWA_TEST_PRIVATE_LOOPBACK=1
# Prevent stale ambient variables from selecting internal child modes.
unset OPENWA_LANDLOCK_TEST_MODE OPENWA_LANDLOCK_TEST_ROOT OPENWA_SECCOMP_TEST_MODE OPENWA_COMBINED_MODE OPENWA_COMBINED_ROOT OPENWA_RECOVERY_TEST_CHILD OPENWA_RECOVERY_TEST_ROOT OPENWA_RECOVERY_TEST_MARKER OPENWA_TEST_PRIVATE_RELAY_CHILD
log=$(mktemp)
trap 'rm -f -- "$log"' EXIT
# A skipped required test is not acceptance. Preserve go test failure status.
if ! go test -count=1 -timeout=3m -v -run '^(TestRealCgroupTree|TestRealCrashRecovery|TestRealLinuxOfflineFixture|TestRealLinuxPrivateLoopback|TestRealLinuxCombinedPolicy|TestRealLandlockFilesystem|TestRealSeccompExecInheritance)$' . | tee "$log"; then
  echo 'RESULT: native fixture validation failed; review recovery paths from test output'; exit 1
fi
for test in TestRealCgroupTree TestRealCrashRecovery TestRealLinuxOfflineFixture TestRealLinuxPrivateLoopback TestRealLinuxCombinedPolicy TestRealLandlockFilesystem TestRealSeccompExecInheritance; do
  if ! grep -q "^--- PASS: $test (" "$log"; then echo "BLOCKED required fixture did not pass: $test"; exit 1; fi
done
echo 'RESULT: fixture prerequisites passed; NOT production browser certification'
