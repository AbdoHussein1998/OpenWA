# Phase 7A: experimental native process-tree scopes

This is a **development-only Go 1.23 module**. It does not run in the NestJS process, is not a browser-package payload, is not an admission attestor, and must not be called with uploaded executables. Only trusted local test fixtures are supported at this stage. Do not build a production launcher that accepts arbitrary caller-provided paths or environment values from this API. No Go dependency is added to the NestJS application.

## What exists

- Linux: a fresh cgroup-v2 leaf under an explicitly delegated supervisor-owned parent; `clone3` placement via Go's `UseCgroupFD` **before executable code runs**; separate unprivileged UID/GID; no process-group fallback; `cgroup.kill`, `cgroup.events` populated check and root reaping before leaf removal.
- Windows (x64/ARM64): an unnamed Job Object, kill-on-close without breakaway flags, atomic Job Object membership at suspended process creation (Windows 10 / Server 2016 or newer), verification before resuming, termination of the job and verification of active-process count plus the original process handle. Native code is cross-compiled, not executed on Windows in this delivery.
- Common `Start(Config) (Scope, error)`, `Scope.RootPID()` for diagnostics, and `StopAndVerify(context.Context)` for verified teardown. The implementations serialize stop operations and do not expose a raw PID as authority to terminate.

## Required host assumptions and limits

Linux requires a trusted root/supervisor identity, a separate non-root child identity, a writable dedicated cgroup-v2 parent (not the root hierarchy), a kernel with `clone3(CLONE_INTO_CGROUP)` and `cgroup.kill`, and no child access to ancestor cgroup control files or other processes' credentials. No privileged or setuid fixture should be launched. The parent and its ancestors must be provisioned and protected by the operator. A cgroup is **not** a filesystem, syscall, identity or network sandbox. A supervisor crash can leave a Linux cgroup populated; Phase 7B adds development-only recovery records, not application ownership recovery.

Windows Job Objects are **not** restricted tokens, AppContainers, ACL isolation or network sandboxes. The current prototype uses the caller's token; use only trusted fixtures. Job Object assignment can fail in restrictive parent jobs and must not fall back to unsupervised execution. Windows listener ownership, secure upload ACLs, restricted tokens, durable recovery and actual Job Object execution remain unverified or unimplemented. An uncertain start or stop must never release an application profile lease.

## Validation on a dedicated test host

```sh
# Linux: from this module directory
# Normal unit checks; real cgroup test skips unless explicitly configured.
go test -v ./...
go vet ./...

# Real integration: provide a dedicated, pre-provisioned writable cgroup-v2
# parent controlled by the supervisor and a separate non-root test UID/GID.
# Do NOT use /sys/fs/cgroup itself or a production cgroup.
OPENWA_TEST_CGROUP_PARENT=/absolute/path/to/delegated-test-cgroup \
OPENWA_TEST_CHILD_UID=12345 OPENWA_TEST_CHILD_GID=12345 \
  go test -v -run '^TestRealCgroupTree$'
```

Replace the example UID/GID and path with actual isolated test-host values. The test launches only a shell/sleep fixture and checks that a descendant in a different process session is stopped with the scope.

```powershell
# Windows: run natively, in a dedicated test account/host.
go test -v ./...
go vet ./...
```

The Windows test launches the Go test binary as a fixture, starts a descendant, captures a real process handle and requires the descendant to be terminated by job teardown. The fixture must be run on both supported Windows architectures as applicable. A cross-compile is not a successful native test.

## Integration gates (not completed)

1. Implement a trusted native supervisor service with authenticated IPC, strict path and artifact pinning, lease fencing, crash-safe launch records, and platform-specific sandboxing. Do not expose the fixture API to plugin manifests or HTTP.
2. Prove private listener/connection ownership across attach and reconnect, using the protected scope and network relay; prove that a plugin cannot reach other sessions or the backend's secrets.
3. Implement per-scope direct/proxy policy enforcement, including DNS, IPv4/IPv6, WebSocket and WebRTC paths; proxy credentials must not appear in command lines, environment visible to the plugin, or logs. Reject unsupported routes; no fallback to direct.
4. Integrate the attested scope into the existing `BrowserRuntimeFactory`/`BrowserManagedRuntimePlatform` and compatibility runner, with the existing profile leases and exact artifact references. Replace uncertified admission only after real evidence. Test durable browser profiles and required WhatsApp Web features across clean shutdown, crashes and restart.
5. Certify the actual deployed Linux and Windows hosts, including Windows upload ACL protection; then integrate the attested probes into Phase 6 installation readiness. Until then `blocked` is the correct V3 result.

