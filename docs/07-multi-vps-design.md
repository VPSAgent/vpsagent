# Several servers, one dashboard

One server is the **main server**. It has the dashboard, the approvals list, the
AI passes and the alerts. Every other server is a **managed server**: it runs
your apps and takes instructions from the main server. You never sign in to a
managed server in normal use.

```mermaid
flowchart LR
    You["You"] -->|HTTPS| Main
    AI["Your AI"] -->|"/mcp + visitor pass"| Main
    subgraph Main["Main server"]
        UI["Dashboard, approvals, passes, alerts"]
        Hub["Relay hub"]
    end
    subgraph London["Managed server (London)"]
        Agent["Relay client -> VPSAgent core"] --> Bridge{{"Runtime Bridge (local socket)"}} --> Apps["Apps"]
    end
    Agent -->|"outbound HTTPS only, signed"| Hub
    Visitors["App visitors"] -->|HTTPS| Apps
```

## What changed, and the trade-off

Until version 0.1.0 every server kept its own dashboard and approvals, and the
overview server could not control the others. That was safer if the overview
server was hacked, but meant one login and one approvals list per server.

**The main server now controls every managed server. If someone takes over the
main server, they can change apps on all of them.** Protect it: use two-step
login and, where possible, private Tailscale access. These limits remain:

- A managed server can never control the main server or another managed server.
- It opens no management port. All connections are outbound to the main server.
- Host administration stays off per server unless enabled over SSH on it. Once it
  is on, the main server can use it too.
- The relay accepts only a fixed list of dashboard actions
  (`apps/api/src/relay-policy.ts`). It cannot change the managed server's own
  password, 2FA, passes, link, dashboard address or Tailscale setup, or turn on
  host administration. Backup downloads are not carried either.
- Existing links made before this version stay **watch only** until the owner
  switches management on from that server's own dashboard.
- Apps keep running, serving visitors, healing and backing up if the main server
  is down.
- Leaving is always possible locally: SSH in, open the setup link, disconnect. The
  main server then shows the server as watch only or not reachable until it is
  disconnected there too.

## Words used in code

| Code | Screen |
| --- | --- |
| `hub` | main server |
| `member` | managed server |
| `relay` | (not shown) connection used to pass requests |
| `serverId` | (not shown) random permanent id; the main server itself is the literal `"main"` in the public API |

## Joining

1. **Add server** on the main server. Owner types a name and confirms
   their password (and 2FA). Hub mode turns on by itself using the dashboard's
   active HTTPS address. Without HTTPS, explain that it is needed first.
2. The dashboard shows one command, valid once, for 60 minutes:
   `curl -fsSL .../install.sh | sudo bash -s -- --join vpsjoin_...`
   (`--tailscale` is added when the main address is `*.ts.net`).
3. The installer sets up the server and calls its own loopback listener,
   `POST http://127.0.0.1:3002/api/setup/join`. It prints a short check code.
4. The dashboard asks "Does London show the same code?" The owner clicks **Codes
   match**. The join code alone never adds a server.
5. The installer waits up to 20 minutes for this. Then it checks that the main
   server really answers over the link (`GET /api/setup/link`) and finishes.

The installer may stop at any time after step 3. The server itself then keeps
asking the main server, every 15 seconds at most, also after a restart, until 60
minutes after the join started (`auto_confirm_until`). So the owner can still
click **Codes match**, and running the same command again shows the same check
code. Joins started from a server's own dashboard are never finished this way.

Everything except the command survives a reload, because the state is on the main
server and not in the browser. `GET /api/fleet/status` lists the requests, and the
dashboard shows them under **Servers** and at `#add-server/<inviteId>`. The id is not
secret: without the code it adds nothing. The code itself is stored only as a salted
hash, so it cannot be shown again, and it is never put in browser storage. Instead the
owner makes a new one with password and 2FA: `POST /api/fleet/join-codes` with
`replaces` deletes the old request. That is refused once a server has answered
(`invite_in_use`), so a waiting check code is never pushed out.

On a server that joins from its own dashboard, the waiting link has `joinExpiresAt`.
After that it leaves the menu. Its page still offers **Confirm and connect**, because
the codes may have been confirmed in time. If the main server answers
`invite_expired`, the waiting link is removed there.

Nothing stored on the server changes until the main server has accepted a code. A
failed attempt leaves a waiting or working link as it was.

`--join` cannot be combined with `--domain`, and is refused on a server that
already has a password, or that is managed by another main server which still
answers. If that one does not answer for a minute, the installer says so and
joins the new one (`replaceLostLink`).

An existing VPSAgent server joins by pasting the same `vpsjoin_` code into its
own dashboard (password + 2FA required there, with the trade-off spelled out).
After **Codes match** on the main server, the owner clicks **Confirm and
connect** there. A server that manages others cannot join.

A join is refused when the server id already belongs to a connected or paused
server: disconnect that one first. If it belongs to a disconnected or blocked
(quarantined) server, the waiting invite in `GET /api/fleet/status` carries its
old name in `replacesServer`, so the dashboard can warn. The same id can now be
another machine, so after the owner confirms, the server is taken off every AI
pass that lists chosen servers, and the audit log says so. Passes for all
servers cover it, like any server that is added.

