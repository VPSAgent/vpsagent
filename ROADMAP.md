# VPSAgent Roadmap (Plain English)

**What we are building:** A safe, simple control panel for a cheap $5 cloud server. You install it once, connect your own AI (like Claude Code, Cursor, or Codex), and let your AI launch and manage real apps for you — without ever giving it full control of your server.

**Think of it like an apartment building:**
- **Your server** is the building.
- **Every app** lives in its own locked apartment (it cannot peek into other apps or break the building).
- **VPSAgent** is the building manager at the front desk.
- **Your AI** gets a visitor pass (look only, ask you first, or trusted auto-pass).

*Last reviewed: 20 December 2026, against version 0.1.0.*

---

## How to read this page

- **Built so far** is what already works today.
- **Now**, **Next** and **Later** are what we plan to do, in that order. There are no dates on purpose. The order is the promise.
- Every planned item says **why** it matters and what **done** looks like, so any person or AI can pick it up.
- Sizes are rough: *small* is one short pull request (a reviewed batch of changes), *medium* is a few, *large* is a project of its own.
- When an item ships, tick its box. Re-read the whole page after every release.

| Stage | Theme | Items |
| :--- | :--- | :--- |
| **Now** | Lock in what is built | 1 to 6 |
| **Next** | Be dependable on a bad day | 7 to 16 |
| **Later** | Do more | 17 to 26 |

---

## Built so far *(Done)*

- [x] **Locked apartments and the trusted handyman.** Every app runs in its own locked apartment with limits on power and memory. A small helper on the server (the Runtime Bridge) does a short list of allowed jobs, so your AI never gets raw server access. Full server control stays switched off unless you turn it on yourself.
- [x] **The AI doorway.** One secure link and a visitor pass with five levels of trust. Passes can be limited to certain apps or expire on their own. Your AI gets up to 48 tools, and anything that needs your say waits in an **Approve / Reject** queue.
- [x] **Launching apps.** From a GitHub link (public or private) or a ready-made image, with an optional private database, automatic `https://`, a fresh launch on every code push, one-click rollback, temporary preview links, and a safe way to hand over passwords without pasting them into a chat.
- [x] **Looking after apps.** Live health, a Monitor page with 24 hours of history, a check-up tool for your AI, apps that restart themselves after a crash, and a safe "restart the whole server" that brings every app back.
- [x] **Protecting you.** Two-step login (2FA), passwords locked when saved and scrubbed from logs, instant alerts (Discord, Slack, Telegram or any web address you choose), and encrypted daily backups to your own storage with one-click restore.
- [x] **Staying current and private.** One-click updates with a download check, and private access through Tailscale with no domain name needed.
- [x] **Several servers.** A Servers page to see all your servers, find room for a new app, and ask another server to restart an app, while each server keeps making its own decisions. ([Design and safety rules](docs/07-multi-vps-design.md))
- [x] **T3 Code in one call.** A full T3 Code server as a ready-made app, updated from inside the T3 app.

---

## Now: lock in what is built

We built a lot in four weeks. Before adding more, make sure nothing already built can quietly break or mislead.