## Phase 7B: private fixture control and recovery

Phase 7B remains a development-only intermediate delivery. It introduces a
single-use control protocol over the supervisor's inherited stdin/stdout, a
fixed self-executing fixture CLI, Linux recovery records, and Windows TCP
listener inspection against the owned Job Object. It does **not** implement an
application supervisor daemon, production artifact launch, application lease
fencing, restricted Windows tokens, filesystem/syscall isolation, or proxy
routing. No NestJS production caller is authorized to use it. The V3 admission
policy remains blocked.

### Private fixture channel

Build locally with `go build -o /absolute/trusted/path/scope-fixture ./cmd/scope-fixture`
(use `.exe` on Windows). Use a dedicated test host and protected executable
location. The binary starts only itself with the fixed `fixture-child` mode;
its child sleeps for two minutes. It cannot receive package paths, arbitrary
commands, arguments, credentials, or caller-supplied PIDs via its pipe. The
operator-provisioned test UID/GID must be able to read and execute the fixture
binary and traverse its working directory. Never launch it with uploaded code.

Linux test configuration additionally requires `OPENWA_TEST_RECOVERY_ROOT`,
an absolute supervisor-owned pre-created 0700 directory on a durable filesystem
with working directory fsync and flock semantics. Use a dedicated protected
cgroup parent as described above. Do not allow the child to modify either
root or their ancestors. Windows currently uses the caller token, and only
trusted fixture code is allowed.

Start `scope-fixture serve-fixture` with private inherited pipes; the parent
must continuously drain stdout, enforce its own deadline and close stdin on
shutdown. The initial JSON event is `started` with a diagnostic PID; send
`status` or `stop` on its own line. `owned` means the scope is still held, not
that the root process is healthy. Only `stopped` acknowledges verified teardown.
EOF causes teardown; malformed/oversized commands and output errors also trigger
teardown. An uncertain stop produces `recovery-required` and nonzero exit; never
release an application profile lease on the basis of IPC failure. The protocol
uses OS-inherited handle possession as a private transport boundary, not
cryptographic authentication. It assumes a trusted draining parent and does not
provide a separate IPC I/O watchdog or a service-level identity attestation.
Do not expose these commands through HTTP, sockets, or browser package inputs.

### Linux recovery records

When `Config.RecoveryRoot` is supplied, Start writes a record before executing
the child, fsyncs the file and directory, and retains an exclusive flock. The
record contains the boot ID, dedicated parent path, randomized scope name,
device and inode; it does not contain executable arguments or credentials.
Clean stop removes the verified empty scope and record. A supervisor crash
releases the lock, but may leave the scope populated. A trusted operator must
fence other owners before attempting recovery. On the same boot and protected
parent, `scope-fixture recover-fixture openwa-<digits>` obtains the record's
exclusive lock, checks its identity, uses cgroup.kill and verifies emptiness.
It refuses active owners, invalid names, malformed records, missing/changed
scope identity and non-cgroup parents. This is not proof of application session
ownership; never use it to automatically remove profile leases. Reboot, missing
cgroup, failed journal cleanup or uncertain identity require manual reconciliation.
The protected-root assumption is essential: an administrator must not replace,
reuse or move scope directories or journal files out of band. There is no
cross-host/distributed recovery. Empty orphan scopes are possible if a crash
occurs between directory creation and journal publication; reconcile manually.

### Windows listener inspection

`AssertWindowsFixtureListener(scope, port)` reads both IPv4 and IPv6 TCP
listener ownership tables using GetExtendedTcpTable. It requires exactly one
IPv4 127.0.0.1 listener, rejects conflicting listeners, opens a process handle,
checks membership in the actual Job Object and repeats the inventory while
retaining the process handle. This is point-in-time evidence, not an atomic
proof that a future CDP connection reaches the same listener. No connection
binding or network isolation is implemented.

### Additional validation

