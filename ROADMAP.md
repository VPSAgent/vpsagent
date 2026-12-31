# VPSAgent Roadmap (Plain English)

**What we are building:** A safe, simple control panel for a cheap $5 cloud server. You install it once, connect your own AI (like Claude Code, Cursor, or Codex), and let your AI launch and manage real apps for you — without ever giving it full control of your server.

**Think of it like an apartment building:**
- **Your server** is the building.
- **Every app** lives in its own locked apartment (it cannot peek into other apps or break the building).
- **VPSAgent** is the building manager at the front desk.
- **Your AI** gets a visitor pass (look only, ask you first, or trusted auto-pass).

*Last reviewed: 31 December 2026, against the code after version 0.3.1.*

---

## How to read this page

- **Built so far** is what already works today.
- **Now**, **Next** and **Later** are what we plan to do, in that order. There are no dates on purpose. The order is the promise.
- Every planned item says **why** it matters and what **done** looks like, so any person or AI can pick it up.
- Sizes are rough: *small* is one short pull request (a reviewed batch of changes), *medium* is a few, *large* is a project of its own.
- When an item ships, tick its box. Re-read the whole page after every release.

| Stage | Theme | Items |
| :--- | :--- | :--- |
| **Now** | Lock in what is built | All done (1 to 6 and 27) |
| **Next** | Be dependable on a bad day | 7 to 13, 15 and 16 (14 is done) |
| **Later** | Do more | 17, 18 and 20 to 26 (19 and 28 are done) |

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

