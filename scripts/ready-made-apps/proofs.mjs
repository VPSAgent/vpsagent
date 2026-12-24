// For each ready-made app: how to save something in it the way its owner would, and how to
// see later that it is still there. Addresses and answers were read from each app's source
// code at the pinned version.
//
// `request(path, { method, headers, body })` answers `{ status, headers, text }`.
// `owner` holds `password` (made up for this check) and `secrets` (made up by VPSAgent).

const KEPT_NAME = "vpsagent-kept";
const KEPT_EMAIL = "kept@example.com";
const JSON_TYPE = { "content-type": "application/json" };
const FORM_TYPE = { "content-type": "application/x-www-form-urlencoded" };

/** Fails with the place and the HTTP status only: an answer's text could hold a secret. */
function expectStatus(answer, what, accepted = [200]) {
  if (!accepted.includes(answer.status)) {
    throw new Error(`${what} answered with HTTP ${answer.status}.`);
  }
  return answer;
}

function expectKept(found, what) {
  if (!found) throw new Error(`${what} is gone.`);
}

function parseJson(answer, what) {
  try {
    return JSON.parse(answer.text);
  } catch {
    throw new Error(`${what} did not answer with readable data.`);
  }
}

const getJson = async (request, path, what, headers = {}) =>
  parseJson(expectStatus(await request(path, { headers }), what), what);

const postJson = (request, path, body, headers = {}) =>
  request(path, {
    method: "POST",
    headers: { ...JSON_TYPE, ...headers },
    body: JSON.stringify(body),
  });

/** Uptime Kuma talks over Socket.IO; its plain-HTTP form needs no extra library. */
async function kumaCall(request, event, ...args) {
  const base = "/socket.io/?EIO=4&transport=polling";
  const opened = expectStatus(await request(base), "Uptime Kuma's connection");
  const { sid } = parseJson({ text: opened.text.replace(/^0/, "") }, "Uptime Kuma's connection");
  const session = `${base}&sid=${encodeURIComponent(sid)}`;
  const send = async (packet) =>
    expectStatus(
      await request(session, {
        method: "POST",
        headers: { "content-type": "text/plain;charset=UTF-8" },
        body: packet,
      }),
      `Uptime Kuma's "${event}"`,
    );
  await send("40");
  let asked = false;
  for (let round = 0; round < 40; round += 1) {
    const { text } = expectStatus(await request(session), `Uptime Kuma's "${event}"`);
    const packets = text.split("\u001e");
    if (packets.includes("2")) await send("3");
    const answer = packets.find((packet) => packet.startsWith("431"));
    if (answer) {
      const [reply] = parseJson({ text: answer.slice(3) }, `Uptime Kuma's "${event}"`);
      await send("1");
      return reply;
    }
    // Uptime Kuma greets every visitor first. A question sent before that would be lost.
    if (!asked && packets.some((packet) => packet.startsWith("42"))) {
      await send(`421${JSON.stringify([event, ...args])}`);
      asked = true;
    }
  }
  throw new Error(`Uptime Kuma never answered "${event}".`);
}

async function vaultwardenAdmin(request, { secrets }) {
  const answer = expectStatus(
    await request("/admin", {
      method: "POST",
      headers: FORM_TYPE,
      body: new URLSearchParams({ token: secrets.ADMIN_TOKEN }).toString(),
    }),
    "Vaultwarden's admin sign-in",
  );
  const cookie = /VW_ADMIN=[^;,\s]+/.exec(answer.headers["set-cookie"] ?? "")?.[0];
  if (!cookie) throw new Error("Vaultwarden did not accept the admin page password.");
  return { cookie };
}

const minifluxLogin = ({ secrets }) => ({
  authorization: `Basic ${Buffer.from(`admin:${secrets.ADMIN_PASSWORD}`).toString("base64")}`,
});