Run `go test -race -v ./...` and `go vet ./...` on a supported Linux host. Set
`OPENWA_TEST_CGROUP_PARENT`, `OPENWA_TEST_CHILD_UID`, and
`OPENWA_TEST_CHILD_GID` for `TestRealCgroupTree` and `TestRealCrashRecovery`.
Run the tests natively on Windows for `TestRealWindowsJobTree` and
`TestRealWindowsListenerOwnership`. Cross-compilation is not native execution.
The fixed fixture CLI is intentionally not part of the NestJS build or package
installation path.

## Phase 7C: offline isolation experiments and verification bridge

The new `StartOfflineFixture` (Linux) and `StartRestrictedFixture` (Windows)
are **development-only**. They are not called by NestJS, the package installer,
production runtime or the `scope-fixture` CLI. Do not invoke them with browser
packages. Their purpose is to test individual OS primitives before designing a
production launch service. They neither authorize browser execution nor provide
an admission attestation. Built-in and transitional V2 behavior remains separate.

### Linux: isolated offline fixture

A trusted root operator provides a protected root containing precisely a
root-owned, 0555, non-setuid statically linked `/fixture` and an empty 0700
`/work` owned by the dedicated non-root child UID/GID. The code rejects other
root contents, symlinked paths, incorrect owners, and unsafe modes. The
operator must protect every ancestor, ensure there are no unexpected mounts,
file capabilities or untrusted files, and never modify this root during use.
The fixture is started in the existing cgroup with a new network namespace,
IPC namespace, recursively private mount namespace and chroot, followed by
credential drop before exec. There is no inherited environment beyond the
fixed fixture mode and no arbitrary executable or working-directory selection.
The separate namespace is intentionally offline; no CDP relay or veth is created.

This is not a production sandbox: no seccomp/no-new-privileges policy, PID
namespace, resource budgets, controlled browser dependencies, per-session
online route, authenticated CDP transport, or application lease attestation
is established. Chroot alone is not a security boundary for untrusted native
code. The fixture probe checks selected properties only, not exhaustive escape
resistance. Do not enable V3 based on this test.

On a dedicated Linux test host with an explicitly delegated writable cgroup
parent, suitable namespace privileges, supported kernel and isolated UID/GID:

```sh
# Static binary is essential: the test chroot intentionally has no loader/libraries.
# Set these values to actual operator-provisioned test resources.
CGO_ENABLED=0 OPENWA_TEST_OFFLINE_ISOLATION=1 \
  OPENWA_TEST_CGROUP_PARENT=/absolute/test-cgroup \
  OPENWA_TEST_CHILD_UID=12345 OPENWA_TEST_CHILD_GID=12345 \
  go test -v -run '^TestRealLinuxOfflineFixture$' .
```

The test copies its own static Go test executable into a private fixture root,
then checks non-root identity, absence of an outside host path, inability to
write the executable, failure to reach a known host loopback TCP listener,
ability to write the fixture work directory, and verified cgroup cleanup.
The race-detector binary should not be used for this chroot integration test.
On the delivery host, `/sys/fs/cgroup` is read-only and `unshare -n true`
returns operation not permitted. The live test was therefore not attempted.

### Windows: restricted-token fixture

The restricted token is derived from the supervisor account using
`CreateRestrictedToken` with `DISABLE_MAX_PRIVILEGE` and the Restricted Code
SID (`S-1-5-12`) as a restricting SID, and checked with `IsTokenRestricted`.
`CreateProcessAsUser` creates a suspended process atomically in the Job Object, then verifies membership before resuming. The token is also lowered to Low integrity and verified. Failure to obtain or use the token is an error;
there is no fallback to the original account token.

Use a dedicated Windows test account and host. Provision an executable location
and working directory where both the ordinary account and Restricted Code
have the necessary permissions. Configure inherited ACLs and a Low mandatory integrity label on the dedicated test work root so new test work directories remain writable by the restricted token. Do not lower integrity on application or shared directories. Provision a
separate existing sentinel file that the ordinary account can read but the
restricted token cannot. Do not weaken production ACLs for these tests. Ensure
all OS dependencies required by the Go test executable are accessible to the
restricted token. `CreateProcessAsUser` may fail under an incompatible account
or parent job: do not bypass it. Compile the test executable into the approved
location (`go test -c -o <approved-path>`) and run it natively:

```powershell
$env:OPENWA_TEST_RESTRICTED_WORK_ROOT = '<ACL-provisioned-test-work-root>'
$env:OPENWA_TEST_RESTRICTED_DENIED_FILE = '<existing-ACL-denied-sentinel>'
& '<approved-path-to-test.exe>' -test.v -test.run '^TestRealWindowsRestrictedFixture$'
```

