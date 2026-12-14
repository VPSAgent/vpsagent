# Multi-VPS: one dashboard, independent servers

**Design proposal, not a shipped feature.** Start with one owner managing 2-50
small VPSs. Make the first release useful without granting one computer control
over the others: see health, compare real capacity, pick the safest server, and
open that server's own dashboard to deploy. Add tightly scoped remote requests
only after read-only fleet management is proven.

```mermaid
flowchart TB
    Owner["You (Web Browser)"]
    AI["Your AI Agent (Scoped MCP)"]

    subgraph Hub["Hub VPS (Ordinary VPSAgent + Servers View)"]
        HubUI["Dashboard + Fleet Overview"]
        HubDB[("Local SQLite + Latest Member Summaries")]
        HubSock{{"Local Unix Socket -> Runtime Bridge"}}
    end

    subgraph M1["Member VPS #1 (e.g. Paris)"]
        M1Core["VPSAgent Core (Local Auth, Approvals & Admission)"]
        M1Sock{{"Local Unix Socket -> Runtime Bridge"}}
        M1Apps["Locked Apartments (Direct HTTPS Traffic)"]
    end

    subgraph M2["Member VPS #2 (e.g. London)"]
        M2Core["VPSAgent Core (Local Auth, Approvals & Admission)"]
        M2Sock{{"Local Unix Socket -> Runtime Bridge"}}
        M2Apps["Locked Apartments (Direct HTTPS Traffic)"]
    end

    Owner -->|"HTTPS"| HubUI
    AI -->|"HTTPS + Scoped Grant"| HubUI
    HubUI <--> HubDB
    HubUI --> HubSock

    M1Core -->|"Outbound HTTPS :443 (Signed 30s Summary)"| HubUI
    M2Core -->|"Outbound HTTPS :443 (Signed 30s Summary)"| HubUI
    Owner -.->|"Direct Login (Open Server)"| M1Core
    Owner -.->|"Direct Login (Open Server)"| M2Core

    M1Core --> M1Sock --> M1Apps
    M2Core --> M2Sock --> M2Apps
```

## What the owner sees

Keep the current dashboard unchanged for a single installation. Opting into
**Servers** on one existing VPS makes it the overview server (the **hub**). It
can still run its own apps. Each additional VPS runs ordinary VPSAgent, not a
new privileged daemon. No separate management VPS, shared database, Kubernetes,
or Redis cluster is required.

1. **Add server.** Give it an owner-chosen name on the hub, for example
   `Paris - Production`. Confirm the connection in both signed-in dashboards
   using a matching short verification code. Sharing starts read-only.
2. **All servers.** Show each server's owner-assigned name, architecture
   (`amd64`/`arm64`), last contact, health/pressure badges, app count, available
   RAM/CPU/disk, and a separate **Room for new apps** estimate. Sort problems
   first. Never turn missing data into zero usage or a green check.
3. **Find room.** Enter app limits, optional databases, and any architecture
   requirement. Show the best fit and a plain-English reason for every excluded
   or stressed server. Example: "Paris fits cleanly. London needs 256 MiB more
   RAM. Berlin is using heavy disk swap. No recent update from Tokyo." A
   suggestion reserves nothing. Two servers with 400 MiB each cannot run one
   512 MiB app.
4. **Choose one server.** Keep its owner-assigned name and verified address
   visible through review, approval, progress and history. In the first release,
   **Open server** links to its owner-confirmed `https://` origin (with
   `rel="noopener noreferrer"`), where you sign in directly. No credentials,
   paths, or commands in the link. No changes from the All servers view.
5. **Pause placements** marks a server ineligible for new apps without stopping
   anything. **Disconnect** ends sharing immediately; it never deletes apps,
   volumes, domains or backups. Confirm the named server before disconnecting.

## Ownership and failure boundaries

| Lives on the hub | Stays on each VPS |
| --- | --- |
| Owner-assigned names, tags, confirmed dashboard origins, pairing identities and latest bounded summaries | Authoritative app records, app data, passwords, AI passes, Git access and backup credentials |
| Filtered server list and placement suggestions; later, request status and redacted history | Local login, 2FA, permissions, approvals, capacity reservations, deployment history and execution |
| Its own apps, governed by the same local rules as any other VPS | Its own Caddy routes, HTTPS certificates, Runtime Bridge, self-healing, restart recovery, alerts and backup schedules |

