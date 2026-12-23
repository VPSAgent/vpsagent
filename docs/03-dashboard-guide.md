# Dashboard User Guide

This guide follows the pages of the dashboard. If you have one server, you see a simple menu for that server. As soon as you add a second one, the same dashboard shows all of them.

---

## 1. Finding Your Way

### With one server

| Menu part | Pages |
| :--- | :--- |
| **Server** | Overview, Monitor, Apps |
| **AI agents** | Approvals, Access keys, Activity |
| **At the bottom** | Add server, Settings |

Server names and server choices stay hidden, because there is nothing to choose.

### With several servers

At the top of the menu is the **server switcher**. It decides what the menu below it shows:

- **All servers:** Home, Apps, Approvals, Servers, Access keys, Activity and Settings. These pages cover everything at once.
- **One server:** Overview, Monitor, Apps, Activity and Settings of that server. Its name is shown on the page, so you always know where you are.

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
   - If the project has a `Dockerfile` (a build recipe), VPSAgent uses it. Otherwise it recognizes **Next.js, Vite, Node.js, Python or plain web pages** and builds a safe image itself.
   - If you set a base domain for apps (for example `apps.yourdomain.com`), a new app gets `https://<name>.apps.yourdomain.com` unless you choose another address or none. Each server has its own base domain.
   - Private projects need GitHub access on the server that builds them. If only the main server has it, the form offers to copy it.
2. **A Docker image** (a ready-made app), for example `ghcr.io/your-org/app:latest`.

You can add a private **Postgres** database or **Redis** storage. Neither is reachable from the internet, and VPSAgent creates the passwords.

### The Page of an App

At the top: **Start / Stop**, **Restart**, **Rebuild**, **Go back a version** (when an earlier working version is saved) and **Delete**.

| Section | What you can do |
| :--- | :--- |
| **Versions** | Follow a build step by step and read earlier build logs. |
| **Previews** | Try out a branch of a GitHub app at a temporary address. It deletes itself after the time you choose. |
| **Pairing** | Only for T3 Code apps: create a one-time link to connect a device. |
| **Logs** | Read recent messages from the app. Passwords and tokens are removed. |
| **Tasks** | Run a command inside the app at set times. See [Scheduled tasks](#scheduled-tasks). |
| **Address** | Connect your own domain with automatic `https://`, or remove it to keep the app private. One app can have [several addresses](#several-addresses-for-one-app). |
| **Variables** | Add or change settings and secrets of the app. Secrets are stored encrypted. |
| **Health** | See whether the app answers and is safely separated from others. Turn **Restart automatically** on or off. |
| **Settings** | Change limits, port, branch or image, add a database, turn on updates after every GitHub push, and save, check or restore **recovery points**. |

An app's download backup is only available on the main server for now. On other servers, use recovery points (see [Backups](06-api-and-operations.md#2-backups-restore--password-recovery)).

#### Several Addresses for One App

Under **Address**, an app has one **main web address** and up to 10 more. Click **Add an address** and choose what it does:

- **Shows the app:** visitors see the app at this address too.
- **Forwards to the main address:** visitors are sent on to the same page at the main address. This is the usual choice for `www.yourdomain.com`.

Every address needs its own DNS record pointing to the server. An address can belong to only one app. If you change an address that forwards, browsers that used it before can take up to an hour to notice.

On a managed server with an older version, the page offers one address until you update that server.

#### Scheduled Tasks

A task runs a command inside the app by itself, for example to send a report every morning or clean up every night. The app must be running. Under **Tasks**, click **Add a task** and fill in:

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

A searchable record of what you, your AI and VPSAgent did. Each server keeps its own record, so with several servers you choose one first.

---

## 8. Settings

With one server, all settings are in one list. With several, they are split in two places:

| Setting | What it is for | Where, with several servers |
| :--- | :--- | :--- |
| **Account** | Password, two-step login (2FA), sign out all devices | All servers |
| **Alerts** | Messages through Discord, Slack, Telegram or a webhook | All servers |
| **GitHub** | Access to private projects | All servers, plus a copy on each server that needs it |
| **Access keys** | Opens the page described above | All servers |
| **General** | Chart display, overload protection, restart the server | Each server |
| **Network** | Address of the dashboard, Tailscale, base domain for apps | Each server. On managed servers only the base domain for apps |
| **Backups** | Daily encrypted backups to your own storage | Each server. The download of a whole-server backup is on the main server only |
| **Updates** | New versions of VPSAgent | Each server |

**Restart server** only works when host administration is switched on for that server over SSH.

### Changing the Address of the Main Server

Managed servers remember the address they joined with. If you change or remove it under **Network** (your domain or the Tailscale address), they lose contact. The page tells you how many servers this affects and asks you to confirm.

It is easiest to disconnect those servers first, then change the address, then add them again. If you change the address first, disconnect each one under **Servers** and add it again. A server that has its own password must also be disconnected in its own dashboard, under **Main server connection**. Their apps keep running.

### Alerts

You set up alerts once, on the main server. They cover all managed servers and start with the server's name. You can be told when:

- your AI asks for approval
- an app goes down or is back
- a managed server has been out of reach for about 5 minutes, or is back
- a new version of an app fails, or a backup fails
- a scheduled task starts to fail, or works again

If one server sends more than 30 alerts in 10 minutes, the rest are held back and you get one message about it. A scheduled task that keeps failing sends one alert, not one for every run. Click **Send test alert** after setting it up. Watch-only servers do not send their alerts here.

---

## 9. Opening a Managed Server Directly

You normally never need this. It is for when the main server is broken, or when you want to change the connection itself. Through an SSH tunnel you first see a link to your main dashboard, with **Emergency access** below it. If the server has its own web address, you can also sign in there as before. A bar at the top reminds you that you are signed in directly on a managed server. See [Emergency access](01-getting-started.md#emergency-access).

**Main server connection** in the menu shows the connection and its state: **Managed**, **Watch only**, **Not finished yet** or **Blocked**. There you can turn management on or off, or disconnect. If the connection is blocked, the page lists the steps to connect again.

---

**Next:** [Connecting Your AI Agent (Remote MCP) →](04-connecting-ai-agents.md)