The test checks the child token, sentinel denial, workspace writing and job
teardown. No automated ACL provisioning, AppContainer,
restricted desktop, Windows Filtering Platform policy or native CDP relay is
implemented. The Windows code was cross-compiled and vetted for x64 and ARM64;
none of its native tests were executed in this Linux environment.

### TypeScript private-pipe fixture verification

`../native-supervisor-fixture-control.ts` (relative to this module) accepts only
an already-created child with private streams. It exercises `started -> status
-> owned -> stop -> stopped`, bounds frames and time, rejects unexpected or
inconsistent events, and requires a zero exit code with no signal before
returning a diagnostic PID. It drains stderr without recording it. On an
uncertain result, it closes stdin and reports recovery required. It deliberately
does not kill a real Linux helper (a cgroup can outlive it), start a new helper,
release an application lease, or authorize a package. The caller must reconcile
uncertain fixture scopes. It assumes a trusted, draining process transport.

The ordinary TypeScript tests use synthetic Node subprocesses. For a native
IPC integration test, locally build `scope-fixture` as documented in Phase 7B,
set `OPENWA_TEST_SCOPE_FIXTURE_PATH` to its absolute protected path, provide the
Phase 7B test environment variables (on Linux), and run the Jest spec
`native-supervisor-fixture-control.spec.ts` on the dedicated host. The opt-in
native test uses `serve-fixture`, not the offline/restricted fixtures above.
Do not set this variable in normal production or automated package ingestion.

### Application profile fence

Persistent managed CDP launch now requires a `markLaunchStarting` method;
throwaway compatibility probes keep their separate lease contract. The real
installed-profile lease validates the launch marker's owner and attempt ID
before and after asynchronous stop verification, and does not ignore Linux
lease-directory fsync errors. This preserves the existing marker format and
profile locations. It does not bind a verifier cryptographically to a native
scope, protect against a hostile same-UID process, or replace application
ownership fencing. Native fixture output must never be used as stop evidence
for a real application profile. V3 production admission remains closed.

### Completion Phase 1: reusable control and pinned fixture build

The reusable TypeScript `NativeSupervisorControl` retains one private-pipe
scope over multiple status operations; stop is idempotent and completes only
on an explicit stop acknowledgement followed by clean helper exit. A status
reply proves retained scope ownership, not live workload health. Concurrent
commands are refused; uncertain shutdown retains recovery responsibility.

To build the four *development-only* fixture executables and a checksum list:

```sh
node build-fixtures.cjs /absolute/path/to/new-output-directory
```

Requires Go 1.23+ and Node. The output directory must not already exist. These
are not production binaries, do not install them as services, and never pass
uploaded browser paths to them. The hash list must be transferred through a
trusted operator-controlled channel. For opt-in fixture tests, set both
`OPENWA_TEST_SCOPE_FIXTURE_PATH` and `OPENWA_TEST_SCOPE_FIXTURE_SHA256`. Linux
paths must be canonical, non-symlinked and in trusted owner-controlled
non-group/world-writable directories (including ancestors). On Windows,
operator-provisioned ACLs are a prerequisite; hash verification is not ACL
verification. No claim of race-free pathname execution is made.

The actual Go protocol server can also be tested without cgroups using a mock
scope: build `go test -c -o <absolute-test-executable>`, set
`OPENWA_TEST_PROTOCOL_BINARY` to that trusted test executable and run the
`native-supervisor-fixture-launcher.spec.ts` test. This proves the IPC transport
only, not kernel process containment. The fixture remains disconnected from
real application profile leases. V3 production launch remains blocked pending
production isolation, artifact-to-native-scope authorization and verification.

### Completion Phase 2: native policy primitives

This delivery is **not a production sandbox**. No uploaded package can invoke
these new policy primitives via the application. Production V3 admission is
unchanged. The existing fixture `Start` methods remain for trusted tests.

