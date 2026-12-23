import {
  type RegistryStore,
  type RuntimeAddressCheck,
  type RuntimeBridge,
  RuntimeBridgeError,
  validateAppSlug,
} from "@vpsagent/shared";

export interface AddressCheck extends RuntimeAddressCheck {
  /** One or two plain sentences: what was seen and what to do about it. */
  message: string;
}

export interface AddressChecks {
  checkedAt: string;
  addresses: AddressCheck[];
}

/**
 * Checks every saved web address of an app. The host visits them and looks for a sign that
 * only its own web server adds, so a parked domain never counts as working.
 */
export async function checkAddresses(
  store: RegistryStore,
  bridge: RuntimeBridge,
  slugRaw: string,
  serverIp: string | null,
): Promise<AddressChecks> {
  const slug = validateAppSlug(slugRaw);
  const app = store.getApp(slug);
  if (!app) throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
  const saved = app.domain
    ? [{ domain: app.domain, redirect: false }, ...app.extraDomains]
    : [];

  let seen = new Map<string, RuntimeAddressCheck>();
  let missingReason = "not_routed";
  if (saved.length > 0) {
    try {
      if (!bridge.checkAppAddresses) throw new RuntimeBridgeError(501, "Needs an update.");
      const { addresses } = await bridge.checkAppAddresses(slug, serverIp, {
        expectPassword: app.passwordProtected,
      });
      seen = new Map(addresses.map((address) => [address.domain, address]));
    } catch (err) {
      if (!(err instanceof RuntimeBridgeError && err.statusCode === 501)) throw err;
      missingReason = "needs_update";
    }
  }
  return {
    checkedAt: new Date().toISOString(),
    addresses: saved.map(({ domain, redirect }) => {
      const rawCheck: RuntimeAddressCheck = seen.get(domain) ?? {
        domain,
        redirect,
        state: "unknown",
        reason: missingReason,
        pointsTo: [],
      };
      const check: RuntimeAddressCheck =
        app.passwordProtected &&
        !rawCheck.redirect &&
        rawCheck.state === "working" &&
        rawCheck.reason !== "asks_password"
          ? { ...rawCheck, state: "unprotected", reason: "no_password" }
          : rawCheck;
      return { ...check, message: describe(check, app.domain ?? domain, serverIp) };
    }),
  };
}

function describe(check: RuntimeAddressCheck, main: string, serverIp: string | null): string {
  const ips = check.pointsTo.join(", ");
  const target = serverIp ?? "this server’s IP address";
  const type = serverIp?.includes(":") ? "AAAA" : "A";
  const seeYourself = "Open the address yourself to see.";
  const changed = "Changes can take from a few minutes to a day.";
  switch (check.reason) {
    case "ok":
      return "Visitors reach the app over a secure connection.";
    case "asks_password":
      return "Visitors reach the app after they enter the password.";
    case "app_down":
      return "The address leads here, but the app itself does not answer right now. Look at its logs.";
    case "forwards":
      return `Visitors are forwarded to ${main}.`;
    case "forwards_elsewhere":
      return `Visitors are forwarded to ${main}, but by another service and not by this server.`;
    case "no_password":
      return "This address shows the app WITHOUT asking for the password. Set the password again.";
    case "no_record":
      return `There is no DNS record for this name yet. Add one of type ${type} with ${target}. ${changed}`;
    case "other_ip":
      return `It leads to ${ips}, which is not this server. Change its DNS record to ${target}. ${changed}`;
    case "other_site":
      return `Another website answers there, not your app. Change its DNS record to ${target}. ${changed}`;
    case "private_ip":
      return `It leads to ${ips}, a private address that visitors cannot reach. Change its DNS record to ${target}.`;
    case "mixed":
      return `Some of its DNS records lead elsewhere: ${ips}. Remove those, so that every visitor gets here.`;
    case "proxy_no_server":
      return `Cloudflare answers, but it cannot reach your server. Check that the IP address there is ${target}.`;
    case "proxy_tls":
      return "Cloudflare cannot make a secure connection to this server yet. Wait a few minutes, then check again.";
    case "proxy_unencrypted":
      return "The service in front of this server (such as Cloudflare) connects without encryption, so visitors go round in circles. Set its encryption mode to “Full (strict)”.";
    case "proxy_blocked":
      return `Cloudflare stopped the check, so we cannot tell. ${seeYourself}`;
    case "not_ready":
      return "The name leads here, but the secure connection is not ready. After saving this takes a few minutes. If it stays like this, make sure ports 80 and 443 are open.";
    case "not_ready_or_elsewhere":
      return "There is no secure connection yet. Either it is still being set up, or the name does not lead to this server.";
    case "wrong_forward":
      return `The address leads here, but it does not forward to ${main}. Save the addresses again.`;
    case "unexpected_answer":
      return "This server answers, but not with your app. Save the address again.";
    case "own_name":
      return `This server uses this name for itself, so it cannot check it from here. ${seeYourself}`;
    case "port_closed":
      return `The name leads here, but port 443 did not answer. Make sure it is open in your firewall. ${seeYourself}`;
    case "no_marker":
      return `Something answers there, but we cannot tell whether it is this server. ${seeYourself}`;
    case "dns_failed":
      return "The name could not be looked up right now. Check again in a moment.";
    case "not_routed":
      return "This address is saved, but not switched on. Save it again while the app is running.";
    case "needs_update":
      return "VPSAgent on this server must finish its update before it can check addresses.";
    default:
      return `There was no answer in time, so we cannot tell. ${seeYourself}`;
  }
}