- [ ] **1. Finish "checked backups".** *(Small. In review as [pull request #35](https://github.com/VPSAgent/vpsagent/pull/35).)* After each backup, VPSAgent reads the saved copy back and confirms it matches before trusting it or removing older copies. Adds a **Verify** button.
  - **Why:** A backup that cannot be read is worse than none, because you believe you are safe.
  - **Done when:** The pull request is merged and released.

- [ ] **2. Automatic checks on every change, and a lock on the main copy.** *(Small. Automatic checks in review as [pull request #37](https://github.com/VPSAgent/vpsagent/pull/37); the lock on the main copy is a GitHub setting the owner switches on after it merges.)* GitHub runs all of the roughly 350 tests by itself every time the code changes, refuses a change that fails, and will not publish a release that fails.
  - **Why:** Today the tests only run when a person or an AI remembers to run them, and the full set only passes on Linux. Nothing on GitHub stops a change from going straight into the main copy, and the main copy is what the one-line installer downloads. One bad change could reach servers with full control.
  - **Done when:** A change with a failing test cannot be merged. Nobody can change the main copy directly. A release cannot be published with failing tests. The handyman's own 106 tests run every time too.

- [ ] **3. Turn on GitHub's free safety switches.** *(Small.)* Secret scanning (spots a password saved by mistake and blocks it before it is uploaded), automatic update suggestions for the third-party parts VPSAgent is built from, and automatic tidying of finished branches. Then clear the six published security warnings in those parts.
  - **Why:** All of these switches are off today. Five of the six warnings are in a testing tool that never reaches a server, and the sixth is in a feature VPSAgent does not use, so the real risk is low. Clearing them is cheap, and a safety product should have a clean bill of health.
  - **Done when:** The switches are on, the dependency security check reports nothing, and update suggestions arrive by themselves every week.

- [ ] **4. Stop big apps from starting slowly.** *(Small.)* Every time an app starts, VPSAgent re-checks who owns every single file in the folders the app keeps.
  - **Why:** With a 24 GB folder this took about 3 minutes out of a 4 minute limit. A little more data and the app will fail to start.
  - **Done when:** Starting takes about the same time however big the folder is, and a test proves it.

- [ ] **5. Bring the guides back in line with the product.** *(Medium.)*
  - **Why:** The README promises 32 AI tools, the reference lists 33, and the product has 48. No guide mentions two-step login, preview links, scheduled backups and restore, self-restarting apps, the check-up tool, or the Monitor and Servers pages. The several-servers document still calls itself a proposal. People and AIs cannot use, or trust, what is not written down.
  - **Done when:** Every dashboard page and every AI tool is described. The tool list in the guides is produced from the code, and an automatic check fails if the two ever disagree.

- [ ] **6. Small truth fixes.** *(Small.)* The AI doorway introduces itself as version 2.1.0 when the real version is 0.1.0. An AI cannot ask which VPSAgent version it is talking to. The installer and a few other places still say "v2" and "4-tab". There is a leftover design mock file, about 20 finished branches still on GitHub, and test files named after old pull request numbers.
  - **Why:** Small untruths add up to doubt, and they confuse the AIs that read them.
  - **Done when:** All of the above are corrected or removed.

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

- [ ] **10. A safer install and update chain.** *(Medium.)* Install the latest *release* by default. Sign every release, like a wax seal that proves who made it. Refuse an update that cannot be verified unless you say so. Build ready-made apps from the release you have installed.
  - **Why:** The install command downloads whatever is in the main copy at that moment. Updates are checked against a fingerprint stored right next to the download, which catches a broken download but not a tampered release. The T3 Code template also builds from the main copy.
  - **Done when:** A tampered download is refused even when its fingerprint file "matches", and a fresh install lands on the latest release.

- [ ] **11. Safer database upgrades.** *(Medium.)*
  - **Why:** The control panel's database changes shape as features are added. Today there is no numbered record of which changes have been applied, and no automatic safety copy before an update.
  - **Done when:** Every update first saves a copy of the database and puts it back if the update fails. Each release is tested upgrading from every earlier release.

- [ ] **12. Speak the newest version of MCP.** *(Large.)* MCP is the standard language AI tools use to talk to servers.
  - **Why:** The standard had a big revision (dated 2026-07-28) that changes how an AI opens a conversation. VPSAgent speaks the three versions before it. Today's AI tools still accept those, but new tools will expect the new one, and the doorway is the product.
  - **Done when:** New and old AI tools both connect. This is checked with the standard's own test tool and with Claude Code, Cursor and Codex.

- [ ] **13. Ubuntu 26.04, tested on real servers.** *(Medium.)*
  - **Why:** Ubuntu 26.04 came out in April 2026 and is not listed or tested. Standard support for Ubuntu 22.04 ends in mid-2027. The installer is never tried on a fresh server automatically.
  - **Done when:** Before each release a robot installs VPSAgent on fresh Ubuntu 22.04, 24.04 and 26.04 servers, launches an app, updates, backs up, restores and restarts, and everything passes. The guides list 26.04. We also decide whether ARM servers (a cheaper kind of chip) are officially supported, and test them if so.

- [ ] **14. Early-warning alerts.** *(Medium.)*
  - **Why:** Alerts today cover an AI waiting for approval, an app going down or recovering, a failed launch and a failed backup. Nothing warns you before trouble: a disk filling up, a server short on memory for a long time, an `https://` certificate that failed to renew, an update waiting, Ubuntu needing a restart for security fixes, failed sign-in attempts, or another of your servers going quiet.
  - **Done when:** Each warning has its own on/off switch, says what to do in plain English, and does not repeat itself.

- [ ] **15. A lighter toolbox for your AI.** *(Small.)*
  - **Why:** Every AI is handed all 43 standard tools, an instruction sheet of about 28 KB, even a look-only pass that can use only about half of them, and even the full-server tools when full server control is switched off. That wastes the AI's attention and invites confusion.
  - **Done when:** Each pass only sees tools it can use, the instruction sheet is at least a third smaller, and the AI can see VPSAgent's version and whether an update is waiting.

- [ ] **16. Split the giant files.** *(Large. Do it bit by bit: whenever an item above touches one of these files, carve that part out first.)*
  - **Why:** The handyman, the one piece with full control of the server, is a single file of 13,500 lines. Seven other files are 3,000 to 5,000 lines each. People and AIs both make more mistakes in huge files, and reviews miss more. There is also no automatic style-and-mistake checker.
  - **Done when:** No file is longer than about 1,500 lines, nothing behaves differently (the same tests pass before and after), the commands you type on the server stay the same, and a style checker runs with the automatic checks.

---

## Later: do more

Ideas, roughly in the order people are likely to need them. Pick by demand. None of these are promised.

- [ ] **17. Understand more kinds of apps.** Go, Rust, PHP, Ruby, Bun and Deno projects launch without extra setup (today: Dockerfile, Next.js, Vite, Node.js, Python and plain web pages). Private image stores, such as GitHub's, work too.
- [ ] **18. Everyday app conveniences.** More than one web address per app (and "www" redirects), scheduled tasks, logs that stream live, updates without a blip of downtime, and a password in front of an app.
- [ ] **19. A small shelf of ready-made apps** beyond T3 Code. Only ones that fit the existing apartment: one app plus an optional Postgres or Redis.
- [ ] **20. Several servers, next steps.** Launch an app on another server from the Servers page (after its own security review, as the design requires). Later, move an app from one server to another.
- [ ] **21. Easier, stronger sign-in.** Passkeys (fingerprint, face or a security key) for the dashboard, and a sign-in screen instead of a pasted pass for AI apps that need one.
- [ ] **22. Tighter apartments.** Stop apps from reaching the hosting company's internal information address, offer read-only apps, and cap how much disk each app may use.
- [ ] **23. Dashboard polish.** A light theme, more than 24 hours of history, a check that it works with screen readers and keyboards, and a robot that clicks through every page before each release.
- [ ] **24. More sources and databases.** GitLab, Gitea and Bitbucket alongside GitHub. MySQL or MariaDB alongside Postgres and Redis.
- [ ] **25. A report card for AI-friendliness.** A fixed set of everyday jobs ("launch this project", "find out why this app is down") run by real AI tools against a test server, so we can measure whether a change makes VPSAgent easier or harder for an AI to use.
- [ ] **26. The road to 1.0.** An outside security review, a written promise about what will not change between versions, and a clean uninstall command.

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
3. **Should a new install follow releases only (item 10)?** Recommended: yes. It is safer, and people who want the very latest can still choose it.

---

## How we work through this list

- One item is one or a few small pull requests, each on its own branch.
- Each starts from a short plain-English brief and ends with tests and updated guides.
- Safety comes before new features. If a safety item and a feature compete, the safety item wins.
- This page is updated in the same pull request that ships the item.

---

<details>
<summary><strong>Notes for builders</strong> (technical pointers behind each item, checked on 20 December 2026)</summary>

- **1.** [Pull request #35](https://github.com/VPSAgent/vpsagent/pull/35), branch `feat/verified-recovery-points`.
- **2.** The only workflow is `.github/workflows/release.yml`, which packages a release and never runs tests. `main` has no branch protection and no rulesets. `pnpm verify` runs 243 JavaScript tests (shared 90, API 124, web 29) but not the 106 Python tests in `bootstrap/test_runtime_bridge.py` and `bootstrap/test_install_sh.py`. The suite assumes Linux: Unix sockets, `0600` file modes, symlinks and a `python3` command. On Windows a number of JavaScript tests fail for those reasons, and some time out. Add `shellcheck` for `install.sh` and the template scripts.
- **3.** Repository settings: secret scanning, push protection, Dependabot alerts and Dependabot security updates are all disabled, and `delete_branch_on_merge` is false. `pnpm audit` reports `tinypool` (2 critical) and `vitest` / `@vitest/mocker` (3 moderate), all through the dev-only `vitest@3.2.7`, plus `@hono/node-server@1.19.19` (1 moderate, in `serveStatic`, which VPSAgent does not import). Major versions behind: Hono 5, `@hono/node-server` 2, TypeScript 7, Vite 8, Vitest 5.
- **4.** `_chown_tree_no_follow` in `bootstrap/runtime-bridge.py`. See "Known limit" in [pull request #34](https://github.com/VPSAgent/vpsagent/pull/34).
- **5.** `apps/api/src/mcp-gateway.ts` defines 43 tools in `MCP_TOOLS` plus 5 fleet tools. The README says 32 and `docs/05-mcp-reference.md` lists 33. Missing from the reference: `diagnose`, `get_host_performance`, `get_telemetry_history`, `request_app_env`, the five `*_preview` tools, `get_vps_restart_status` and the five `fleet_*` tools. `docs/03-dashboard-guide.md` describes four sidebar pages; the dashboard has Overview, Monitor, Apps, Servers, Approvals and Activity, plus eight Settings sections. The flag table in `docs/01-getting-started.md` lacks `--no-swap`, `--enable-host-admin` and `--disable-host-admin`. `docs/07-multi-vps-design.md` still opens with "Design proposal, not a shipped feature". Worth adding after testing it: steps for connecting from the Claude apps as a custom connector with an API key.
- **6.** `serverInfo.version` is hard-coded to `"2.1.0"` in `mcp-gateway.ts`, and `get_server_info` returns no version. "VPSAgent v2" or "4-Tab" appears on 18 lines under `bootstrap/`, `apps/`, `packages/` and `templates/`. `dashboard-mock.html` (141 KB) is referenced nowhere. Tests named after pull requests: `fleet-pr3`, `fleet-pr4`, `fleet-pr6`, `fleet-pr7`, `admission-pr5` and `release-alpha2`.
- **7.** `MAX_ARCHIVE_BYTES` (100 MB) in `apps/api/src/scheduled-backups.ts`; `MAX_BACKUP_ARCHIVE_BYTES` (100 MB) and `MAX_BACKUP_STAGING_BYTES` (200 MB) in `runtime-bridge.py`. `apps/api/src/s3-client.ts` uploads with a single `PutObject`, so large backups need multipart upload.
- **8.** `BackupScheduler.runAllAppsBackup` only loops over apps. `recovery_points` rows live only in the local SQLite file and `s3-client.ts` has no list call, so a fresh server cannot find old backups. The server backup (`create_core_backup`) is download-only, and its `RESTORE.txt` lists the contents but no steps. `.env` is excluded on purpose, so the recovery sheet must cover `VPSAGENT_ENCRYPTION_SECRET`.
- **9.** See the "Rollout" note in [pull request #35](https://github.com/VPSAgent/vpsagent/pull/35).
- **10.** `VPSAGENT_REPO_REF` defaults to `main` in `bootstrap/install.sh`, and the README one-liner fetches `main/bootstrap/install.sh`. The updater (`_run_core_update_release_worker`) checks `SHA256SUMS` or the GitHub asset digest, and applies an update that has no checksum without verifying it. `VPSAGENT_TEMPLATE_REPO_BRANCH` is `"main"` in `packages/shared/src/app-templates.ts`. Image tags float: `node:24-alpine`, `caddy:2-alpine`, `postgres:16-alpine`, `redis:7-alpine`. GitHub artifact attestations are one way to sign.
- **11.** `RegistryStore.migrate()` in `packages/shared/src/store.ts` uses `CREATE TABLE IF NOT EXISTS` plus ad-hoc table rebuilds and has no schema version. The update worker snapshots Compose and Caddy files, not `registry.db`.
- **12.** `mcp-gateway.ts` accepts `2025-11-25`, `2025-06-18` and `2025-03-26`. Revision `2026-07-28` removes the `initialize` handshake and `Mcp-Session-Id`, adds a required `server/discover` call and a required `resultType` on results, requires `Mcp-Method` / `Mcp-Name` headers, and adds `ttlMs` / `cacheScope` to list results.
- **13.** `require_ubuntu` in `install.sh` only checks `ID=ubuntu`. The README badge and `docs/01-getting-started.md` list 22.04 and 24.04.
- **14.** `NotificationMessageEvent.kind` in `apps/api/src/notifications.ts`: `approval`, `app_down`, `app_recovered`, `self_healing`, `deploy_failed`, `backup_failed`. The bridge never reads `/var/run/reboot-required`.
- **15.** `tools/list` returns `[...MCP_TOOLS]` to every pass. That is about 28 KB of compact JSON, and 21 of the 43 tools are marked read-only. Keep the order stable, which the `2026-07-28` revision also asks for.
- **16.** Line counts: `bootstrap/runtime-bridge.py` 13,524; `apps/api/src/app.ts` 4,858; `fleet-service.ts` 4,496; `mcp-gateway.ts` 4,348; `executor.ts` 4,296; `packages/shared/src/store.ts` 4,183; `KeysSettingsTab.tsx` 3,525; `AppsTab.tsx` 3,097. No ESLint, Prettier, Biome or Ruff config exists. The bridge is installed as one file, `/var/lib/vpsagent/runtime-bridge.py`, which owner commands call directly; keep that entry point.
- **17.** Auto-detection lives in `runtime-bridge.py` (Node.js with npm, pnpm or yarn; Python; static). Image launches have no private-registry sign-in.
- **22.** Nothing stops an app container from reaching `169.254.169.254`. The generated Compose file (`packages/shared/src/compose.ts`) has no `read_only` setting and no disk quota.
- **23.** Telemetry keeps 24 hours (`DEFAULT_RETENTION_MS` in `apps/api/src/telemetry.ts`). The dashboard is dark-only, and its 29 tests cover helper functions, not pages.

</details>