* Linux (amd64/arm64): `execWithFilesystemPolicy` is a dedicated-process
  pre-exec building block using Landlock ABI >= 3, `no_new_privs`, and a
  selective architecture-checked seccomp filter. Read/execute dependency
  roots and a separate writable workspace are required; overlapping or root
  paths are rejected. The workspace cannot directly execute files under the
  policy, but this is not a general guarantee against interpreted code.
  Landlock does not protect pre-opened descriptors, all metadata operations,
  or network access. The syscall blocklist is defense in depth, not a full
  allowlist; browser compatibility is unverified. No unrestricted fallback.
  The pre-exec function is not called by the existing cgroup launcher; the
  trusted production launch process and binding are still required.
* Optional `Config.Budget` applies pids.max and memory.max before Linux child
  creation, or Job Object active-process and aggregate committed-memory
  limits before Windows creation. Exact readback is required; Linux memory
  limits should be page-aligned. Linux counts tasks/threads while Windows
  counts processes. Budgets do not cover all resources, e.g. CPU and disk.
  Existing development callers may omit them; require an explicit budget in
  future production policy. Do not interpret simulated file tests as actual
  cgroup controller certification.
* Windows: `PROC_THREAD_ATTRIBUTE_JOB_LIST` eliminates the old gap between
  process creation and job assignment; unsupported systems or restrictive
  parent jobs fail without fallback. Restricted fixtures additionally require
  verified Low integrity (never elevate a lower token). This is not a
  complete ACL, AppContainer or network isolation implementation.

Live kernel tests (dedicated Linux host):

```sh
go test -run '^TestRealSeccompExecInheritance$' -v
CGO_ENABLED=0 OPENWA_REQUIRE_LANDLOCK=1 go test -run '^TestRealLandlockFilesystem$' -v
```

The second command requires a kernel exposing Landlock ABI 3 or newer; the
explicit requirement converts unsupported ABI or dynamic-test-binary skips to
failures. The seccomp test proves a harmless denied syscall and inheritance
across exec and a separate OS thread, not a complete syscall policy. For real
cgroup and offline namespace tests use the earlier documented variables on a
host with delegated pids/memory controllers. On Windows run the test binary
natively (including `TestRealWindowsJobTree` and `TestRestrictedFixtureToken`),
then the opt-in ACL fixture with its dedicated Low-integrity workspace. Cross
compilation is not native certification.

### Browser installation recovery Step 3A — combined host prerequisite test

`TestRealLinuxCombinedPolicy` exercises the existing atomic cgroup launcher and
resource readback with the existing filesystem and seccomp pre-exec function in
one trusted child. It executes only a copy of the static test binary. It tests
non-root identity, `no_new_privs`, an outside-file denial, allowed workspace
writing, cgroup membership and verified stop. It does not exercise networking,
CDP, real browsers, WhatsApp or production profile persistence. Run only on a
separate test host with Go 1.23+, a supported kernel, delegated cgroup with pids
and memory controllers, a writable recovery location, root test supervisor and
an explicitly provisioned isolated non-root UID/GID:

```sh
CGO_ENABLED=0 OPENWA_TEST_COMBINED_ISOLATION=1 \
  OPENWA_TEST_CGROUP_PARENT=/absolute/test-cgroup \
  OPENWA_TEST_CHILD_UID=12345 OPENWA_TEST_CHILD_GID=12345 \
  go test -v -run '^TestRealLinuxCombinedPolicy$' .
```

Use the actual provisioned values, not the example paths/IDs. Uncertain launch
or stop preserves the test recovery directory and reports its location. Do not
run with a production profile, globally writable cgroups, or a privileged
production container. Passing this fixture is not production certification.
The legacy TypeScript process-group harness now refuses V3 even if a future
factory accidentally resolves it. The admin plugin capabilities endpoint
exposes `v3Runtime` diagnostics, including the visible cgroup mount status.
`writable` is an observation, not evidence of usable delegation. Production
launcher, protected CDP relay, network policy, Windows isolation and real
browser compatibility still require implementation and host verification.

### Browser installation recovery Step 3B — private Linux loopback transport foundation

**Not a production launcher or relay.** The offline fixture scope now pins the
kernel network namespace through an open descriptor before reaping its root.
For this trusted, chrooted fixture only, the supervisor can bring up the private
loopback device and create a TCP socket in that namespace. Socket creation is
performed on a locked OS thread; the thread is restored to its original network
namespace before the descriptor is returned. Restoration failure closes the
socket and terminates the locked goroutine/thread. The destination is fixed to
IPv4 loopback and the port and connect timeout are bounded. No host listening
port, arbitrary destination, package-supplied namespace or production IPC
command is introduced. A socket in the private network namespace does not
resolve to a host listener on the same port.