Use an immutable random `serverId`, never a hostname, display name or IP.
Identify an app across servers by `(serverId, slug)`. Scope every lookup,
cache key, approval, event and deployment link accordingly. `shop` in Paris
and `shop` in London are independent. Keep the existing local `apps.slug`
primary key and local API contracts. Switching servers clears stale selections,
pending forms and cached details; ignore late responses for the old selection.
If two servers share one backup bucket, give each its own storage prefix and
credentials restricted to that prefix. Never change existing backup paths or
infer restore targets from a matching app name.

Traffic goes directly to each app's own VPS, never through the hub. A hub
outage stops the overview and new remote requests, not app traffic, local
management, self-healing, restart recovery or backups. If a member disappears,
mark its state unknown. **Never retry on another VPS.** A disconnected database
may still be serving writes. Moving live data, changing DNS, purchasing servers,
automatic failover and multi-owner tenancy are outside this design.

## Connection, identity and security boundaries

- **Off by default; outbound-only from members.** One hub per member. A member
  initiates HTTPS to the owner-confirmed hub on port 443, using the hub's
  existing HTTPS entry point — preferably **Tailscale Serve (`*.ts.net`)** or
  another explicitly approved private endpoint where reachable. No inbound
  management port on a member, no SSH key collection, no remote Docker access,
  and no network listener on the Runtime Bridge. All host operations remain
  behind the local allowlisted Unix socket (`runtime.sock`).
- **Hardened one-time pairing.** Creating an invite, confirming a pairing,
  rotating keys, revoking a link, or toggling remote actions requires an active
  owner session with same-origin CSRF protection and step-up re-authentication
  (plus TOTP 2FA when enabled).
  - The hub generates a single-use random invite (>=128 bits of entropy), valid
    for five minutes. Store only its salted SHA-256 hash, consume atomically,
    and invalidate the invite permanently after 5 failed attempts. Enter it only
    in the member's signed-in dashboard — never in a URL, AI prompt, logs or
    history.
  - Each side generates a dedicated Ed25519 signing keypair for the link and
    exchanges fresh random nonces. The member proves possession of the invite
    with an HMAC bound to `(hubOrigin, memberServerId, memberPubKey, memberNonce)`
    rather than sending a reusable secret.
  - Both dashboards display the exact same short verification code (SAS, derived
    via SHA-256 over `"vpsagent-pair-v1"`, both `serverId`s, both public keys,
    `hubOrigin`, and both nonces). Both owners must confirm the code and the
    expected server name/origin before activation. Expire incomplete pairings
    automatically. No shared fleet password.
  - Support owner-initiated **link key rotation** (with a short overlap or
    explicit re-pair) so long-lived links never rely on unrotatable keys.
- **Strict destination and DNS-rebinding protection.** Only a local owner can
  configure the hub or dashboard `https://` origin. Validate TLS certificates
  and the exact origin; prohibit HTTP redirects, userinfo, loopback, cloud
  metadata (`169.254.169.254`, `100.100.100.200`), and unapproved internal IPs
  at connection time using `resolveAndValidateHttpTarget`. **Pin the validated
  resolved IP for the TLS socket** while keeping hostname SNI and certificate
  verification to prevent DNS-rebinding attacks. Allow an owner-approved
  Tailscale `*.ts.net` (`100.64.0.0/10`) origin as a private transport without
  weakening general SSRF rules. Never follow a URL supplied by a report or an AI.
- **Signed, replay-proof, clone-detecting exchanges.** Sign every request and
  response with Ed25519 over a versioned canonical envelope containing both
  `serverId`s, `pairingGeneration`, direction, operation, monotonic `seq`,
  `instanceBootNonce` (fresh per boot/process + host `boot_id`), `prevAckHash`,
  expiry timestamp, and SHA-256 body digest.
  - Persist monotonic counters across restarts. Reject wrong keys, unsupported
    versions, and excessive clock skew (>60 seconds).
  - **Clone / snapshot split-brain detection:** On each accepted report, the hub
    returns a fresh signed `nextAckToken` (cached for 1 step for idempotent
    network retries of the identical `bootNonce`, `seq`, and `bodyDigest`). If a
    cloned VPS snapshot comes online with the same key and sends a different
    `bootNonce` or conflicting payload against an already-consumed `prevAckHash`
    or `seq`, the hub **immediately quarantines the link**, blocks updates and
    proposals, and alerts the owner to verify and re-pair.
