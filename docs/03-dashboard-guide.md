# Dashboard User Guide

This guide follows the pages of the dashboard. If you have one server, you see a simple menu for that server. As soon as you add a second one, the same dashboard shows all of them.

---

## 1. Finding Your Way

### With one server

| Menu part | Pages |
| :--- | :--- |
| **Server** | Overview, Monitor, Apps |
| **AI agents** | Approvals, Access keys, Activity |
| **At the bottom** | Add server, Settings, Docs, Streamer mode, Sign out |

Server names and server choices stay hidden, because there is nothing to choose.

### With several servers

The menu always stays the same:

| Menu part | What is there |
| :--- | :--- |
| **Top** | Home, Apps, Approvals, Access keys. These cover all servers at once. |
| **Servers** | Every server, with a dot that shows if it can be reached. **Manage** opens the list with details, and **Add server** adds one. |
| **At the bottom** | Settings that all servers share, Docs, Streamer mode, Sign out |

Click a server to open it. Its name is at the top of the page, with its own tabs below: **Overview, Monitor, Apps, Activity and Settings**.

The first server, where you sign in, is called **Main server**. The others are managed from it.

If a server cannot be reached, it stays in the list. You see its last known data, when it was last in contact, and changes are switched off until it is back. Its apps may still be running.

---

## 2. Home and Overview

**Home** (several servers) starts with what needs your attention:

- requests waiting for your approval
- a server that cannot be reached, or is **blocked for safety** because two servers used the same identity
- apps with a problem
- a server that is running low on memory, disk or processor time
- alerts that are not set up or do not arrive
- a server with an older version of VPSAgent

Below that you see every server and your apps.

**Overview** (one server) shows its live processor, memory and disk use, its apps, waiting requests and recent activity.

**Monitor** shows up to 24 hours of history for one server, what each app uses, and what is slowing the server down.

---

## 3. Apps

With several servers, the **Apps** page lists all apps together, each with the name of its server. You can search, and filter by server or state. Apps on a watch-only server are not listed.

### Launching a New App

Click **New app**. With several servers you first choose where it should run. VPSAgent suggests the server with the most room and tells you why another one may not fit. You can still choose yourself. An app cannot be moved to another server with one click later.

Then choose what to launch:

1. **A GitHub project (public or private).** Paste a link or pick one of your connected projects.
   - If the project has a `Dockerfile` (a build recipe), VPSAgent uses it. Otherwise it recognizes **Next.js, Vite, Node.js, Python, Go, Rust, PHP, Ruby, Bun, Deno or plain web pages** and builds a safe image itself.
   - If you set a base domain for apps (for example `apps.yourdomain.com`), a new app gets `https://<name>.apps.yourdomain.com` unless you choose another address or none. Each server has its own base domain.
   - Private projects need GitHub access on the server that builds them. If only the main server has it, the form offers to copy it.