The native integration test launches only a static trusted test binary, brings
up its private loopback and verifies the fixture response against a simultaneous
host listener on the same port. It also verifies that a host-only listener cannot
be reached, reconnects, checks host networking after namespace switching and
requires verified scope teardown. Run on a dedicated Linux amd64/arm64 test host
with the same cgroup, UID/GID, protected filesystem and namespace prerequisites
as the offline fixture. The trusted test supervisor additionally needs the
kernel permissions to inspect the child's namespace, enter it and configure its
loopback device (including CAP_SYS_ADMIN and CAP_NET_ADMIN as applicable):

```sh
CGO_ENABLED=0 OPENWA_TEST_PRIVATE_LOOPBACK=1 \
  OPENWA_TEST_CGROUP_PARENT=/absolute/delegated-test-cgroup \
  OPENWA_TEST_CHILD_UID=12345 OPENWA_TEST_CHILD_GID=12345 \
  go test -count=1 -v -run '^TestRealLinuxPrivateLoopback$' .
```

Replace the sample UID/GID and path with actual dedicated test-host values.
The opt-in test fails rather than silently falling back if namespace or cgroup
permissions are missing. Uncertain start/stop retains the recovery directory.
Do not grant a production container broad privileges to run this fixture.

A namespace-bound TCP connection is only a transport primitive: it does not
prove a particular browser owns a CDP listener within the namespace, does not
provide WebSocket framing or backend-to-supervisor authenticated relay, does not
implement online direct/proxy egress, and is not connected to application profile
leases or the production runtime factory. A future production supervisor must
bind the exact signed artifact and session/attempt identity to the isolated
scope, create and enforce per-scope networking, and pass private connected
transports to the backend with verified teardown and crash recovery. The current
V3 production admission, readiness, Windows and proxy gates remain unchanged.

### Browser installation recovery Step 3B.2 — private connected-stream relay

The next transport prerequisite is now implemented for the existing trusted
Linux offline fixture path. `openOfflinePrivateRelay` accepts only an already
owned scope and a trusted test-selected loopback port. It connects through the
pinned network namespace, then forwards the resulting byte stream over an
anonymous AF_UNIX socketpair. There is no host TCP listener, Unix socket pathname,
public URL, token, or network discovery mechanism. The returned peer descriptor
is close-on-exec; a trusted parent must explicitly transfer it to its trusted
consumer and close its own copy. Possession of that descriptor is the capability.
Never transfer it to an uploaded browser or any untrusted subprocess.

There is at most one active relay per scope; another request is refused before
connecting upstream. Both directions are streamed with bounded copy buffers and
normal socket backpressure. Owner cancellation, root exit, EOF or an I/O error
closes both connections. The short connection deadline is cleared for the
long-lived stream. The scope closes the relay before attempting cgroup teardown;
new transports remain fenced even when cgroup teardown fails. Closing the relay
is not evidence of cgroup termination and does not authorize lease release.
The caller retains ownership of the returned peer descriptor. The owner context
must cover the full intended connection lifetime.

```sh
go test -race -count=1 ./...
go vet ./...
go test -count=1 -v -run '^TestPrivateRelay' .
```

The offline tests use synthetic upstream streams, exercise a WebSocket upgrade
and bidirectional masked/unmasked frames, explicitly transfer a descriptor to a
trusted test subprocess, and check cancellation, EOF, backpressure and the
uncertain-stop fence. The existing opt-in `TestRealLinuxPrivateLoopback` now also
checks that the relay connects to the private fixture instead of the host port.
Run it using the dedicated host prerequisites documented in Step 3B above.
The tests do not use a real browser or provide full WebSocket/CDP validation.

This is still NOT a production supervisor launcher, application IPC protocol,
artifact/lease binding, online egress implementation or certificate that a
specific browser owns the listener. The existing Puppeteer integration accepts
`browserWSEndpoint`; a production trusted transport handoff must be implemented
and verified against the pinned whatsapp-web.js/Puppeteer dependencies. Do not
convert the descriptor into an unauthenticated host TCP relay. No production
admission or readiness flags were changed; native Windows is not implemented by
this Linux-only transport. The existing V3 gates remain fail-closed.

### Browser installation recovery Step 3B.3 — application-side attempt binding

