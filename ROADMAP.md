# VPSAgent Roadmap (Plain English)

**What we are building:** A safe, simple control panel for a cheap $5 cloud server. You install it once, connect your own AI (like Claude Code, Cursor, or Codex), and let your AI launch and manage real apps for you — without ever giving it full control of your server.

**Think of it like an apartment building:**
- **Your server** is the building.
- **Every app** lives in its own locked apartment (it cannot peek into other apps or break the building).
- **VPSAgent** is the building manager at the front desk.
- **Your AI** gets a visitor pass (look only, ask you first, or trusted auto-pass).

*Last reviewed: 22 December 2026, against the code after version 0.1.0.*

---

## How to read this page

- **Built so far** is what already works today.
- **Now**, **Next** and **Later** are what we plan to do, in that order. There are no dates on purpose. The order is the promise.
- Every planned item says **why** it matters and what **done** looks like, so any person or AI can pick it up.
- Sizes are rough: *small* is one short pull request (a reviewed batch of changes), *medium* is a few, *large* is a project of its own.
- When an item ships, tick its box. Re-read the whole page after every release.

| Stage | Theme | Items |
| :--- | :--- | :--- |
| **Now** | Lock in what is built | 1 to 6 (27 is done) |
| **Next** | Be dependable on a bad day | 7 to 16 |
| **Later** | Do more | 17 to 26 (28 is done) |

---

## Built so far *(Done)*

- [x] **Locked apartments and the trusted handyman.** Every app runs in its own locked apartment with limits on power and memory. A small helper on the server (the Runtime Bridge) does a short list of allowed jobs, so your AI never gets raw server access. Full server control stays switched off unless you turn it on yourself.
- [x] **The AI doorway.** One secure link and a visitor pass with five levels of trust. Passes can be limited to certain apps or expire on their own. Your AI gets up to 45 tools, and anything that needs your say waits in one **Approve / Reject** list.
- [x] **Launching apps.** From a GitHub link (public or private) or a ready-made image, with an optional private database, automatic `https://`, a fresh launch on every code push, one-click rollback, several web addresses per app (including "www" forwarding), temporary preview links, and a safe way to hand over passwords without pasting them into a chat.
- [x] **Looking after apps.** Live health, a Monitor page with 24 hours of history, a check-up tool for your AI, apps that restart themselves after a crash, and a safe "restart the whole server" that brings every app back.
- [x] **Protecting you.** Two-step login (2FA), passwords locked when saved and scrubbed from logs, instant alerts (Discord, Slack, Telegram or any web address you choose), and encrypted daily backups to your own storage with one-click restore.
- [x] **Staying current and private.** One-click updates with a download check, and private access through Tailscale with no domain name needed.
- [x] **One dashboard for all your servers.** Add a server with one command. After that, one dashboard, one approvals list, one AI connection and one place for alerts cover all of them. You can launch an app on any server. The honest trade-off: whoever controls the main server controls the apps on all of them. ([Design and safety rules](docs/07-multi-vps-design.md))
- [x] **T3 Code in one call.** A full T3 Code server as a ready-made app, updated from inside the T3 app. Agents there have more tools, and on servers with enough memory each can open its own private screen, which you can watch live and take over.

---

## Now: lock in what is built

We built a lot in four weeks. Before adding more, make sure nothing already built can quietly break or mislead.