- **Zero-leak backup exclusion (matching `runtime-bridge.py`).** Because
  `create_core_backup` copies the entire `registry.db` via `sqlite3.backup()`,
  **never store fleet link private keys inside `registry.db`**. Store each
  link's encrypted private key in a dedicated `0600` file (e.g.
  `/var/lib/vpsagent/data/fleet-link.key`) explicitly excluded by
  `_is_backup_excluded_filename` in `runtime-bridge.py`, **and** scrub fleet
  link/pairing state from the staged `registry.db` copy inside
  `create_core_backup` as defense in depth. A restored backup starts cleanly in
  `re-pair required` state rather than authenticating with stale credentials.
- **Owner-local labels and zero free-text from members (anti-spoofing &
  anti-prompt-injection).** Display names, environment tags, and dashboard
  origins are **hub-owner-local only** and can never be overwritten by a member
  report. Member summaries contain **only numbers, booleans, timestamps, and
  closed enum codes** — zero arbitrary strings (no hostnames, app names, repo
  URLs, error text, or logs). The hub maps enum codes to static plain-English
  text. This eliminates UI spoofing, XSS, and indirect prompt injection into an
  AI agent reading fleet status.
- **Local revocation on either end.** Either side can revoke locally at any
  time, invalidating the pairing generation and pending work while keeping
  redacted audit history. No automatic trust after key changes.

A compromised member can lie only about **its own bounded numeric/enum summary**
(its identity is derived strictly from the verified link). A compromised hub
can mislead the overview, but gets no member login, runtime credential, secret,
or unilateral right to execute any change. The hub's **own** local apps retain
the normal single-server trust boundary. Pairing is not single sign-on.

## Cheap, bounded monitoring

Reuse the 30-second lightweight host sampler in `apps/api/src/telemetry.ts`.
Keep detailed history locally. Send one summary per interval with small random
timing jitter, at most one request in flight per link. Include sample age,
server capabilities (including normalized CPU architecture `amd64`/`arm64`),
operational state (active, paused, rebooting/recovering, self-updating, heavy
work active), aggregate counts, limits, commitments, current resource readings,
inode availability, and host pressure signals. The hub's own row uses the same
schema.

Build the summary from the sampler's original host readings (`runtime-bridge.py`),
not downsampled chart points. Keep `memoryAvailableMb`, `disk.freeGb`, filesystem
device identity (`st_dev`), free/total inodes, measured `cpuUsagePercent`,
`cpuBreakdown.stealPercent`, `cpuBreakdown.iowaitPercent`, `swapUsedMb`,
`swapUsagePercent`, and Linux PSI pressure (`pressure.{cpu,memory,io}`) locally.
Total minus used disk can include filesystem-reserved blocks; always use
`free` space available to unprivileged writes. A load average is not measured
CPU utilization. Until a full minute of valid CPU readings is available, show
**Needs local review**.

| Proposed default | Behavior |
| --- | --- |
| 4 KiB maximum payload, strict schema | Enforce the 4 KiB limit before JSON parsing. Validate `serverId` lookup, active link state, and ±60s timestamp **before** verifying the Ed25519 signature to protect hub CPU from unauthenticated floods. |
| Per-link + global rate limits | Cap member reports and pairing attempts per link and globally; cap fleet size at 50 members by default. Return `503` + `Retry-After` on overload so members back off with jitter (preventing thundering-herd reconnects). |
| 90 seconds without a fresh sample | Show **Stale** and last good values with their age. Exclude from placement. |
| 5 minutes without contact | Show **Offline**. A live link with broken sampling stays **Metrics unavailable**. |
| 5-second network timeout | Back off exponentially with random jitter up to 5 minutes; send only the newest sample on recovery, never a backlog. |

Use hub receipt time **and** the age of the actual measurement. Re-sending an
old sample cannot refresh it. Treat saved summaries as stale on hub restart
until a new authenticated report arrives. Keep only the latest row per member
in SQLite (UPSERT); record state transitions (not every heartbeat) in a
bounded, auto-pruned fleet audit log. Serve every dashboard refresh from this
cache, with no network fan-out or extra Docker calls. At 50 reporting members
the steady-state budget is about 1.7 reports/second and under 6.7 KiB/second of
summary payload, excluding transport overhead. This is a design target, not a
measured benchmark.