- [x] **1. Finish "checked backups".** *(Small. Built in [pull request #35](https://github.com/VPSAgent/vpsagent/pull/35), released in 0.2.0.)* After each backup, VPSAgent reads the saved copy back and confirms it matches before trusting it or removing older copies. Adds a **Check** button.
  - **Why:** A backup that cannot be read is worse than none, because you believe you are safe.
  - **Done when:** The pull request is merged and released.

- [x] **2. Automatic checks on every change, and a lock on the main copy.** *(Small. The checks came in [pull request #37](https://github.com/VPSAgent/vpsagent/pull/37). The lock was switched on on 29 December 2026.)* GitHub runs all tests by itself every time the code changes, refuses a change that fails, and will not publish a release that fails.
  - **Why:** The small install script always comes from the main copy. One bad change there could reach servers with full control.
  - **Done when:** A change with a failing test cannot be merged. Nobody can change the main copy directly. A release cannot be published with failing tests. The handyman's and installer's own tests run every time too.

- [x] **3. Turn on GitHub's free safety switches.** *(Small. Switched on on 29 December 2026.)* Secret scanning (spots a password saved by mistake and blocks it before it is uploaded), automatic update suggestions for the third-party parts VPSAgent is built from, and automatic tidying of finished branches. The published security warnings in those parts are cleared too.
  - **Why:** A safety product should have a clean bill of health, and hear about new problems by itself.
  - **Done when:** The switches are on, the dependency security check reports nothing, and update suggestions arrive by themselves every week.

- [x] **4. Stop big apps from starting slowly.** *(Small. Done: routine starts and rollbacks check the folder's owner once and skip walking its files when it already matches.)* Every time an app starts, VPSAgent used to re-check who owned every single file in the folders the app keeps.
  - **Why:** With a 24 GB folder this took about 3 minutes out of a 4 minute limit before 0.3.0. With enough files an app could still fail to start.
  - **Done when:** Starting takes about the same time however big the folder is, and a test proves it.

- [x] **5. Bring the guides back in line with the product.** *(Medium.)*
  - **Why:** The AI tool list is complete and checked by a test, and the dashboard guide now covers every page, including two-step login (2FA), temporary preview links, self-restarting apps, several servers, and the built-in Docs page. People and AIs cannot use, or trust, what is not written down.
  - **Done when:** Every dashboard page and every AI tool is described. An automatic check fails if the tool list in the guides and the code ever disagree (done).

- [x] **6. Small truth fixes.** *(Small.)* The AI doorway reports its real version, finished branches on GitHub are removed automatically, leftover "v2" labels are cleaned up, and test files use plain names instead of old pull request numbers.
  - **Why:** Small untruths add up to doubt, and they confuse the AIs that read them.
  - **Done when:** All of the above are corrected or removed.

- [x] **27. Make "Sign out" really sign you out.** *(Small. Do this before the next release.)*
  - **Why:** Signing out removed the sign-in from your browser, but a copy of it that someone else had kept working for up to 7 days. With live agent screens, that copy could also watch and use those screens.
  - **Done when:** After you sign out, that sign-in is refused everywhere in the dashboard, also after VPSAgent restarts. Your other devices stay signed in. A test proves it.

---

## Next: be dependable on a bad day

The theme: when something goes wrong (a dead server, a bad update, a full disk) you lose nothing, and you hear about it early.

- [ ] **7. Back up big apps.** *(Large. Built and released in 0.3.0, for apps up to 50 GB. Still to do: back up and restore a real 20 GB app once.)*
  - **Why:** The apps that hold the most work, such as a T3 Code server with many gigabytes, need a safety net the most.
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

- [ ] **11. Safer database upgrades.** *(Medium. Mostly built: numbered schema migrations, automatic pre-migration backups and rollback, and pre-update database snapshots are in place. An update only counts once the new version answers; otherwise the previous one comes back. Still to do: automated upgrade tests across every historical release.)*
  - **Why:** The control panel's database changes shape as features are added. Numbered migrations and automatic safety copies keep an update from damaging your records if something goes wrong.
  - **Done when:** Every update first saves a copy of the database and puts it back if a database upgrade fails (done). Each release is tested upgrading from every earlier release.

- [ ] **12. Speak the newest version of MCP.** *(Large.)* MCP is the standard language AI tools use to talk to servers.
  - **Why:** The standard had a big revision (dated 2026-07-28) that changes how an AI opens a conversation. VPSAgent speaks the three versions before it. Today's AI tools still accept those, but new tools will expect the new one, and the doorway is the product.
  - **Done when:** New and old AI tools both connect. This is checked with the standard's own test tool and with Claude Code, Cursor and Codex.

- [ ] **13. More systems, tested on real servers.** *(Medium. Partly built.)* VPSAgent now installs on Ubuntu 22.04, 24.04 and 26.04 and on Debian 12 and 13, on Intel/AMD and ARM chips. A robot installs it on a fresh virtual server of each one whenever the installer changes, and every Monday. It launches an app, downloads a backup, installs again, lets an app sleep and wake, and restarts the server.
  - **Why:** Many cheap servers come with Debian. Standard support for Ubuntu 22.04 ends in mid-2027. Systems and Docker change without us, so only a real install shows that it still works.
  - **Done when:** The robot also tests a one-click update and putting a backup back, and a release waits for it. The robot also tries Debian on ARM, and restarts ARM servers. Today it only installs on Ubuntu on ARM, and the rest was tried by hand. After that, decide about the Red Hat family (Rocky Linux, AlmaLinux, Fedora). It needs its own work, because its firewall and its built-in guard (SELinux) work differently.

- [x] **14. Early-warning alerts.** *(Medium. Built, not in a release yet.)*
  - **Why:** Alerts used to come only after something broke. Now you also get a message when a disk fills up, the server is short on memory for a long time, an `https://` certificate was not renewed, an update is waiting, the operating system needs a restart, or a server was blocked because it was copied.
  - **Done when:** Each warning has its own on/off switch, says what to do in plain English, and does not repeat itself.

- [ ] **15. A lighter toolbox for your AI.** *(Small.)*
  - **Why:** Every AI is handed all 43 standard tools, an instruction sheet of about 28 KB, even a look-only pass that can use only about half of them, and even the full-server tools when full server control is switched off. That wastes the AI's attention and invites confusion.
  - **Done when:** Each pass only sees tools it can use, the instruction sheet is at least a third smaller, and the AI can see whether an update is waiting (it can already see VPSAgent's version).

- [ ] **16. Split the giant files.** *(Large. Do it bit by bit: whenever an item above touches one of these files, carve that part out first.)*
  - **Why:** People and AIs both make more mistakes in huge files, and reviews miss more. The handyman, the one piece with full control of the server, had grown to almost 20,000 lines. It is now edited as 32 smaller files, and servers still get the same single file. The dashboard, the AI doorway and the main web server file are split up too. Two files of over 4,000 lines and two of over 2,500 are left. Automatic mistake checkers now run for the dashboard, server code, shell scripts and the handyman (Python).
  - **Done when:** No file is longer than about 1,500 lines, nothing behaves differently (the same tests pass before and after), and the commands you type on the server stay the same.

---

## Later: do more

Ideas, roughly in the order people are likely to need them. Pick by demand. None of these are promised.

- [ ] **17. Understand more kinds of apps.** *(Mostly built, released in 0.3.0.)* Go, Rust, PHP, Ruby, Bun and Deno projects launch without extra setup. Still to do: private image stores, such as GitHub's.
- [ ] **18. Everyday app conveniences.** *(Mostly built, released in 0.3.0.)* Scheduled tasks, live logs and a password in front of an app work. Still to do: updates without a blip of downtime.
- [x] **19. A small shelf of ready-made apps** beyond T3 Code. *(Released in 0.3.0.)* Only ones that fit the existing apartment: one app plus an optional Postgres or Redis.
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
- **2.** `.github/workflows/ci.yml` runs on every pull request and push to `main`, and `release.yml` runs it before publishing. The ruleset "Protect main" requires a pull request and the check "All checks passed", and nobody can bypass it. CI runs `pnpm verify`, the Python tests in `bootstrap/` and ShellCheck. The suite assumes Linux: Unix sockets, `0600` file modes, symlinks and a `python3` command. On Windows a number of JavaScript tests fail for those reasons, and some time out.
- **3.** Repository settings: secret scanning, push protection, Dependabot alerts, Dependabot security updates and `delete_branch_on_merge` are on. `pnpm audit` reports nothing since `vitest` 4 and `@hono/node-server` 2 (29 December 2026). `.github/dependabot.yml` asks for grouped weekly updates of the packages and of the GitHub Actions. Major versions behind: Hono 5 (Hono 4 gets security fixes only, until the end of April 2027), TypeScript 7, Vite 8, Vitest 5.
- **4.** `_prepare_service_volume_dir(..., recursive_chown=False)` in `bootstrap/bridge/compose.py`, used by `lifecycle("start")` and `rollback_app()`. Tested in `bootstrap/test_runtime_bridge.py`.
- **5.** `apps/api/src/mcp-tools.ts` defines 43 tools in `MCP_TOOLS` plus `list_servers` and `find_room` for passes that cover other servers. `mcp-docs.test.ts` compares them with `docs/05-mcp-reference.md`. No such test exists for the dashboard guide. Worth adding after testing it: steps for connecting from the Claude apps as a custom connector with an API key.
- **6.** Cleaned up leftover "VPSAgent v2" labels in `bootstrap/.env.example`, `store.ts`, `compose.ts`, `e2e.test.ts` and `test_runtime_bridge.py`, and renamed `fleet-pr3`, `fleet-pr4`, `admission-pr5` and `release-alpha2` tests to descriptive names.
- **27.** `SessionManager.signOut` in `apps/api/src/auth.ts` stores a hash of the token in the `signed_out_sessions` table until it would have expired, and `verifySessionToken` refuses it.
- **7.** `BigBackups` in `runtime-bridge.py` streams the data through a small worker program, up to `MAX_BIG_BACKUP_BYTES` (50 GB). `s3-client.ts` uploads in parts.
- **8.** `BackupScheduler.runAllAppsBackup` only loops over apps. `recovery_points` rows live only in the local SQLite file and `s3-client.ts` has no list call, so a fresh server cannot find old backups. The server backup (`create_core_backup`) is download-only, and its `RESTORE.txt` lists the contents but no steps. `.env` is excluded on purpose, so the recovery sheet must cover `VPSAGENT_ENCRYPTION_SECRET`.
- **9.** See the "Rollout" note in [pull request #35](https://github.com/VPSAgent/vpsagent/pull/35).
- **10.** `choose_repo_ref` in `bootstrap/install.sh` picks the latest release, and `ensure_repo_checkout` hands over to that release's own installer. The README one-liner still fetches `main/bootstrap/install.sh`. The updater (`_run_core_update_release_worker`) checks `SHA256SUMS` or the GitHub asset digest, and applies an update that has no checksum without verifying it. `templateBranch` in `apps/api/src/template-apps.ts` picks the release tag for Git templates; `VPSAGENT_TEMPLATE_REPO_BRANCH` (`"main"`) is the fallback. Image tags float: `node:24-alpine`, `caddy:2-alpine`, `postgres:16-alpine`, `redis:7-alpine`. GitHub artifact attestations are one way to sign.
- **11.** `packages/shared/src/store-migrations.ts` tracks numbered migrations in `schema_migrations`, takes a WAL-safe `VACUUM INTO` safety copy before applying pending migrations to an existing database, and restores it automatically on failure. The bridge updater (`service_update_files.py` / `service_update_run.py`) also snapshots `data/registry.db` into `db-snapshots/` (root only, newest 3) before core updates. It never restores that copy by itself, because that would drop newer records and revive revoked passes, so migrations must stay readable by the previous release. `_require_core_start` waits until `/api/health` answers twice in the same container run, and `_restore_previous_core` brings the image tagged `vpsagent/core:rollback` back when it does not. `scripts/fresh-servers/check.sh` tries both on real servers.
- **12.** `mcp-gateway.ts` accepts `2025-11-25`, `2025-06-18` and `2025-03-26`. Revision `2026-07-28` removes the `initialize` handshake and `Mcp-Session-Id`, adds a required `server/discover` call and a required `resultType` on results, requires `Mcp-Method` / `Mcp-Name` headers, and adds `ttlMs` / `cacheScope` to list results.
- **13.** `require_supported_os` in `install.sh`, `scripts/fresh-servers/`, `.github/workflows/fresh-servers.yml` (virtual servers on x86, GitHub's `*-arm` runners directly on arm64). Debian 13 and Ubuntu 26.04 mount `/tmp` as tmpfs, so the bridge uses `/var/lib/vpsagent/.bridge-tmp` there and empties it at every start (`keep_temp_files_on_disk`). An owner's own `TMPDIR` is used as it is and never emptied. Red Hat family: `dnf`, `firewalld` instead of `ufw`, and SELinux labels for the bind mounts and `runtime.sock` in `docker-compose.core.yml` and in every app's Compose file.
- **14.** `apps/api/src/early-warnings.ts` holds the limits and remembers what the owner was told in the setting `early_warnings`.
- **15.** `tools/list` returns all of `MCP_TOOLS` to every pass (plus two tools and a `server` option, about 34 KB in total, for passes that cover several servers). That is about 28 KB of compact JSON, and 21 of the 43 tools are marked read-only. Keep the order stable, which the `2026-07-28` revision also asks for.
- **16.** `bootstrap/runtime-bridge.py` (about 20,000 lines) is now joined from 32 parts in `bootstrap/bridge/` (the longest has 1,232 lines) by `bootstrap/build_bridge.py`; `bootstrap/test_build_bridge.py` fails when they differ. It must stay one committed file: installed servers update by copying exactly that file to `/var/lib/vpsagent/runtime-bridge.py`, which owner commands call directly. Left in the bridge: `RuntimeService` is still one class of about 10,100 lines, spread over the 15 `service_*.py` parts. Next, move one subject at a time into its own class that gets what it needs, as `BigBackups` does; Tailscale and the updater are good first ones. Other line counts: `apps/api/src/executor.ts` 3,963 (down from 4,640); `packages/shared/src/store.ts` 3,198 (down from 4,220); `packages/shared/src/runtime-bridge.ts` 2,920; `apps/api/src/fleet-service.ts` 2,565; `apps/api/src/app.ts` is down to 1,049. `bootstrap/test_runtime_bridge.py` has ~10,600 lines and `bootstrap/test_install_sh.py` 2,299. Oxlint (`tools/lint`, rules in `.oxlintrc.json`) runs in `pnpm verify` and CI for JavaScript and TypeScript. Ruff (rules in `ruff.toml`) runs in CI for Python, checking the joined `bootstrap/runtime-bridge.py`, tests, and helper scripts.
- **17.** Auto-detection lives in `runtime-bridge.py`. Image launches have no private-registry sign-in.
- **20.** `isRelayAllowed` (`relay-policy.ts`) refuses backup downloads because the relay does not carry streamed files. The member link stores `hubOrigin` once, at joining. `fleet-link.key` is left out of backups.
- **22.** Nothing stops an app container from reaching `169.254.169.254`. The generated Compose file (`packages/shared/src/compose.ts`) has no `read_only` setting and no disk quota.
- **23.** Telemetry keeps 24 hours (`DEFAULT_RETENTION_MS` in `apps/api/src/telemetry.ts`). The dashboard is dark-only; `apps/web/tests/ui-render.test.ts` now renders key React components and screens through Vite, while full browser click-through tests remain to do.

</details>