2. **A Docker image** (a finished app package), for example `ghcr.io/your-org/app:latest`.
3. **A ready-made app** from a short list of well-known open-source apps. See [Ready-Made Apps](#ready-made-apps).

With the first two you can add a private **Postgres** database or **Redis** storage. Neither is reachable from the internet, and VPSAgent creates the passwords. A ready-made app brings the database it needs.

#### Ready-Made Apps

Click **New app**, then **Ready-made**. Pick an app, give it a name and a web address, and click **Launch app**.

| App | What it is for | Memory it may use | Database |
| :--- | :--- | :--- | :--- |
| **[Uptime Kuma](https://uptime.kuma.pet)** | Watches your websites and apps, and warns you when one goes down. | 512 MB | none |
| **[Vaultwarden](https://github.com/dani-garcia/vaultwarden)** | Your own password manager. Works with the free Bitwarden apps and browser add-ons. | 256 MB | none |
| **[Miniflux](https://miniflux.app)** | A calm news reader: follow websites and blogs in one place. | 512 MB | Postgres, included |
| **[Actual Budget](https://actualbudget.org)** | Keeps track of your money with a simple monthly budget. | 512 MB | none |
| **[Trilium Notes](https://triliumnotes.org)** | Your personal notebook. | 512 MB | none |

**After the launch, the app opens on its First steps page.** Follow it right away. With Uptime Kuma, Actual Budget and Trilium Notes, the first person who opens the address chooses the password — so VPSAgent starts them private (no web address yet) until you open **Address**, connect a web address (or add a password gate first), and claim the account right away. Vaultwarden and Miniflux come with a password your server made up: click **Show password** to see it. Your AI never gets to see it.

**Every app needs a web address** before you can open it. You can add or change it later under **Address**. Vaultwarden and Miniflux must know their own address, so VPSAgent tells them the new one and restarts them once.

**Updates never come by surprise.** Each VPSAgent version offers one exact, fixed version of each app. When an update of VPSAgent brings a newer one, the app's **First steps** page offers it, and nothing happens until you click **Update**. Your data, settings and passwords stay. For a big step to a new main version you see a warning first. Keep the box **Save a recovery point first** ticked: **Go back a version** returns the old program, but only a recovery point also returns the old data. The version of the included database never changes.

**Good to know:**

- **Rebuild** starts the version you already have again. It is not an update.
- In Uptime Kuma, monitors of the type "Ping" do not work, because every app is locked down. Use "HTTP(s)" or "TCP Port".
- Change Vaultwarden's settings under **Variables** in VPSAgent, not on Vaultwarden's own admin page. What you save there wins, also over a new address.
- After you restore a recovery point of Vaultwarden, everyone has to sign in again. The saved passwords are not affected.
- A managed server with an older VPSAgent does not have this list. Update that server first.

### The Page of an App

At the top: **Start / Stop** (and **Wake up** for a [sleeping app](#sleeping-apps)), **Restart**, **Rebuild**, **Go back a version** (when an earlier working version is saved) and **Delete**.

| Section | What you can do |
| :--- | :--- |
| **First steps** | Only for ready-made apps: what to do after the launch, the first password, and updates. |
| **Versions** | Follow a build step by step and read earlier build logs. |
| **Previews** | Try out a branch of a GitHub app at a [temporary address](#temporary-previews). It deletes itself after the time you choose. |
| **Screens** | Only for T3 Code apps: [watch your agents work](#agent-screens) on their private screens, or use mouse and keyboard yourself. |
| **Pairing** | Only for T3 Code apps: create a one-time link to connect a device. |
| **Logs** | Watch what the app writes, [as it happens](#live-logs). Passwords and tokens are removed. |
| **Tasks** | Run a command inside the app at set times. See [Scheduled tasks](#scheduled-tasks). |
| **Address** | Connect your own domain with automatic `https://`, or remove it to keep the app private. One app can have [several addresses](#several-addresses-for-one-app). See [whether they work](#is-the-address-working) and ask visitors for [a password](#a-password-for-visitors). |
| **Variables** | Add or change settings and secrets of the app. Secrets are stored encrypted. |
| **Health** | See whether the app answers and is safely separated from others. Turn [Restart automatically](#automatic-recovery-restart-automatically) on or off. |
| **Settings** | Change limits, port, branch or image, add a database, let the app [sleep when nobody visits](#sleeping-apps), turn on updates after every GitHub push, and save, check or restore **recovery points** (with size estimate, optional `/workspace` folder, live progress, and cancel). |

An app's direct `.tar.gz` download works for apps up to 100 MB and is only available on the main server for now. For bigger apps (up to 50 GB) or apps on managed servers, use **Recovery points** right above it (see [Backups](06-api-and-operations.md#2-backups-restore--password-recovery)).

#### Temporary Previews

For any app deployed from GitHub, **Previews** lets you launch a temporary copy of another branch (for example `feat/new-checkout`) at its own `https://` address without touching your live app.

1. Open the app and go to **Previews**.
2. Enter the **GitHub branch** name you want to test.
3. Choose **how long the preview should live** (default: 24 hours). When the timer runs out, VPSAgent deletes the preview container and its route automatically.
4. *(Optional)* Leave **Copy environment variables** ticked so the preview inherits your app's current variables, or enter a custom preview domain (if you set a base domain for apps, VPSAgent creates one automatically).
5. Click **Create preview**.

Once the preview is running, you can:

- **Open** it in your browser to test your changes.
- **Extend (+24h)** if you need more time before it cleans itself up.
- **Make it live** (promote) to switch the main app to that branch and rebuild it with one click.
- **Delete** it immediately when you are done.

**Good to know:**

- If the main app has [a password for visitors](#a-password-for-visitors), every preview automatically inherits that same password.
- Previews start without [scheduled tasks](#scheduled-tasks), so a test copy never sends duplicate emails or reports.

#### Automatic Recovery (Restart Automatically)

Under **Health**, you can see three live checks (**App says it is**, **Regular check**, and **Check right now**) plus whether the app passes all **Locked Apartment** isolation checks.

Below that is **Restart automatically** (self-healing):

- **How it works:** VPSAgent periodically checks whether the app container is running and answering HTTP requests. If the app crashes or stops answering, VPSAgent restarts it automatically and records the event in **Activity**.
- **Safety brake:** If an app keeps crashing repeatedly right after restart, VPSAgent backs off and pauses automatic restarts so a broken release does not spin in an endless loop.
- **Alerts:** If you set up [Alerts](#alerts), you receive a message when an app goes down and when it recovers.
- **Turn it on or off:** Click the button in the **Restart automatically** card at any time (for example, turn it off while debugging a crash).

#### Live Logs

Under **Logs**, new messages appear by themselves while the page is open. The line above the list always says what is going on:

- **Live:** you see new messages within a few seconds. In quiet times the page looks less often, down to once every 10 seconds.
- **Paused:** you clicked **Pause**, or you are reading older messages and the list is full. **Continue** shows what was written since.
- **App is stopped**, **App is asleep** or **App is restarting:** new messages appear when the app runs again. A line in the list shows where the app was restarted.
- **Not connected:** the server cannot be reached. The page tries again by itself, so you do not have to do anything.
- **Not live:** this server has an older version of VPSAgent. Click **Refresh** to see new messages, or update the server.

Scroll up to read older messages; the list then stays where it is until you click **Jump to newest**. **Find in these messages** shows only the lines with a certain text, and **Copy** copies the lines you see.

The page keeps the newest 1,000 lines. If an app writes too many at once, a line in the list says that some are missing. Nothing is loaded while another browser tab is in front or another section is open.

#### Agent Screens

Agents in a T3 Code app can open [private screens](05-mcp-reference.md#private-agent-screens) to use apps with a window. Under **Screens** you see them live, also on a phone and also for apps on managed servers.

1. **Choose a screen.** There is one button for each agent session with an open screen. It shows the project, the window in front and since when it is open. The first one opens by itself.
2. **Watch.** This is how every screen opens. You cannot click or type by accident, and the agent does not notice you.
3. **Take control** when you want to do something yourself, such as signing in to a website. If the agent is in the middle of a click or a word, it finishes that first. While you have control, the frame is orange and the agent cannot click, type or start apps.
4. **Give back control** when you are done. Then tell the agent in the chat that it can go on.

Good to know:

- **Control comes back by itself** if you close the page, lose the connection, or do nothing for 5 minutes. After a lost connection the page connects again, but only to watch. Anything you still held down is let go.
- **One window has control at a time.** If you have it open somewhere else, the page asks whether to **take over here**.
- **Zoom** shows the screen at its real size; drag it to move around. **Bigger** fills the whole window.
- **On a phone,** tap to click, and use **Keyboard** to type. Drag two fingers to scroll. **Esc**, **Tab** and **Enter** have their own buttons.
- **Paste copied text** types the text you copied, up to 5,000 characters. The two clipboards are not connected.
- **The agent still sees the screen** while you have control, and it can take pictures of it. Passwords shown as dots stay dots. Other agents in the same T3 app run as the same user, so only sign in to things that all of them may use.
- **Without a mouse,** Ctrl+Alt+G gives back control.
- **If a screen closes,** the page says so and waits for you to choose. It never switches to another agent by itself.
- There is no sound. Up to 8 views can be open per server.
- In [streamer mode](#streamer-mode) screens are hidden.

What the page can tell you:

- **No agent is using a screen:** one appears as soon as an agent uses its screen.
- **Agent screens are turned off:** the app needs at least 6 GB of memory, or the variable `T3_SCREENS`.
- **Rebuild this app once to see its screens** or **Update VPSAgent on it first:** see [what an update needs](06-api-and-operations.md#watching-agent-screens-after-an-update).

#### Several Addresses for One App

Under **Address**, an app has one **main web address** and up to 10 more. Click **Add an address** and choose what it does:

- **Shows the app:** visitors see the app at this address too.
- **Forwards to the main address:** visitors are sent on to the same page at the main address. This is the usual choice for `www.yourdomain.com`.

Every address needs its own DNS record pointing to the server. An address can belong to only one app. If you change an address that forwards, browsers that used it before can take up to an hour to notice.

On a managed server with an older version, the page offers one address until you update that server.

#### Is the Address Working?

The page shows the IP address your DNS record needs, with a **Copy** button. Next to each saved address you see whether visitors get through:

| You see | What it means |
| :--- | :--- |
| **Working** | Visitors reach your app, or are forwarded to the main address. |
| **App does not answer** | The address is fine, but the app has a problem. Look at **Logs**. |
| **Not pointing here yet** | The DNS record is missing or leads to another server. The page shows where it leads. After a change this can take from a few minutes to a day. |
| **Secure connection failed** | The name leads here, but `https://` is not ready. Right after saving this is normal for a few minutes. If it stays, open ports 80 and 443 in your firewall. |
| **Open without a password** | The app should ask for a password, but this address does not. Set the password again. |
| **Could not check** | The server cannot tell. Open the address yourself to see. |

The page checks when you open it, and a few times during the first two minutes after you save. After that, click **Check again**. The check runs from the server itself, so in rare cases it sees something else than your visitors.

With Cloudflare in front, set its encryption mode to **Full (strict)**.

#### A Password for Visitors

Use this for an app that not everyone should see, such as a draft or a tool for your team. Under **Address**, click **Turn on password**. Choose a user name (`visitor` is filled in) and a password of at least 12 characters, or click **Suggest a password**. Save it right away: it is shown only once. If it gets lost, set a new one.

Visitors then see a small window of their browser that asks for both. After that, the app works as usual until they close the browser. The password counts for every address of the app and for its previews.

**Before you turn it on:**

- Everything that opens the app without a person at a browser stops working: phone apps, payment services, and other websites that send it messages (webhooks).
- Apps that use the "Authorization" header (a sign-in hidden in each request) for their own sign-in do not work with it either. If you are not sure, turn the password on and try the app.
- Nothing slows down strangers who try many passwords. Use a long one that you use nowhere else.

An AI can see that the password is on, but it cannot set, change or remove it. After a restore on a new server, set the password again; until then the app is not published. More details: [A Password on an App](02-architecture-and-security.md#a-password-on-an-app).

#### Scheduled Tasks

A task runs a command inside the app by itself, for example to send a report every morning or clean up every night. The app must be running, or [asleep](#sleeping-apps): then the task wakes it. Under **Tasks**, click **Add a task** and fill in:

- **Name** and **Command**. The command can use the app's **Variables**. Do not write passwords into it.
- **Repeat:** every day, on certain days of the week, once a month, or every few minutes or hours. **Advanced** accepts a cron expression, a short code for schedules that some tools give you.
- **Time zone.** It starts with the one of your browser. The task keeps that time zone, also in summer and winter time.
- **Stop it if it takes longer than:** 5 minutes, unless you choose another limit up to 30 minutes.

Before you save, the page says in plain words when the task will run next.

Each task has a switch to turn it on or off, **Run now**, **Change**, **Delete** and **History**. The history shows when it ran, how long it took and the last part of what the command wrote:

| Result | Meaning |
| :--- | :--- |
| **Worked** | The command ended without an error. |
| **Failed** | It ended with an error, took too long, or the app itself went down. You get an alert if alerts are on. |
| **Skipped** | It did not start, for example because the app was stopped or the run before it was still going. |
| **Interrupted** | The app was updated or restarted meanwhile, or VPSAgent was. This is not counted as a failure. It runs again at its next time. |

Good to know:

- **Turning a task off or deleting it** does not stop a run that is already going.
- **Tasks saved by an AI** show which access key saved them. If you did not approve a task yourself, it is switched off when you turn off that key. Click **I checked it, keep it** to make it yours.
- **Previews start without tasks**, so a test copy never sends your real reports. You can add tasks to a preview. They are deleted with it.
- **Deleting an app** deletes its tasks and their history.

How missed runs, clock changes and limits work is in the [operations guide](06-api-and-operations.md#6-scheduled-tasks).

#### Sleeping Apps

An app that nobody visits can be stopped to free its memory. It wakes by itself on the next visit. This way more apps fit on a small server. It is off until you turn it on for an app.

Under **Settings → Sleep when nobody visits**, choose how long nobody may visit before the app falls asleep: 1 hour, 6 hours (suggested), 1 day, 3 days or 7 days. The page also shows the last visit and how often visitors woke the app in the last 24 hours.

**What visitors notice**

- Somebody who opens a page sees "This app is waking up" for a few seconds. Then the app opens by itself.
- Phone apps, webhooks (messages from other websites) and uploads wait until the app is awake and then arrive complete. After about a minute they are told to try again later.
- If the server has too little free memory, visitors see "The server is full right now" and you get one alert. No other app is stopped to make room.

**What counts as a visit**

- A request that worked, and any live connection, such as an open chat. Requests that fail do not count, so programs that search the internet for weak spots do not keep the app awake.
- They can still wake it, because nobody knows beforehand whether a request will fail. An app with [a password for visitors](#a-password-for-visitors) is only woken by people who enter it.

**Asleep is not stopped**

- **Asleep:** VPSAgent stopped the app because nobody came. You get no alert about that. The next visit wakes it.
- **Stopped:** a person or an AI stopped it. No visit starts it. To do that with a sleeping app, click **Stop**.

**Do not use it for apps that work without visitors.** Chat bots, email senders and anything on its own clock do nothing while they sleep. **Miniflux** collects no news while it sleeps and catches up afterwards, but can miss items that a site only shows for a short time. T3 Code, Uptime Kuma, previews and apps without a web address cannot sleep.

Good to know:

- [Scheduled tasks](#scheduled-tasks) wake the app, run, and let it sleep again. Scheduled backups and recovery points do that too when the app has a database. A downloaded backup only starts the database for a moment.
- Turning sleep on or off briefly cuts the live connections of all apps on that server, as changing an address does. They normally connect again by themselves. Falling asleep and waking up do not do that.
- After a restart of the server, sleeping apps stay asleep.

#### NVIDIA Graphics Card (GPU)

If your server has a working NVIDIA graphics card and the NVIDIA Container Toolkit set up for Docker, you can give individual apps access to it. On servers without a GPU (such as a small cloud VPS), this option stays hidden so it never gets in the way.

- **Off by default:** Each app chooses whether it may use the GPU. Turn it on when creating a new app, or later under **App → Settings → Use the server's NVIDIA graphics card**.
- **Survives updates:** The setting stays on across restarts, rebuilds, updates, and rollbacks.
- **CUDA & video encoding included:** Turning it on gives the app CUDA compute, `nvidia-smi`, and hardware video encoding/decoding (NVENC/NVDEC, for example in `ffmpeg` inside a T3 Code app) while keeping every container lock in place.
- **Host setup:** See [NVIDIA GPU Support](06-api-and-operations.md#nvidia-gpu-support) for the driver and toolkit packages required on the server itself.

---

## 4. Approvals

When your AI wants to do something that needs your say, it waits here. There is **one list for all servers**. Each request shows:

- which server and app it is for, and which access key asked
- how risky it is
- the exact command or file content that will run
- for a scheduled task, when it will run

Click **Approve** or **Reject**. The name of the server is on the Approve button. Requests you do not answer expire after 24 hours.

**Long requests must be opened first.** The list shows only the beginning of a long request. **Approve** stays off until you click **Read the full request**. VPSAgent then checks that what you read is what will run. You can always reject without opening it.

**If a server is not reachable**, you cannot decide its requests. Nothing is saved up to run later.

**If the connection is lost while you approve**, the page says the change may or may not have finished. Click **Check what happened** before you try anything again. VPSAgent never repeats a change by itself.

---

## 5. Servers

Each card shows a server's state, use, apps and version. From here you can:

- **Open** the server.
- **Rename** it. Only the name in this dashboard changes.
- **Pause new apps**, so it is not suggested for new ones. Running apps are not touched.
- **Update this server**, when an older version is found.
- **Disconnect** it. You type its name and your password. Its apps, databases, addresses and backups stay as they are.

| State | Meaning |
| :--- | :--- |
| **Connected** | You can manage it from here. |
| **Watch only** | You see its health, but cannot change anything. |
| **Not reachable** | No contact right now. |
| **Restarting**, **Starting its apps**, **Updating** | It is busy and should come back by itself. |
| **Blocked for safety** | Two servers used the same identity, usually after copying a server. Disconnect it and add it again. |

To turn a **Watch only** server into a managed one, sign in on its own dashboard, open **Main server connection** in the menu and turn on **Let the main server manage this server**. For servers from version 0.1.0, see [Upgrade notes](06-api-and-operations.md#moving-from-version-010-with-several-servers).

### Add Server

**Add server** leads you through four steps: give it a name, run one command, compare a code, done. If the window on the new server closes too early, run the same command there again: it shows the same code. You can confirm the code as long as it is valid. You can reload or close the page: unfinished servers are listed under **Servers → Being added**, where you go on or cancel. See [Add another server](01-getting-started.md#5-add-another-server).

---

## 6. Access Keys

An access key lets your AI tool connect. These guides also call it a **Visitor Pass**. All keys are made on the main server, and your AI uses one address for all servers.

For each key you choose:

- **How long it works:** 1 hour, 1 day, 1 week, or until you turn it off.
- **Which servers it can use** (only shown with several servers): **This main server only** (the default), **All servers** (also ones you add later), or **Chosen servers**.
- **What it may do:** Read only, Ask first, Deploy freely, Trusted, or Full admin. The form starts with **Deploy freely**, the quickest way to start. **Ask first** is the safest way to start: every change waits for your approval.
- **Only for certain apps,** if you like. This is possible when the key works on exactly one server.

The key is shown once. Below it you find ready-made instructions for your AI tool and a **Check connection** button. **Turn off** stops a key on every server, cancels its waiting requests and switches off the scheduled tasks it saved without asking you.

See [Connecting Your AI Agent](04-connecting-ai-agents.md) for details.

---

## 7. Activity

A searchable record of what you, your AI and VPSAgent did. Each server keeps its own record. With several servers, click a server in the menu and open its **Activity** tab.

---

## 8. Settings

Choose a group of settings in the row at the top of the page. With one server, they are all together. With several, they are split in two places, and the first line of the page says which servers the settings are for:

| Setting | What it is for | Where, with several servers |
| :--- | :--- | :--- |
| **Account** | Password, two-step login (2FA), sign out all devices | All servers |
| **Alerts** | Messages through Discord, Slack, Telegram or a webhook | All servers |
| **GitHub** | Access to private projects | All servers, plus a copy on each server that needs it |
| **General** | Overload protection, restart or shut down the server, look of the Overview page | Each server |
| **Web address** | Address of the dashboard, Tailscale, base domain for apps | Each server. On managed servers only the base domain for apps |
| **Backups** | Daily encrypted backups to your own storage | Each server. The download of a whole-server backup is on the main server only |
| **Updates** | New versions of VPSAgent | Each server |

**Restart server** and **Shut down** only work when host administration is switched on for that server over SSH.

#### Shutting a server down, and turning it on again

After **Shut down**, the server and all its apps stay offline until someone turns the server on again. Its apps then start by themselves, and the dashboard shows whether they are all back.

- **Rented servers:** turn it on in the control panel of your hosting provider. Make sure you can sign in there *before* you shut down. Most providers keep charging for a server that is off.
- **Your own computers:** use the power button. If the server is managed from a main server **on the same local network**, open its page in the main dashboard and click **Turn server on**. This works from anywhere you can open that dashboard, also over Tailscale. The button only appears if the network card supports it (cable, not Wi-Fi), and some computers also need "Wake on LAN" switched on in their BIOS settings.
- **Tailscale alone cannot turn on a server.** Tailscale is a program on the server, so it is off too. For the same reason the main server cannot turn itself on.

### Signing In, Two-Step Login (2FA) & Signing Out

- **Sign out** ends the sign-in of this browser for good, also for a copy of it. Your other devices stay signed in.
- **Sign out all devices** under **Account** ends every sign-in at once.

#### Two-Step Login (2FA)

Two-step login protects your dashboard with a 6-digit code from an authenticator app (such as 1Password, Bitwarden, Authy, or Google Authenticator) in addition to your password. Turning it on is strongly recommended — especially if you manage several servers from one dashboard.

**To turn it on:**

1. Open **Settings → Account**.
2. In the **Two-step login** card, click **Turn on** and enter your current dashboard password.
3. Scan the QR code with your authenticator app (or copy the setup key manually).
4. Enter the 6-digit code shown in your app and click **Confirm**.
5. **Save your recovery codes right away.** They are shown only once. Each recovery code lets you sign in one time if you lose your phone.

**Managing 2FA later:**

- **Generate new recovery codes:** Under **Settings → Account**, enter your password and a current 6-digit code to replace your old recovery codes with a fresh set.
- **Turn off 2FA:** Enter your password and a current 6-digit code (or a recovery code). Turning 2FA off signs out all other devices immediately.
- **Locked out without your phone or recovery codes?** SSH into your server and run:

  ```bash
  sudo python3 /var/lib/vpsagent/runtime-bridge.py --disable-2fa
  ```

  This turns off two-step login on that server and signs out existing sessions so you can sign in with your password again.

### Changing the Address of the Main Server

Managed servers remember the address they joined with. If you change or remove it under **Web address** (your domain or the Tailscale address), they lose contact. The page tells you how many servers this affects and asks you to confirm.

It is easiest to disconnect those servers first, then change the address, then add them again. If you change the address first, disconnect each one under **Servers** and add it again. A server that has its own password must also be disconnected in its own dashboard, under **Main server connection**. Their apps keep running.

### Alerts

You set up alerts once, on the main server. They cover all managed servers and start with the server's name. You can be told when:

- your AI asks for approval
- an app goes down or is back, or a [sleeping app](#sleeping-apps) cannot wake up
- a managed server has been out of reach for about 5 minutes, or is back
- a new version of an app fails, or a backup fails
- a scheduled task starts to fail, or works again
- someone signs in to the dashboard, or keeps entering a wrong password or code

**Early warnings** tell you before something breaks. Each has its own switch, says what to do, and comes once, not again and again. All are on at first, also after an update from an older version.

| Warning | You get it when | It can come again after |
| :--- | :--- | :--- |
| **The disk is almost full** | a disk is 90% full | it went down to 85% |
| **Short on memory** | memory was at least 90% full for 15 minutes | it was at 85% or less for 15 minutes |
| **A certificate was not renewed** | the certificate behind an `https://` address of your dashboard or an app has less than a week left, has expired or stopped working | there is a new, working one |
| **A new version of VPSAgent is ready** | an update is waiting. While this is on, the server looks for one once a day | the next version is out |
| **The server needs a restart** | Ubuntu or Debian asks for one, usually to finish security fixes | the server has restarted |
| **One of my servers was blocked** | two servers used the same identity, usually because one was copied | you removed it or connected it again |

Certificates that are made to last only a few days are reported when less than a sixth of their time is left. A new address that never had a working certificate is not reported here: its **Domain** page shows what is missing. If a value cannot be measured, for example while VPSAgent updates, nothing is sent and nothing is forgotten.

If one server sends more than 30 alerts in 10 minutes, the rest are held back and you get one message about it. A scheduled task that keeps failing sends one alert, not one for every run. Wrong passwords send one alert after 5 tries in 15 minutes, and wrong codes after 3. After such an alert you hear nothing more about that kind of mistake for an hour. Click **Send test alert** after setting it up. Watch-only servers do not send their alerts here.

---

### Streamer Mode

For showing your dashboard in a stream, video or screenshot. Turn it on at the bottom of the menu. This browser remembers it, and other open tabs of the dashboard switch along.

- Names of servers, apps, projects and keys, and web, email and IP addresses, are replaced with made-up ones. They stay the same until you turn the mode on again.
- Numbers, logs, commands, codes and unknown words become dots. Charts and bars show made-up lines.
- [Agent screens](#agent-screens) are hidden, because they can show anything.
- Text fields show dots, but keep and save the real value. **Copy** buttons copy the real text.
- Links to your own addresses do not open, and you cannot approve AI requests or confirm the code of a new server: you could not read what you agree to.

States such as "Running" stay readable. **The address bar of your browser is not covered**: it shows the address of your dashboard and the short names of apps. Use full screen (F11), or share only the page. The names of downloaded files and pages outside the dashboard are not covered either.

## 9. Built-In Docs

Click **Docs** at the bottom of the menu to read and search all VPSAgent guides right inside the dashboard. You can jump between guides, search across every page at once, copy commands with one click, and follow links straight to related sections without leaving your server.

## 10. Opening a Managed Server Directly

You normally never need this. It is for when the main server is broken, or when you want to change the connection itself. Through an SSH tunnel you first see a link to your main dashboard, with **Emergency access** below it. If the server has its own web address, you can also sign in there as before. A bar at the top reminds you that you are signed in directly on a managed server. See [Emergency access](01-getting-started.md#emergency-access).

**Main server connection** in the menu shows the connection and its state: **Managed**, **Watch only**, **Not finished yet** or **Blocked**. There you can turn management on or off, or disconnect. If the connection is blocked, the page lists the steps to connect again.

---

**Next:** [Connecting Your AI Agent (Remote MCP) →](04-connecting-ai-agents.md)