## Deciding what fits

**A server must pass every hard gate.** Exclude paused, quarantined, stale,
offline, rebooting/recovering (`RestartRecovery`), self-updating, incompatible,
or unauthorized servers first. Use the resolved Compose limits, not just the
main app or its current usage. Today the default app is 0.5 CPU and 512 MiB;
Postgres adds 0.5 CPU and 256 MiB, Redis adds 0.25 CPU and 128 MiB. Templates
(such as T3 at 2 CPU / 4,096 MiB) can override defaults. Validate
`shmSizeMb <= memoryLimitMb` (under cgroups v2, `/dev/shm` tmpfs counts inside
`mem_limit`, so reject invalid specs without double-counting). Use integer
millicores (`mCPU`, 1 core = 1,000) and MiB, round requests and reserves **up**
and available resources **down**. Never count swap as RAM.

Proposed conservative starting policy for opted-in placement:

| Check | Hard gate / Admission rule |
| --- | --- |
| **Architecture** | If the app specifies an image architecture (`amd64`/`arm64`), it must match the server's normalized `platform`. Unknown architecture -> **Needs local review**. |
| **RAM** | Keep the larger of 256 MiB or 20% for the system. Check **both** committed limits and actual `memoryAvailableMb`. |
| **CPU** | Keep 10% of cores free from commitments **and** live utilization. Defer new placements if 1-minute average CPU utilization >= 90%. |
| **Host pressure** | Defer new placements if the server is actively thrashing or throttled: swap >= 50% (or >= 1,024 MiB used), CPU steal >= 25%, Linux memory PSI `fullAvg60 >= 10%` or `someAvg60 >= 20%`, or disk I/O PSI `someAvg60 >= 30%`. |
| **Disk & inodes** | Per affected filesystem: leave the larger of 2 GiB or 15% free bytes **and** the larger of 25,000 or 10% free inodes after pending writes and estimated peak growth (image extraction, rollback image retention, temporary data). |
| **Heavy work** | At most one build, restore, or scheduled backup staging job at a time per VPS. Different servers work independently. |

```text
ramReserve    = max(256, ceil(totalRam * 0.20))
ramRoom       = max(0, min(totalRam - ramReserve - committedRam,
                           availableRam - ramReserve) - pendingRam)

cpuReserve    = ceil(totalMcpu * 0.10)
liveFreeMcpu  = floor(totalMcpu * (100 - avgCpu1mPct) / 100)
cpuRoom       = max(0, min(totalMcpu - cpuReserve - committedMcpu,
                           liveFreeMcpu - cpuReserve) - pendingMcpu)

diskFloor(fs) = max(2048, ceil(totalDisk(fs) * 0.15))
diskRoom(fs)  = max(0, freeDisk(fs) - diskFloor(fs) - pendingDiskGrowth(fs))

inodeFloor(fs) = max(25000, ceil(totalInodes(fs) * 0.10))
inodeRoom(fs)  = max(0, freeInodes(fs) - inodeFloor(fs) - pendingInodes(fs))
```

Why both terms in RAM and CPU? The `total - reserve - committed` term prevents
overbooking stopped or idle apps; the `available / liveFree - reserve` term
catches unmanaged host processes, kernel overhead, and hub self-overhead
without double-counting managed apps (a managed app capped at `committedMcpu`
cannot exceed `committedMcpu` of host CPU).

`committed` counts all existing managed services — including stopped apps that
may restart, failed (`error`) apps whose containers/data still exist, companion
databases, and active previews (until `PreviewExpirySweeper` confirms removal).
`pending` counts additional approved work not already in those commitments.
Never subtract running limits from live free RAM again. For an update or
preview promotion, count the extra peak above the existing reservation,
including overlap if both versions run together and rollback image storage on
disk. Convert pending to committed atomically. Do not release an old commitment
until the old workload is confirmed gone.

**Worked examples (exact integer math):**
- *Normal fit:* A 2-core (2,000 mCPU), 2,048 MiB VPS at 15% average CPU with
  1,200 MiB available, 512 MiB and 500 mCPU committed, and no pending work has:
  - `ramRoom = min(2048 - 410 - 512, 1200 - 410) = 790 MiB`
  - `liveFreeMcpu = floor(2000 * 0.85) = 1700 mCPU`
  - `cpuRoom = min(2000 - 200 - 500, 1700 - 200) = 1300 mCPU` (1.3 CPU)
  - The default app plus Postgres (768 MiB, 1,000 mCPU) **fits** if disk,
    inodes, architecture, and pressure pass. Adding Redis makes it 896 MiB, so
    it **does not fit**. A 1-core VPS (max 900 mCPU room) cannot take that
    1,000 mCPU request under this policy.