export const PROOFS = {
  "uptime-kuma": {
    async save(request, { password }) {
      const reply = await kumaCall(request, "setup", "owner", password);
      if (reply?.ok !== true) throw new Error("Uptime Kuma did not create the first account.");
    },
    async check(request, { password }) {
      const reply = await kumaCall(request, "login", { username: "owner", password, token: "" });
      expectKept(reply?.ok === true, "The Uptime Kuma account");
      const second = await kumaCall(request, "setup", "stranger", password);
      if (second?.ok !== false) throw new Error("A stranger could create a second first account.");
    },
  },
  vaultwarden: {
    async save(request, owner) {
      const admin = await vaultwardenAdmin(request, owner);
      expectStatus(
        await postJson(request, "/admin/invite", { email: KEPT_EMAIL }, admin),
        "Vaultwarden's invitation",
      );
    },
    async check(request, owner) {
      // With SMTP off and invitations on, Vaultwarden keeps the registration form visible
      // for invited users, so verify directly that an uninvited stranger cannot sign up.
      const stranger = await postJson(request, "/identity/accounts/register/send-verification-email", {
        email: "stranger@example.com",
      });
      if (stranger.status !== 400) {
        throw new Error("Vaultwarden lets strangers sign up.");
      }
      const admin = await vaultwardenAdmin(request, owner);
      const users = await getJson(request, "/admin/users", "Vaultwarden's user list", admin);
      expectKept(
        Array.isArray(users) && users.some((user) => user?.email === KEPT_EMAIL),
        "The invited Vaultwarden user",
      );
    },
    /** The app must know its own address: it is part of every link it makes. */
    async checkAddress(request, address) {
      const config = await getJson(request, "/api/config", "Vaultwarden's settings");
      if (config?.environment?.vault !== address) {
        throw new Error("Vaultwarden does not use its new address.");
      }
    },
  },
  miniflux: {
    async save(request, owner) {
      expectStatus(
        await postJson(request, "/v1/categories", { title: KEPT_NAME }, minifluxLogin(owner)),
        "Miniflux's new category",
        [200, 201],
      );
    },
    async check(request, owner) {
      const headers = minifluxLogin(owner);
      const list = await getJson(request, "/v1/categories", "Miniflux's categories", headers);
      expectKept(
        Array.isArray(list) && list.some((category) => category?.title === KEPT_NAME),
        "The saved Miniflux category",
      );
    },
  },
  "actual-budget": {
    async save(request, { password }) {
      expectStatus(
        await postJson(request, "/account/bootstrap", { password }),
        "Actual Budget's first password",
      );
    },
    async check(request, { password }) {
      const state = await getJson(request, "/account/needs-bootstrap", "Actual Budget's state");
      expectKept(state?.data?.bootstrapped === true, "The Actual Budget password");
      const answer = await postJson(request, "/account/login", { password });
      const login = parseJson(expectStatus(answer, "Actual Budget's sign-in"), "Actual Budget");
      expectKept(Boolean(login?.data?.token), "The Actual Budget password");
    },
  },
  trilium: {
    async save(request, { password }, { sleep }) {
      expectStatus(
        await postJson(request, "/api/setup/new-document?skipDemoDb=true", {}),
        "Trilium's new notebook",
        [200, 201, 204],
      );
      const isReady = async () =>
        (await getJson(request, "/api/setup/status", "Trilium's state")).isInitialized === true;
      for (let round = 0; !(await isReady()); round += 1) {
        if (round >= 60) throw new Error("Trilium did not finish its first start.");
        await sleep(1000);
      }
      expectStatus(
        await request("/set-password", {
          method: "POST",
          headers: FORM_TYPE,
          body: new URLSearchParams({ password1: password, password2: password }).toString(),
        }),
        "Trilium's first password",
        [200, 302, 303],
      );
    },
    async check(request, { password }) {
      const state = await getJson(request, "/api/setup/status", "Trilium's state");
      expectKept(state?.isInitialized === true, "The Trilium notebook");
      const answer = await postJson(request, "/api/login/token", { password });
      const login = parseJson(expectStatus(answer, "Trilium's sign-in", [200, 201]), "Trilium");
      expectKept(Boolean(login?.token), "The Trilium password");
    },
  },
};
