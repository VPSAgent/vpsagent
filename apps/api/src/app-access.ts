import { isIP } from "node:net";
import {
  type AppRecord,
  type ExtraDomain,
  type RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
  validateAppPassword,
  validateAppPasswordUser,
  validateAppSlug,
} from "@vpsagent/shared";

/**
 * Passwords on apps. The host keeps the only copy of the hash and puts the password on every
 * route it writes for the app. The store only knows which apps have one. When the two do not
 * agree, the app counts as protected.
 */

export interface AppRoute {
  slug: string;
  domain: string | null;
  extraDomains: readonly ExtraDomain[];
  internalPort: number;
}

/**
 * The only way to change the web addresses of an app. An app with a password is either
 * routed with it or not routed at all.
 */
export async function routeApp(
  store: RegistryStore,
  bridge: RuntimeBridge,
  route: AppRoute,
): Promise<void> {
  const { slug, domain, extraDomains, internalPort } = route;
  const { appPasswords } = store;
  if (domain === null) {
    await bridge.routeCaddy({ slug, domain, extraDomains, internalPort });
    return;
  }
  const isSleepy = store.sleeping.get(slug)?.afterHours != null;
  const address = {
    slug,
    domain,
    extraDomains,
    internalPort,
    ...(isSleepy ? { wakeOnVisit: true } : {}),
  };

  const parentSlug = store.getApp(slug)?.previewOfSlug ?? null;
  if (parentSlug) {
    let parentHasPassword = appPasswords.getUser(parentSlug) !== null;
    if (!parentHasPassword && bridge.appPassword) {
      try {
        const status = await bridge.appPassword({ action: "status", slug: parentSlug });
        if (status.passwordProtected) {
          appPasswords.setUser(parentSlug, status.passwordUser ?? "visitor");
          parentHasPassword = true;
        }
      } catch (err) {
        if (!(err instanceof RuntimeBridgeError && err.statusCode === 501)) throw err;
      }
    }
    if (parentHasPassword) {
      const copied = await callAppPassword(bridge, { action: "copy", slug, copyFrom: parentSlug });
      appPasswords.setUser(slug, copied.passwordUser);
    }
  }

  if (appPasswords.getUser(slug) === null) {
    const result = await bridge.routeCaddy(address);
    // The host remembers a password that this database does not know, for example an older one.
    if (result.passwordProtected) appPasswords.setUser(slug, result.passwordUser ?? "visitor");
    return;
  }
  const result = await bridge.routeCaddy({ ...address, requirePassword: true });
  if (result.passwordProtected === true) return;
  await bridge.routeCaddy({ slug, domain: null, internalPort: route.internalPort });
  throw new RuntimeBridgeError(
    502,
    `This server did not confirm the password of "${slug}", so its web address was switched off to keep the app private. Update VPSAgent, then save the address again.`,
  );
}

type AppPasswordInput = Parameters<NonNullable<RuntimeBridge["appPassword"]>>[0];

function callAppPassword(bridge: RuntimeBridge, input: AppPasswordInput) {
  if (!bridge.appPassword) {
    throw new RuntimeBridgeError(
      501,
      "The host Runtime Bridge needs a one-time update before an app can have a password.",
    );
  }
  return bridge.appPassword(input);
}

export type AppPasswordState =
  | "on"
  | "off"
  /** It was on, but the host no longer has it, for example after a move to a new server. */
  | "missing"
  /** The host part of VPSAgent is too old for this. */
  | "unavailable";

export interface AppAccessInfo {
  /** This server's own public IP address, for the DNS instructions. */
  serverIp: string | null;
  password: {
    state: AppPasswordState;
    user: string | null;
    /** The main app whose password this preview has. It can only be changed there. */
    fromApp: string | null;
  };
}

export class AppAccess {
  readonly serverIp: string | null;

  constructor(
    private readonly store: RegistryStore,
    private readonly bridge: RuntimeBridge,
    configuredIp: string | undefined,
  ) {
    const ip = configuredIp?.trim() ?? "";
    this.serverIp = isIP(ip) ? ip : null;
  }