- *Unmanaged CPU hog:* That same 2-core VPS with **0** committed VPSAgent apps
  but an unmanaged task using 75% CPU has `liveFreeMcpu = 500 mCPU` and
  `cpuRoom = 300 mCPU`, safely rejecting a 500 mCPU app.
- Do not silently shrink limits or stop existing apps to make room.

**Deterministic two-tier ranking:** For each server that passes every hard gate
and fits all requested resources:
1. Compute the remaining fraction for RAM, CPU, and each affected disk:
   `(room - request) / (total - reserve)`. Reject any nonpositive denominator.
   The server's `bottleneckFraction` is the **smallest** remaining fraction
   across all resources (avoiding pushing any one resource near its cliff).
2. Classify pressure tier: **Tier 0 (quiet)** vs **Tier 1 (moderate pressure
   warning)** if any warning threshold is active (`swapUsagePercent >= 25%` or
   `swapUsedMb >= 512`, `stealPercent >= 10%`, `iowaitPercent >= 15%`, or
   memory/IO PSI `someAvg60 >= 10%`).
3. Sort by `(pressureTier ASC, bottleneckFraction DESC, serverId ASC)`. Quiet
   servers always outrank stressed servers; stressed servers still appear with
   plain-English warnings if no quiet server fits. Show the limiting resource.

Unknown limits, missing samples, unknown architecture, or unverified disk/build
requirements mean **Needs local review**, not "fits". The current bridge
reports one disk mount; use it only when it covers all affected paths. Group
Docker (`/var/lib/docker`), app data (`/var/lib/vpsagent/apps`), backup
staging, and `/tmp` by underlying filesystem (`st_dev`) locally. Sum their peak
growth and apply the byte and inode safety floors once per filesystem. For
example, if 3 GiB remains above the floor, a 2 GiB image and 2 GiB of scratch
space on that same disk do not fit. Never offset a shortage with space on a
different disk. A disk estimate is not a quota: monitor growth and alert
locally. Keep Git builds out of remote placement until peak CPU, RAM, and
scratch use can be bounded.

### Preventing two deployments from claiming the same room

The hub suggests; **the target decides**. For servers opting into enforced
admission, route every capacity-increasing path through the same local check:
dashboard, local AI, approvals, webhooks, previews, rebuilds, restores,
scheduled backup staging, and future fleet requests. Preserve local
self-healing and restart recovery within already committed limits.

1. After authorization and any approval, resolve the exact plan. Take the
   existing slug lock, note the server's `capacityRevision`, then read fresh
   local stats. Reject stale or missing data.
2. In a short SQLite `BEGIN IMMEDIATE` transaction, recheck plan revision,
   placement/reboot state, commitments, outstanding holds, heavy-work lock, and
   the operation ID. Increment `capacityRevision` on every change to holds or
   commitments. If it changed during sampling, roll back, release the lock and
   retry once from step 1, then defer if still busy (otherwise a job could
   release its disk hold while the next job still sees free space measured
   before those writes). Record the hold and operation together or reject with
   the limiting resource. Never hold the transaction across a network, Docker,
   or build operation.
3. Recheck authorization, local pressure, and the start deadline immediately
   before starting. Expire unstarted holds after 60 seconds using a conditional
   state transition. A worker that lost its hold cannot start. Bind running
   work to the local deployment ID before handing off to the executor.
4. After success, settle the hold against actual app records. After failure,
   verify cleanup before releasing it. On crash, timeout, or uncertain outcome,
   retain the hold and reconcile with local deployment and runtime state on
   startup. Block conflicting work until resolved; never blindly replay it.

## Later: requests from the hub or an external AI

Do not ship remote changes with monitoring. A separate, optional second release
starts with **restart one existing app**, not arbitrary commands.

- **Member-side kill switch (OFF by default).** Remote proposals are disabled
  on every member by default (`allowRemoteProposals = false`), completely
  independent of read-only telemetry sharing. When opted in, a member can
  optionally restrict remote proposals to an explicit per-app allowlist, and
  can never allow remote proposals against `vpsagent-core`, Caddy, or host
  services.