`BrowserRuntimeFactory.reserveNativeV3Attempt` is an internal non-executing
reservation boundary. It checks the descriptor's exact installed reference,
acquires the existing session/provider/major profile lease, and obtains the
receipt and adapter declaration from one signed manifest verification via
`BrowserInstalledArtifactService.inspectNativeV3LaunchInputs`. It compares the
current metadata record's artifact/manifest identity and host observations.
A successful reservation writes a new `schemaVersion: 2` launch marker with
manifest SHA-256, entrypoint SHA-256, proxy declaration and attempt UUID. The
existing owner file retains the package version/hash, profile identity,
session and owner generation. No browser profile is created or migrated.

The returned attempt can assert that its exact owner and complete journal
record remain current; it explicitly has `executionAuthorized: false`.
Legacy three-field launch markers remain readable. Marker comparison during
verified stop now covers the complete serialized record rather than only the
UUID. No-launch cleanup cannot remove a persisted attempt. If an error occurs
before marker creation the factory attempts ordinary no-launch cleanup; an
ambiguous write or stop remains fenced.

This boundary is not wired to a production caller or Go launch command. It is
not an authenticated supervisor protocol, an execution file-descriptor pin,
proof of protected filesystem/egress, a runtime compatibility report or
permission to spawn. The production launcher must still establish these
properties at the time of execution, enforce maintenance/lifecycle fencing
and use a trusted attempt-bound stop verifier. A file path and hash observation
alone do not eliminate check-to-exec races. The existing legacy factory and
V3 production certification restrictions remain unchanged. Do not call the
reservation from an HTTP endpoint merely to inspect readiness; a successful
reservation intentionally holds a durable lease and requires explicit
reconciliation if its outcome becomes uncertain.

Run the application-side tests in the full backend on Linux:

```sh
npm test -- --runInBand browser-native-v3-attempt browser-phase7c-lease browser-adapter-v3
```

The V3 attempt tests use signed local native executable bytes and the real
filesystem package store and lease manager, but never execute those bytes.

### Browser installation recovery Step 3B.4 — attempt-bound lifecycle contract

The application now distinguishes legacy stop verification from V3 attempt-
scoped verification. A generic lease stop cannot clear a V3 launch record;
only the specific `NativeV3Attempt` closure can compare its expected complete
journal, invoke a trusted verifier, and remove that record. A stale attempt
cannot clear a newer attempt on the same profile. Distinct concurrent close
operations cannot join each other, and no-launch cleanup refuses any marker.
`claimLaunch` is a single-use in-process dispatch fence, not a native grant.
The durable marker remains the crash fence. These APIs assume cooperating
trusted backend callers; a callback is not itself a certificate.

`ServeBoundOwnedScope` and `NativeSupervisorControl` optionally correlate every
control event with a SHA-256 digest of the exact session/owner/attempt, artifact,
manifest, executable, profile and proxy declaration. The existing unbound
fixture protocol remains unchanged. The control requires the correlated stop
acknowledgement AND successful helper exit. Invalid startup/status/stop
correlation, a lost channel or nonzero exit cannot release the lease. Correlation
is NOT authentication; the production trusted helper must derive the binding
from its own verified launch transaction and use a protected inherited channel.
Do not accept a caller-supplied digest as an attestation.

`exerciseNativeV3LaunchLifecycle` is a development-only composition of the
non-executing reservation and a synthetic private-pipe control port. It is not
registered with NestJS or the runtime selector, and still returns
`executionAuthorized: false`. It prevents duplicate dispatch of the same attempt,
rechecks its journal after scope acknowledgement, and attempts scoped teardown
on journal mismatch without releasing the uncertain profile. A launch-port
failure preserves the fence; a real port would have to own bounded startup and
crash recovery. Neither this port nor the fixture CLI may launch an installed
browser. No production flags, admission decisions or readiness results change.

Run focused application tests in the complete backend:

```sh
npm test -- --runInBand browser-native-v3-launch-lifecycle browser-native-v3-attempt browser-phase7c-lease native-supervisor-fixture-control
```

The optional cross-language test uses only a locally built Go **test binary**
with a synthetic scope (no browser process, cgroup or uploaded executable):