  async read(slugRaw: string): Promise<AppAccessInfo> {
    const app = this.getApp(slugRaw);
    return {
      serverIp: this.serverIp,
      password: { ...(await this.readState(app.slug)), fromApp: this.passwordOwner(app) },
    };
  }

  /** Turns the password on, or replaces it. The previews of the app get the same one. */
  async setPassword(slugRaw: string, input: { user: string; password: string }): Promise<AppRecord> {
    const app = this.getChangeableApp(slugRaw);
    const { slug } = app;
    const user = validateAppPasswordUser(input.user);
    const password = validateAppPassword(input.password, { user, slug });
    const alsoSlugs = this.previewsOf(slug);
    try {
      const saved = await callAppPassword(this.bridge, {
        action: "set",
        slug,
        user,
        password,
        alsoSlugs,
      });
      if (!saved.passwordProtected) {
        throw new RuntimeBridgeError(502, `This server did not confirm the password of "${slug}".`);
      }
    } catch (err) {
      // After a lost answer the password may be on already, and then the page must say so.
      await this.readState(slug).catch(() => undefined);
      throw err;
    }
    for (const covered of [slug, ...alsoSlugs]) this.store.appPasswords.setUser(covered, user);
    // Previews that were created in the meantime.
    for (const late of this.previewsOf(slug)) {
      if (alsoSlugs.includes(late)) continue;
      await callAppPassword(this.bridge, { action: "copy", slug: late, copyFrom: slug });
      this.store.appPasswords.setUser(late, user);
    }
    this.store.recordAudit({
      actor: "user",
      action: "set_app_password",
      targetSlug: slug,
      summary: app.passwordProtected
        ? `Changed the password that visitors of "${slug}" need`
        : `Turned on a password for visitors of "${slug}"`,
      riskLevel: "medium",
    });
    return this.store.getApp(slug)!;
  }

  async removePassword(slugRaw: string): Promise<AppRecord> {
    const { slug } = this.getChangeableApp(slugRaw);
    const alsoSlugs = this.previewsOf(slug);
    const left = await callAppPassword(this.bridge, { action: "remove", slug, alsoSlugs });
    if (left.passwordProtected) {
      throw new RuntimeBridgeError(502, `This server did not remove the password of "${slug}".`);
    }
    for (const covered of [slug, ...alsoSlugs]) this.store.appPasswords.setUser(covered, null);
    this.store.recordAudit({
      actor: "user",
      action: "remove_app_password",
      targetSlug: slug,
      summary: `Turned off the password for visitors of "${slug}"`,
      riskLevel: "high",
    });
    return this.store.getApp(slug)!;
  }

  private getApp(slugRaw: string): AppRecord {
    const slug = validateAppSlug(slugRaw);
    const app = this.store.getApp(slug);
    if (!app) throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
    return app;
  }

  private getChangeableApp(slugRaw: string): AppRecord {
    const app = this.getApp(slugRaw);
    const owner = this.passwordOwner(app);
    if (owner) {
      throw new RuntimeBridgeError(
        400,
        `This preview has the password of its main app. Change it on the Address page of "${owner}".`,
      );
    }
    return app;
  }

  private passwordOwner(app: AppRecord): string | null {
    const parent = app.previewOfSlug;
    return parent && this.store.appPasswords.getUser(parent) !== null ? parent : null;
  }

  private previewsOf(slug: string): string[] {
    return this.store.listPreviewsForApp(slug).map((preview) => preview.slug);
  }

  private async readState(slug: string): Promise<{ state: AppPasswordState; user: string | null }> {
    const { appPasswords } = this.store;
    const known = appPasswords.getUser(slug);
    try {
      const host = await callAppPassword(this.bridge, { action: "status", slug });
      if (host.passwordProtected) {
        if (host.passwordUser !== known) appPasswords.setUser(slug, host.passwordUser);
        return { state: "on", user: host.passwordUser };
      }
      return { state: known === null ? "off" : "missing", user: known };
    } catch (err) {
      const isOutdated = err instanceof RuntimeBridgeError && err.statusCode === 501;
      if (isOutdated) return { state: "unavailable", user: known };
      throw err;
    }
  }
}