- **Strict AI grant isolation.** Keep existing `/mcp` passes strictly local,
  including `host-admin` passes. Introduce separate, expiring fleet grants for
  explicit servers and operations, with explicit `(serverId, slug)` pairs for
  restart. A new member inherits no grants. Server-wide metrics require a
  server-read grant; an app grant alone cannot reveal other apps, counts,
  history or placement suggestions. Filter before counting or ranking.
- **Explicit targeting only.** Require `serverId` on every targeted call. Never
  infer it from a slug, the last dashboard selection, or an offline
  replacement. Check permissions on creation, status reads, and dispatch. Never
  forward a visitor pass.
- **Anti-spam queue bounds & approval-fatigue protection.** Keep at most one
  open request per app and ten per server. Expire unstarted proposals after ten
  minutes. A member collects at most one proposal per authenticated exchange. A
  full queue rejects new requests, never evicts old ones. Enforce a per-hub
  proposal rate limit (e.g. max 5 proposals/hour) with exponential cooldown
  after consecutive rejections, plus a one-click **Pause remote requests** /
  **Revoke hub** control directly on the member's Approvals screen.
- **Unmistakable local approval.** No unattended execution. Display the target
  app, exact action, app revision, expiry, and verified hub name in **that
  member's** approvals, clearly marking any hub-claimed initiator label as
  **unverified by this server**. Bind approval to the immutable request digest.
  Changed inputs, missing approval, revoked pairing, or unavailable hub stop a
  new start.
- **Fresh confirmation & idempotent execution.** After approval, obtain a
  fresh, single-use confirmation from the hub bound to this request and a
  member challenge, valid for at most 15 seconds. The hub rechecks the grant
  before issuing it. Recheck local policy and app revision. Atomically claim
  `(pairingGeneration, operationId)` locally. Duplicate delivery returns
  existing status; the same ID with different input is rejected. Use the
  existing executor, not a general remote API proxy.
- **Auditable lifecycle.** Track `requested -> awaiting approval -> running ->
  succeeded/failed`, plus `rejected`, `expired`, `cancelled` before start and
  `unknown` after lost contact. Persist status before acknowledging. Return
  only redacted closed-enum status and a correlation ID. Reconcile on
  reconnect. Local revocation blocks new starts immediately. Hub revocation
  blocks new confirmations; an in-flight confirmation may still be used until
  expiry. Neither undoes an already running action.

Never relay host administration, files, shell access, environment values,
backup downloads, server reboots, or arbitrary bridge methods. A later
deployment proposal needs a separate security review for immutable
image/source, target-local credential references, verified domain ownership,
capacity, and rollback. Do not route public traffic or copy secrets to make
placement work.

## What can go wrong (failure & threat matrix)

| Scenario | What VPSAgent does | What stays safe |
| --- | --- | --- |
| **Hub goes offline** | Members back off with jitter (up to 5m) and keep newest state only. | All apps, traffic, local logins, self-healing, restart recovery, and scheduled backups continue uninterrupted. |
| **Member goes offline** | Marked **Stale** at 90s, **Offline** at 5m; excluded from placement. Never retried on another VPS. | No split-brain database writes or accidental duplicate apps. |
| **VPS snapshot is cloned** | Forked `prevAckHash` + new `bootNonce` detected on hub; link is immediately **Quarantined** and owner alerted. | No silent metric oscillation between two machines; no remote proposals accepted until re-paired. |
| **Core backup is restored on a new VPS** | Fleet private key was excluded from the backup and link tables scrubbed; restored node requires re-pairing. | Backup archive never leaks fleet signing keys; restored node cannot impersonate the original server. |
| **Member VPS is compromised** | Member can only update its own bounded numeric/enum summary; no free text, no label/URL changes, no access to other servers. | Hub, other servers, AI agent context (no prompt injection), and owner's dashboard links stay protected. |
| **Hub VPS is compromised** | Cannot log into members or run changes; Phase 2 proposals stay off by default, rate-limited, clearly attributed, and require member-local approval. | Member apps, secrets, databases, and host Runtime Bridges remain under each member's local control. |
| **Two deploys target the last slot at once** | Target serializes admission inside a short `BEGIN IMMEDIATE` transaction with `capacityRevision` check; one gets the hold, the other defers cleanly. | No double-booking of RAM, CPU, or shared disk space. |
| **Server is thrashing swap, out of inodes, or noisy-neighbor throttled** | Hard pressure/inode gates exclude it from placement; moderate warnings rank quiet servers first. | New apps are steered away from servers about to OOM or fail writes. |