```sh
# from this native-supervisor directory
 go test -c -o /absolute/trusted/test/location/bound-control.test .
 go test -v ./...
 go vet ./...
# from backend root, substitute the actual local test binary path
 OPENWA_TEST_BOUND_PROTOCOL_BINARY=/absolute/trusted/test/location/bound-control.test \
   npm test -- --runInBand browser-native-v3-launch-lifecycle
```

The production launcher, actual protected artifact execution, host egress,
private Puppeteer transport binding, durable native/application recovery
mapping and platform certification are still outstanding. A passing synthetic
scope test must not be used to enable V3 browser execution.

### Revised Phase 4 — deployment preflight and private CDP consumer (partial)

`phase4-host-preflight.sh --inspect` is a read-only operator check for Linux,
Go, the cgroup-v2 mount, a dedicated test parent, controller delegation and
child identity. `--fixtures` requires a dedicated test host and executes the
existing opt-in cgroup, filesystem, network namespace, seccomp and crash
recovery tests. It fails if a required test skips. Neither mode authorizes
production launches. Run only against an empty operator-owned test parent,
not an application or Docker root cgroup. Do not grant the API container
privileged mode or writable access to the entire host cgroup hierarchy.

```sh
bash phase4-host-preflight.sh --inspect
# On a dedicated test host with an already provisioned parent and identity:
OPENWA_TEST_CGROUP_PARENT=/sys/fs/cgroup/YOUR_DEDICATED_TEST_PARENT \
OPENWA_TEST_CHILD_UID=YOUR_TEST_UID OPENWA_TEST_CHILD_GID=YOUR_TEST_GID \
  bash phase4-host-preflight.sh --fixtures
```

The TypeScript `browser-native-private-cdp-transport.ts` consumes a trusted,
connected private stream and adapts it to Puppeteer's structural transport
contract using the installed Puppeteer WebSocket dependency. It rejects TCP
streams, does not construct a public relay listener, requires the upgrade to
use the supplied connection, bounds payload and pending buffers, and closes
the stream on failure. Endpoint metadata is supplied by the future trusted
supervisor, not a package or HTTP client. It is not wired to whatsapp-web.js
or the production runtime factory. The real installed dependency test must
pass in the complete backend. A Unix stream is not itself proof of attempt
ownership; the future supervisor must establish that before handoff.

An invalid supervisor startup binding now closes its private control channel
and retains the application lease. EOF requests cleanup, not proof of stop.

Production execution remains blocked. The deployed application runs as an
unprivileged identity in the previously supplied Dockerfile/entrypoint;
root-level host scope provisioning must be performed by a separately trusted
supervisor with scoped delegation, not by elevating the Node application.
The current deployed Docker/Compose files and signed browser packages were
not supplied with the latest source snapshot. No production launcher, online
network policy, artifact execution pin, or host certification is claimed.

### Revised Phase 6 — Windows host diagnostics and lifecycle hardening (partial)

Windows fixture startup failure now terminates the root and verifies that the
entire Job Object is empty. An unsuccessful stop fences subsequent listener
checks; a later stop can retry using the original handles. Listener ownership
is still point-in-time evidence, not protected CDP connection binding.

The application uses one upload-platform policy for the HTTP admission,
spool and capabilities projection (`unifiedUploadPlatformBlocker`). Native
Windows uploads remain denied: POSIX mode bits cannot establish NTFS ACLs,
and the spool's directory synchronization has no certified Windows equivalent.

To inspect existing storage roots without modifying permissions, run the
following with the *actual native backend account*, from the backend root:

```powershell
powershell -NoProfile -File .\src\engine\browser\platform\native-supervisor\phase6-windows-storage-preflight.ps1 -SpoolRoot 'D:\YourPrivateSpool' -PackageRoot 'D:\YourPrivatePackageStore'
```

Substitute the actual configured, already existing absolute paths. The output
contains local paths and account SIDs; review/redact before sharing. This
script never creates directories, changes ACLs or enables installation. Its
root ACL checks are conservative diagnostics, not an effective-access audit
or evidence of protection against races. The ancestor ACL inventory requires
review. Do not use a successful diagnostic to waive the upload restriction.

On a dedicated native Windows test host, run `go test -v ./...` from this module.
The restricted-token fixture still requires the operator-provisioned ACL test
root and denied sentinel described above. Cross-compilation is not host
verification. Native Windows upload storage, durable recovery, runtime launch,
protected CDP, network policy and activation remain outstanding.