- [ ] **1. Finish "checked backups".** *(Small. Built and merged in [pull request #35](https://github.com/VPSAgent/vpsagent/pull/35). Not in a release yet.)* After each backup, VPSAgent reads the saved copy back and confirms it matches before trusting it or removing older copies. Adds a **Check** button.
  - **Why:** A backup that cannot be read is worse than none, because you believe you are safe.
  - **Done when:** The pull request is merged and released.

- [ ] **2. Automatic checks on every change, and a lock on the main copy.** *(Small. The automatic checks are merged in [pull request #37](https://github.com/VPSAgent/vpsagent/pull/37). The lock on the main copy is a GitHub setting that the owner still has to switch on.)* GitHub runs all of the roughly 560 tests by itself every time the code changes, refuses a change that fails, and will not publish a release that fails.
  - **Why:** The tests now run by themselves, but nothing on GitHub stops a change from going straight into the main copy, and the main copy is what the one-line installer downloads. One bad change could reach servers with full control.
  - **Done when:** A change with a failing test cannot be merged. Nobody can change the main copy directly. A release cannot be published with failing tests. The handyman's and installer's own 125 tests run every time too (done).

- [ ] **3. Turn on GitHub's free safety switches.** *(Small.)* Secret scanning (spots a password saved by mistake and blocks it before it is uploaded), automatic update suggestions for the third-party parts VPSAgent is built from, and automatic tidying of finished branches. Then clear the six published security warnings in those parts.
  - **Why:** All of these switches are off today. Five of the six warnings are in a testing tool that never reaches a server, and the sixth is in a feature VPSAgent does not use, so the real risk is low. Clearing them is cheap, and a safety product should have a clean bill of health.
  - **Done when:** The switches are on, the dependency security check reports nothing, and update suggestions arrive by themselves every week.

- [ ] **4. Stop big apps from starting slowly.** *(Small.)* Every time an app starts, VPSAgent re-checks who owns every single file in the folders the app keeps.
  - **Why:** With a 24 GB folder this took about 3 minutes out of a 4 minute limit. A little more data and the app will fail to start.
  - **Done when:** Starting takes about the same time however big the folder is, and a test proves it.

- [x] **5. Bring the guides back in line with the product.** *(Medium.)*
  - **Why:** The AI tool list is complete and checked by a test, and the dashboard guide now covers every page, including two-step login (2FA), temporary preview links, self-restarting apps, several servers, and the built-in Docs page. People and AIs cannot use, or trust, what is not written down.
  - **Done when:** Every dashboard page and every AI tool is described. An automatic check fails if the tool list in the guides and the code ever disagree (done).

- [ ] **6. Small truth fixes.** *(Small.)* The AI doorway now reports its real version. The installer and a few other places still say "v2" and "4-tab". There are about 20 finished branches still on GitHub, and test files named after old pull request numbers.
  - **Why:** Small untruths add up to doubt, and they confuse the AIs that read them.
  - **Done when:** All of the above are corrected or removed.

- [x] **27. Make "Sign out" really sign you out.** *(Small. Do this before the next release.)*
  - **Why:** Signing out removed the sign-in from your browser, but a copy of it that someone else had kept working for up to 7 days. With live agent screens, that copy could also watch and use those screens.
  - **Done when:** After you sign out, that sign-in is refused everywhere in the dashboard, also after VPSAgent restarts. Your other devices stay signed in. A test proves it.

---

## Next: be dependable on a bad day

The theme: when something goes wrong (a dead server, a bad update, a full disk) you lose nothing, and you hear about it early.

- [ ] **7. Back up big apps.** *(Large.)*
  - **Why:** An app with more than roughly 100 to 200 MB of data cannot be backed up today, by download or on a schedule. A T3 Code server easily holds many gigabytes, and its `/workspace` folder is never included. The apps that hold the most work are the ones with no safety net.
  - **Done when:** A 20 GB app backs up to your storage and restores correctly, without filling the disk or slowing other apps. You can choose what is included, and you see the size before it runs.

- [ ] **8. Move to a new server in one sitting.** *(Large.)* Include the control panel's own records in the scheduled encrypted backup, add a "Restore from my backup storage" choice to a fresh install, and write a one-page recovery sheet that says what to keep somewhere safe.
  - **Why:** If a server dies today, app data is in your storage, but the control panel's own records (which apps exist, their settings, your AI passes) are only saved when you click a download button. A fresh VPSAgent cannot see the old backups in your storage, and there are no step-by-step instructions for putting a server backup back.
  - **Done when:** We wipe a test server, install fresh, type in the storage details and passphrase, and every app comes back. A robot repeats this before each release.

- [ ] **9. Practice restores automatically.** *(Medium.)* Every so often, restore the newest backup into a throwaway copy and check that it starts.
  - **Why:** Checked backups (item 1) prove the saved file is intact. They do not prove the app can start from it.
  - **Done when:** Each app shows the date of its last successful practice restore, and you get an alert when one fails.

- [ ] **10. A safer install and update chain.** *(Medium. Partly built: a new one-line install gets the latest release, and T3 Code is built from the release you run. Signing is still to do.)* Install the latest *release* by default. Sign every release, like a wax seal that proves who made it. Refuse an update that cannot be verified unless you say so. Build ready-made apps from the release you have installed.
  - **Why:** Updates are checked against a fingerprint stored right next to the download, which catches a broken download but not a tampered release. The small install script itself still comes from the main copy.
  - **Done when:** A tampered download is refused even when its fingerprint file "matches", and a fresh install lands on the latest release.

- [ ] **11. Safer database upgrades.** *(Medium.)*
  - **Why:** The control panel's database changes shape as features are added. Today there is no numbered record of which changes have been applied, and no automatic safety copy before an update.
  - **Done when:** Every update first saves a copy of the database and puts it back if the update fails. Each release is tested upgrading from every earlier release.

- [ ] **12. Speak the newest version of MCP.** *(Large.)* MCP is the standard language AI tools use to talk to servers.
  - **Why:** The standard had a big revision (dated 2026-07-28) that changes how an AI opens a conversation. VPSAgent speaks the three versions before it. Today's AI tools still accept those, but new tools will expect the new one, and the doorway is the product.
  - **Done when:** New and old AI tools both connect. This is checked with the standard's own test tool and with Claude Code, Cursor and Codex.

- [ ] **13. More systems, tested on real servers.** *(Medium. Partly built.)* VPSAgent now installs on Ubuntu 22.04, 24.04 and 26.04 and on Debian 12 and 13, on Intel/AMD and ARM chips. A robot installs it on a fresh virtual server of each one whenever the installer changes, and every Monday. It launches an app, downloads a backup, installs again, lets an app sleep and wake, and restarts the server.
  - **Why:** Many cheap servers come with Debian. Standard support for Ubuntu 22.04 ends in mid-2027. Systems and Docker change without us, so only a real install shows that it still works.
  - **Done when:** The robot also tests a one-click update and putting a backup back, and a release waits for it. The robot also tries Debian on ARM, and restarts ARM servers. Today it only installs on Ubuntu on ARM, and the rest was tried by hand. After that, decide about the Red Hat family (Rocky Linux, AlmaLinux, Fedora). It needs its own work, because its firewall and its built-in guard (SELinux) work differently.

- [ ] **14. Early-warning alerts.** *(Medium.)*
  - **Why:** Alerts today cover an AI waiting for approval, an app going down or recovering, a failed launch, a failed backup, sign-ins and repeated wrong passwords, and another of your servers going quiet. Nothing warns you before trouble: a disk filling up, a server short on memory for a long time, an `https://` certificate that failed to renew, an update waiting, Ubuntu needing a restart for security fixes, or a server blocked because it was copied (Home shows that, but no message is sent).
  - **Done when:** Each warning has its own on/off switch, says what to do in plain English, and does not repeat itself.

- [ ] **15. A lighter toolbox for your AI.** *(Small.)*
  - **Why:** Every AI is handed all 43 standard tools, an instruction sheet of about 28 KB, even a look-only pass that can use only about half of them, and even the full-server tools when full server control is switched off. That wastes the AI's attention and invites confusion.
  - **Done when:** Each pass only sees tools it can use, the instruction sheet is at least a third smaller, and the AI can see whether an update is waiting (it can already see VPSAgent's version).

- [ ] **16. Split the giant files.** *(Large. Do it bit by bit: whenever an item above touches one of these files, carve that part out first.)*
  - **Why:** The handyman, the one piece with full control of the server, is a single file of 13,500 lines. Three other files are over 4,000 lines each. The dashboard and the AI doorway are already split up. People and AIs both make more mistakes in huge files, and reviews miss more. There is also no automatic style-and-mistake checker.
  - **Done when:** No file is longer than about 1,500 lines, nothing behaves differently (the same tests pass before and after), the commands you type on the server stay the same, and a style checker runs with the automatic checks.

---

## Later: do more

Ideas, roughly in the order people are likely to need them. Pick by demand. None of these are promised.

- [ ] **17. Understand more kinds of apps.** Go, Rust, PHP, Ruby, Bun and Deno projects launch without extra setup (today: Dockerfile, Next.js, Vite, Node.js, Python and plain web pages). Private image stores, such as GitHub's, work too.
- [ ] **18. Everyday app conveniences.** Scheduled tasks, logs that stream live, updates without a blip of downtime, and a password in front of an app.
- [ ] **19. A small shelf of ready-made apps** beyond T3 Code. Only ones that fit the existing apartment: one app plus an optional Postgres or Redis.
- [ ] **20. Several servers, next steps.**
  - Test adding, updating, restarting and disconnecting on two real servers, once with a real domain and once with real Tailscale. So far this is only covered by automatic tests on one machine. **Do this before the next release.** Include the agent screens: watch one, take control and give it back, on a real phone and on a managed server.
  - Download backups of managed servers from the main dashboard. Today only recovery points work there.
  - Change the main server's web address without adding every server again, and replace a lost main server more easily.
  - Later, move an app from one server to another.
- [ ] **21. Easier, stronger sign-in.** Passkeys (fingerprint, face or a security key) for the dashboard, and a sign-in screen instead of a pasted pass for AI apps that need one.
- [ ] **22. Tighter apartments.** Stop apps from reaching the hosting company's internal information address, offer read-only apps, and cap how much disk each app may use.
- [ ] **23. Dashboard polish.** A light theme, more than 24 hours of history, a check that it works with screen readers and keyboards, and a robot that clicks through every page before each release.
- [ ] **24. More sources and databases.** GitLab, Gitea and Bitbucket alongside GitHub. MySQL or MariaDB alongside Postgres and Redis.
- [ ] **25. A report card for AI-friendliness.** A fixed set of everyday jobs ("launch this project", "find out why this app is down") run by real AI tools against a test server, so we can measure whether a change makes VPSAgent easier or harder for an AI to use.
- [ ] **26. The road to 1.0.** An outside security review, a written promise about what will not change between versions, and a clean uninstall command.
- [x] **28. Apps that sleep when nobody visits.** *(Medium. Built, not in a release yet.)* More apps fit on a small server, because an app without visitors gives its memory back and wakes by itself on the next visit.
  - **Done when:** You can turn it on per app, "asleep" is never mixed up with "stopped", nothing sent to a sleeping app is lost while it wakes, and a visit can only wake that one app. Automatic tests prove it.
  - **On real servers:** the robot of item 13 now lets an app fall asleep, opens its page, restarts the server while it sleeps and sends it a webhook. Look at its first green run before the next release.

### Helping others try it

Only if growing the number of users is a goal (see the questions below): screenshots and a short demo video in the README, a "what changed" page for each release, a public place for questions, and a small website for the guides.

---

## Not planned (on purpose)

- A built-in AI chat, AI provider settings, Hermes integrations or image-to-text reading. Bring the AI you already use.
- Server clusters (Kubernetes), automatic failover, sending visitors through a central server, or buying servers for you.
- Shared accounts for teams. One owner per server keeps the safety rules simple.

---

## Questions only the owner can answer

1. **Is VPSAgent mainly for you, or for many people?** If for many, move "Helping others try it" up into **Next**.
2. **Which "Later" items do you actually want?** Reorder them. An item nobody asks for should drop off the page.
3. ~~Should a new install follow releases only (item 10)?~~ Answered: yes, with the one-line install. People who want the very latest can still choose it.

---

## How we work through this list

- One item is one or a few small pull requests, each on its own branch.
- Each starts from a short plain-English brief and ends with tests and updated guides.
- Safety comes before new features. If a safety item and a feature compete, the safety item wins.
- This page is updated in the same pull request that ships the item.

---

<details>
<summary><strong>Notes for builders</strong> (technical pointers behind each item, checked on 20 December 2026)</summary>

- **1.** [Pull request #35](https://github.com/VPSAgent/vpsagent/pull/35).
- **2.** `.github/workflows/ci.yml` runs on every pull request and push to `main`, and `release.yml` runs it before publishing. `main` still has no branch protection. `pnpm verify` runs about 435 JavaScript tests (shared 93, API 254, web 88). CI also runs the 125 Python tests in `bootstrap/test_runtime_bridge.py` and `bootstrap/test_install_sh.py`, and ShellCheck. The suite assumes Linux: Unix sockets, `0600` file modes, symlinks and a `python3` command. On Windows a number of JavaScript tests fail for those reasons, and some time out.
- **3.** Repository settings: secret scanning, push protection, Dependabot alerts and Dependabot security updates are all disabled, and `delete_branch_on_merge` is false. `pnpm audit` reports nothing since `vitest` 4 and `@hono/node-server` 2 (29 December 2026). `.github/dependabot.yml` asks for grouped weekly updates of the packages and of the GitHub Actions. Major versions behind: Hono 5 (Hono 4 gets security fixes only, until the end of April 2027), TypeScript 7, Vite 8, Vitest 5.
- **4.** `_chown_tree_no_follow` in `bootstrap/runtime-bridge.py`. See "Known limit" in [pull request #34](https://github.com/VPSAgent/vpsagent/pull/34).
- **5.** `apps/api/src/mcp-tools.ts` defines 43 tools in `MCP_TOOLS` plus `list_servers` and `find_room` for passes that cover other servers. `mcp-docs.test.ts` compares them with `docs/05-mcp-reference.md`. No such test exists for the dashboard guide. Worth adding after testing it: steps for connecting from the Claude apps as a custom connector with an API key.
- **6.** "VPSAgent v2" or "4-Tab" appears on about a dozen lines under `bootstrap/`, `apps/`, `packages/` and `templates/`. Tests named after pull requests: `fleet-pr3`, `fleet-pr4`, `admission-pr5` and `release-alpha2`.
- **27.** `SessionManager.signOut` in `apps/api/src/auth.ts` stores a hash of the token in the `signed_out_sessions` table until it would have expired, and `verifySessionToken` refuses it.
- **7.** `MAX_ARCHIVE_BYTES` (100 MB) in `apps/api/src/scheduled-backups.ts`; `MAX_BACKUP_ARCHIVE_BYTES` (100 MB) and `MAX_BACKUP_STAGING_BYTES` (200 MB) in `runtime-bridge.py`. `apps/api/src/s3-client.ts` uploads with a single `PutObject`, so large backups need multipart upload.
- **8.** `BackupScheduler.runAllAppsBackup` only loops over apps. `recovery_points` rows live only in the local SQLite file and `s3-client.ts` has no list call, so a fresh server cannot find old backups. The server backup (`create_core_backup`) is download-only, and its `RESTORE.txt` lists the contents but no steps. `.env` is excluded on purpose, so the recovery sheet must cover `VPSAGENT_ENCRYPTION_SECRET`.
- **9.** See the "Rollout" note in [pull request #35](https://github.com/VPSAgent/vpsagent/pull/35).
- **10.** `choose_repo_ref` in `bootstrap/install.sh` picks the latest release, and `ensure_repo_checkout` hands over to that release's own installer. The README one-liner still fetches `main/bootstrap/install.sh`. The updater (`_run_core_update_release_worker`) checks `SHA256SUMS` or the GitHub asset digest, and applies an update that has no checksum without verifying it. `templateBranch` in `apps/api/src/template-apps.ts` picks the release tag for Git templates; `VPSAGENT_TEMPLATE_REPO_BRANCH` (`"main"`) is the fallback. Image tags float: `node:24-alpine`, `caddy:2-alpine`, `postgres:16-alpine`, `redis:7-alpine`. GitHub artifact attestations are one way to sign.
- **11.** `RegistryStore.migrate()` in `packages/shared/src/store.ts` uses `CREATE TABLE IF NOT EXISTS` plus ad-hoc table rebuilds and has no schema version. The update worker snapshots Compose and Caddy files, not `registry.db`.
- **12.** `mcp-gateway.ts` accepts `2025-11-25`, `2025-06-18` and `2025-03-26`. Revision `2026-07-28` removes the `initialize` handshake and `Mcp-Session-Id`, adds a required `server/discover` call and a required `resultType` on results, requires `Mcp-Method` / `Mcp-Name` headers, and adds `ttlMs` / `cacheScope` to list results.
- **13.** `require_supported_os` in `install.sh`, `scripts/fresh-servers/`, `.github/workflows/fresh-servers.yml` (virtual servers on x86, GitHub's `*-arm` runners directly on arm64). Debian 13 and Ubuntu 26.04 mount `/tmp` as tmpfs, so the bridge uses `/var/lib/vpsagent/.bridge-tmp` there and empties it at every start (`keep_temp_files_on_disk`). An owner's own `TMPDIR` is used as it is and never emptied. Red Hat family: `dnf`, `firewalld` instead of `ufw`, and SELinux labels for the bind mounts and `runtime.sock` in `docker-compose.core.yml` and in every app's Compose file.
- **14.** `NotificationMessageEvent.kind` in `apps/api/src/notifications.ts`: `approval`, `app_down`, `app_recovered`, `self_healing`, `deploy_failed`, `backup_failed`, `sign_in`, `sign_in_failed`, `server_offline`, `server_back`, `alerts_held_back`. `ManagedServerAlerts` (`managed-alerts.ts`) skips quarantined servers. The bridge never reads `/var/run/reboot-required`.
- **15.** `tools/list` returns all of `MCP_TOOLS` to every pass (plus two tools and a `server` option, about 34 KB in total, for passes that cover several servers). That is about 28 KB of compact JSON, and 21 of the 43 tools are marked read-only. Keep the order stable, which the `2026-07-28` revision also asks for.
- **16.** Line counts: `bootstrap/runtime-bridge.py` 13,524; `packages/shared/src/store.ts` 4,470; `apps/api/src/app.ts` 4,318; `executor.ts` 4,303; `packages/shared/src/runtime-bridge.ts` 2,770; `fleet-service.ts` 2,318. No ESLint, Prettier, Biome or Ruff config exists. The bridge is installed as one file, `/var/lib/vpsagent/runtime-bridge.py`, which owner commands call directly; keep that entry point.
- **17.** Auto-detection lives in `runtime-bridge.py` (Node.js with npm, pnpm or yarn; Python; static). Image launches have no private-registry sign-in.
- **20.** `isRelayAllowed` (`relay-policy.ts`) refuses backup downloads because the relay does not carry streamed files. The member link stores `hubOrigin` once, at joining. `fleet-link.key` is left out of backups.
- **22.** Nothing stops an app container from reaching `169.254.169.254`. The generated Compose file (`packages/shared/src/compose.ts`) has no `read_only` setting and no disk quota.
- **23.** Telemetry keeps 24 hours (`DEFAULT_RETENTION_MS` in `apps/api/src/telemetry.ts`). The dashboard is dark-only, and its 88 tests cover helper functions, not pages.

</details>