The link stores the main server's address from the join code. It is not updated
when the main server gets another address: those servers must join again.
Disconnect them on the main server first if it still lists them.

`vpsjoin_` + base64url(JSON `{v:1,o:<https origin>,i:<inviteId>,c:<inviteCode>}`).

## Relay protocol (`packages/shared/src/relay.ts`)

- The managed server opens a session (`relay-open`), then always keeps one
  `relay-poll` waiting on the main server (held up to 25 s). Requests come back
  in the poll response; the member immediately polls again, runs them (at most 8
  at once) and posts each result to `relay-respond`. Alerts and "something
  changed" hints go to `relay-event`.
- Every member message is Ed25519-signed with the link key over
  `{v, hubServerId, memberServerId, pairingGeneration, sessionId, op, nonce,
  issuedAtMs, bodyDigest}`. The hub rejects a skew over 60 s and any repeated
  nonce. Every hub answer is signed over the same ids plus the digest of the
  request it answers, so it cannot be replayed or moved to another server.
- One live session per member; a new one replaces the old. Requests that were not
  sent yet move to the new session. Revoked, quarantined
  or re-paired links lose their session at once.
- Requests carry an id and a deadline. The member remembers recent ids and never
  runs one twice. Each request is checked by itself: one it cannot read is
  answered with 400 and the others still run. **The hub never retries a change.** If the connection drops
  after a change was sent, the owner sees "may or may not have finished".
- A `relay-respond` body is one line of JSON (`{id, status, contentType}`)
  followed by the answer as it is, so the hub never parses the answer there.
- Limits: 1 MiB request, 1.9 MB response (Caddy on the main server refuses
  bodies over 2 MB), 32 waiting requests per server. Of
  those at most 16 are AI tool calls, and 8 for one pass. The managed server runs
  at most 5 AI calls in its 8 places. `wait_for_approval` takes no place, because
  it only waits. So the owner always gets through.
- Live logs are not a stream. The page asks again and again what is new since a
  cursor. The main server passes on at most 3 of these questions at once and 120
  a minute per server, so open log pages leave room for everything else.
- Agent screens do not fit into question and answer, so they get their own
  connection. The hub creates a random ticket (32 bytes, 20 s, one use, bound to
  the member) and sends `POST /api/apps/:slug/screens/:id/call-back` over the
  relay. The member opens a WebSocket to `/api/fleet/ingress/relay-screen` with
  a signed envelope (op `relay_screen`, body = the ticket) and checks the hub's
  signed answer. The hub then only joins it to the owner's browser; the member
  filters input and gives control. After the signed start, frames are protected
  by TLS only. At most 12 of these views are open on a main server, and 8 per
  managed server. They end when the owner signs out or the link ends.
- The list of valid passes (`sync-passes`) ignores these limits and is applied
  the moment it arrives. AI calls still waiting for a pass that is not listed
  are answered with `pass_inactive`. The hub repeats the list until the server
  confirms it or disconnects. A waiting AI call from a lost session never runs.
- A body over 16 KB counts as a large upload: at most 2 at a time per server, in
  24 MiB of room shared by all servers. A second one may only use the first half
  of it. Smaller messages do not use the shared room. An upload ends after 30 s,
  or at once when the server is disconnected.
- "Busy" answers (408, 429, 5xx) and network failures keep the session; the
  member tries again. Only a refused session or link opens a new one.
- The existing 30-second signed capacity report is unchanged.

**On the member**, a request is run in-process through the normal Hono app with
an unforgeable principal passed as the `env` argument of `app.fetch` (never a
header or cookie). A default-deny list of method + path decides what is allowed.

## API on the main server

| Route | Use |
| --- | --- |
| `ANY /api/servers/:serverId/<rest>` | Owner only. Runs `/api/<rest>` on that managed server |
| `GET /api/servers/:serverId/apps/:slug/screens/:id/live` | Owner only, WebSocket. An agent's screen on that server |
| `GET /api/fleet/servers` | All servers with connection state and capacity |
| `GET /api/fleet/apps` | Apps on all servers |
| `GET /api/fleet/approvals` | One approvals list for all servers |
| `POST /api/fleet/join-codes`, `POST /api/fleet/invites/:id/confirm` | Add server |
| `POST /api/fleet/members/:serverId/git-credentials` | Copy a saved GitHub access to that server |
| `POST /api/webhooks/servers/:serverId/github/:slug` | Public. Passes a GitHub push on; the managed server checks its signature |