## Implementation plan

Use one row per pull request, in order. The first four deliver the read-only
release; the rest are separately gated. All database changes are additive.

| PR | Scope | Acceptance test |
| --- | --- | --- |
| 1 | Shared capacity model, pressure/inode/arch gates, and two-tier deterministic ranking only | Test both worked examples (normal fit & unmanaged CPU hog), exact boundaries, `shmSizeMb` validation, stopped/failed apps, companions, swap/steal/PSI/inode/arch exclusions, moderate pressure tier ordering, missing readings, conflicting mounts, and ties. |
| 2 | Local read-only capacity summary from existing telemetry and registry | Compare with generated Compose limits. Verify reserved disk blocks, free inodes, normalized architecture, `RestartRecovery` busy state, and missing CPU readings. No additional periodic Docker process or change to local deploys. |
| 3 | Opt-in link identity, hardened pairing, signed closed-enum reports, backup key exclusion, clone quarantine, and bounded hub storage | Two isolated stores pair (with SAS & 5-attempt invite lockout), exchange, rotate keys, and revoke. Verify `create_core_backup` excludes link keys and scrubs link state. Verify expired invites, replay, cloned `bootNonce`/forked acks, DNS-rebinding/SSRF targets, oversized pre-auth payloads, free-text injection, and invalid reports are rejected/quarantined. |
| 4 | Owner-only Servers view, step-up pairing controls, and placement suggestions | Same slug on two servers, owner-local labels, `noopener` verified links, stale/offline/quarantined states, pressure badges, reconnect, switching, and disconnect work on desktop and mobile. Simulate 50 reporters; opening more dashboards generates no member traffic. |
| 5 | Target-local admission, scheduled-backup/heavy-work coordination, and crash reconciliation, opt-in | Race different slugs for one slot across local entry points. Only one starts. Settle a disk hold during sampling and verify a fresh retry. Crash before and after dispatch; prove holds settle without duplicate starts. |
| 6 | Fleet read grants and filtered AI discovery | Existing passes discover no members. App-only grants reveal no server totals. Zero member free text enters MCP responses. Revocation and expiry take effect on the next request. |
| 7 | Member-opt-in, locally approved restart proposals and correlated status | Test default-off kill switch, per-app allowlist, hub proposal rate-limit/rejection cooldown, unverified-initiator banner, rejection, grant expiry, duplicate delivery, changed app revision, lost acknowledgement, and hub loss. No other action can be dispatched. |

**Release gate:** With the hub stopped, verify a real app still serves traffic,
local sign-in and recovery work, and backup schedules continue. Verify a core
backup archive contains no fleet private keys or active link tokens. To roll
back sharing without touching workloads or rewriting the registry, revoke the
hub link on each member and revoke paired members individually on the hub (hub
mode stays enabled when empty, with zero paired members). Stop accepting new
proposals first; reconcile any running jobs and holds before disabling
admission. Retain local history.

### Ready-to-use brief for PR 1

**Goal:** Given a proposed app and server snapshots, return a reproducible
shortlist with structured closed-enum reasons and plain-English explanations for
every excluded, stressed, or uncertain server.

**Requirements & acceptance criteria:** Implement pure typed functions in
`packages/shared/src` using the dual-bound RAM/CPU formulas, disk/inode/arch
checks, pressure gates, two-tier ranking, and worked examples above. Accept
already authorized inputs. Validate units, ranges, and `shmSizeMb <= memoryLimitMb`,
account for resolved companion limits (including templates and stopped/failed
apps), and return structured enum reason codes, limiting resource, pressure
tier, and remaining capacity. Cover all PR 1 acceptance cases with unit tests,
including unmanaged CPU hogs and no fit across multiple small servers.

**Constraints & do-not-touch boundaries:** No network, dependencies, UI,
database migrations, permission changes, or edits to the runtime, deployment
behavior, or existing Compose defaults. Do not read secrets.

**Execution protocol:** Inspect the shared types, Compose generation, and
tests; state a short plan before editing. Implement only PR 1. Run build,
typecheck, and tests and report any gaps. Do not deploy.