The full list is in [Operations and API](06-api-and-operations.md#several-servers).

Aggregate rows carry `serverId` and `serverName`. Aggregate answers include
`servers: [{serverId, serverName, state, asOf}]`, where `state` is `ok`, `stale`
(last known data, server not reachable) or `unavailable` (no data). **Never hide
an unreachable server or show it as empty.** Answers are cached for a few
seconds and shared by all open tabs; a change hint clears the cache.

A managed server can be hacked, so the main server trusts nothing in these
lists. A list over 512 KB, or with one value of the wrong type or size, makes
that server `stale` or `unavailable`; unknown fields are dropped. The size is
checked before parsing, because hostile JSON can take 20 times its size in
memory. Other answers that are parsed have their own limits (AI tool answers
1 MB, errors when copying GitHub access 16 KB).

A password typed for a remote action is checked against the **main** server's
password and 2FA. It is never forwarded; the member receives "owner confirmed".

## Approvals

A request is stored on the server that will run it, together with the exact
payload and its SHA-256, so what you approve is exactly what runs. The main
server shows all of them in one list and is where you decide. Approving a
request on an offline server is refused, never queued.

Approval lists cut long commands, files and details (about 1.5 KB of command or
file, 2 KB of details). Such a row has `truncated: true`, ends with a note, and
its `executionReview.payloadSha256` is empty, whichever part was cut.
`GET /api/approvals/:id` gives the full request, also through
`/api/servers/:serverId/`. Approving a cut request needs the checksum from the full
one (`expectedPayloadSha256`). `reviewedInFull: true` is accepted only for a request
that has no checksum. Otherwise the answer is `full_review_required`.

## AI access

AI tools connect to the main server only.

- A pass has `serverAccess`: `"main"` (default, and all older passes), `"all"`,
  or a list of server ids. A pass locked to certain apps covers one server.
- For passes that cover more than the main server, every tool takes an optional
  `server` (name or id). It defaults to the only
  server the pass covers, else the main server. An unknown, ambiguous or
  forbidden server is an error. Never guess from an app name.
- `list_servers` and `find_room` replace the earlier `fleet_*` tools.
- For a remote call the main server checks the pass, then sends the pass's id,
  name, scope, app lock and expiry with the call. The member keeps a mirrored
  pass row that cannot be used to sign in, and applies its normal rules. A pass
  revoked on the main server stops at once: the main server checks it on every
  call and again before running an approval.

At most 1,000 passes can be active at once, because the full list of valid passes
is sent to managed servers and a cut list would revoke the rest.

When a managed server learns that its link was removed or must be repaired, it
ends all mirrored passes and their waiting requests.

An AI reads at most 256 KB of text from one answer of a managed server. The rest
is cut and the answer says so.

## Alerts

A managed server sends its alerts to the main server, which answers
`{"accepted": true|false}`. It accepts an alert it has sent, or one the owner has
switched off. Otherwise the managed server uses its own channel: when main has no
channel, could not send, or got more than 30 alerts from that server in 10
minutes. In the last case main sends one "more alerts were held back" message.

If main does not answer, the server tries again for about half a minute, long
enough for a restart. All attempts carry the same `eventId`, and main remembers
what it has sent across a restart, so an alert is not sent twice. Only if every
answer is lost can it arrive through both channels.

Alert text from a managed server is untrusted. Main puts it on one line and
breaks links and mentions; Discord and Slack markup is shown as plain text.

An alert that a server cannot be reached, or was blocked for safety, is tried
again every 5 minutes until it could be sent once.

Each server looks for its own early warnings (disk, memory, certificates, update,
restart) and sends them the same way. The switches of the main server decide. A
warning that main has passed on, or that is switched off there, counts as told
until its cause is gone, and this is kept across a restart. If nobody could take
it, the server tries again after half an hour. A main server from before these
warnings gets them as an alert about an app. A Runtime Bridge that does not
report a value yet neither starts nor ends a warning.

## Mixed versions

- **Main server updated first:** a 0.1.0 server keeps reporting. Remote restart
  requests are gone, so its questions about them get a signed "nothing to do".
  Older AI passes cover the main server only.
- **Managed server updated first:** it keeps reporting. If management is on, it
  tries to open a relay at least every 30 seconds until the main server is updated.

- **Going back to 0.1.0:** it does not know which servers a pass covers. The token
  hash of a pass that does not cover the main server is stored with a prefix, so
  0.1.0 refuses that pass. It also does not know about management. Management is
  tied to one pairing (`managed_pairing`), so a link made by 0.1.0 is watch only
  after the next update, also when it is to the same main server.

These cases are for the time of an update. Keep all servers on the same version.

## Failure table

| What happens | Result |
| --- | --- |
| Main server down | Apps, healing and backups go on. No remote changes or remote approvals until it is back |
| Managed server down | Shown as not reachable with last known data. Nothing is moved or retried |
| Connection lost during a change | Shown as "may or may not have finished", then refreshed on reconnect |
| Managed server hacked | It can lie about itself. It cannot reach the main server's data or other servers |
| Main server hacked | All managed servers' apps are at risk (see the trade-off) |
| Copied server image | Clone detection quarantines the link and closes the relay. Home shows "blocked for safety" and one alert is sent |
| Backup restored elsewhere | Link keys are not in backups; it must join again |
| Main server lost or rebuilt | Its keys are not in backups either; every managed server must join the new one |

## Not built

- Moving an app between servers, or choosing a new main server without joining
  again.
- Backup downloads from managed servers through the main dashboard.
