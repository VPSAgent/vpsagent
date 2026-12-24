/**
 * Ready-made apps: what the server offers, and what its owner still has to do. The answers
 * can come from another server, so everything is checked before it is shown.
 */

export interface ReadyMadeApp {
  id: string;
  name: string;
  summary: string;
  homepage: string;
  licence: string;
  version: string;
  memoryMb: number;
  databases: string[];
  imageDiskMb: number;
  startsPrivate?: boolean;
}

export interface FirstSteps {
  name: string;
  summary: string;
  homepage: string;
  licence: string;
  steps: string[];
  passwordLabel: string | null;
  installedVersion: string | null;
  offeredVersion: string;
  update: "none" | "normal" | "major" | "newer";
}

export interface ReadyMadeDraft {
  template: string;
  name: string;
  slug: string;
  domain: string;
  noDomain: boolean;
  /** Fields the owner typed in themselves; choosing another app leaves those alone. */
  typed: { name?: true; slug?: true };
}

export const EMPTY_DRAFT: ReadyMadeDraft = {
  template: "",
  name: "",
  slug: "",
  domain: "",
  noDomain: false,
  typed: {},
};

type Fields = Record<string, unknown>;
const isText = (value: unknown, max = 500): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;
const areTexts = (list: unknown, max: number): list is string[] =>
  Array.isArray(list) && list.length <= max && list.every((text) => isText(text, 1000));
const isSize = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
/** Never a `javascript:` link from a server that was broken into. */
const isWebsite = (value: unknown): value is string => isText(value) && /^https:\/\//.test(value);

const isAbout = (row: Fields) =>
  isText(row["name"], 100) &&
  isText(row["summary"]) &&
  isWebsite(row["homepage"]) &&
  isText(row["licence"], 60);

function isReadyMadeApp(row: unknown): row is ReadyMadeApp {
  if (typeof row !== "object" || row === null) return false;
  const app = row as Fields;
  return (
    isAbout(app) &&
    isText(app["id"], 64) &&
    isText(app["version"], 40) &&
    isSize(app["memoryMb"]) &&
    isSize(app["imageDiskMb"]) &&
    areTexts(app["databases"], 5)
  );
}

export function readShelf(raw: unknown): ReadyMadeApp[] {
  const apps = (raw as { apps?: unknown } | null)?.apps;
  if (!Array.isArray(apps)) throw new Error("The list of ready-made apps could not be read.");
  return apps.slice(0, 100).filter(isReadyMadeApp);
}

export function readFirstSteps(raw: unknown): FirstSteps {
  const page = raw as Fields | null;
  if (
    typeof page !== "object" ||
    page === null ||
    !isAbout(page) ||
    !areTexts(page["steps"], 20) ||
    !isText(page["offeredVersion"], 40) ||
    !(page["installedVersion"] === null || isText(page["installedVersion"], 40)) ||
    !(page["passwordLabel"] === null || isText(page["passwordLabel"], 200)) ||
    !["none", "normal", "major", "newer"].includes(page["update"] as string)
  ) {
    throw new Error("The first steps of this app could not be read.");
  }
  return page as unknown as FirstSteps;
}

export function readFirstPassword(raw: unknown): { label: string; password: string } {
  const { label, password } = (raw ?? {}) as Fields;
  if (!isText(label, 200) || !isText(password, 500)) {
    throw new Error("The password could not be read.");
  }
  return { label, password };
}

const size = (mb: number) => (mb >= 1024 ? `${Math.round(mb / 102.4) / 10} GB` : `${mb} MB`);

/** "Needs 512 MB of memory and 500 MB of disk. Brings its own database (Postgres)." */
export function describeNeeds(app: ReadyMadeApp): string {
  return `Needs ${size(app.memoryMb)} of memory and ${size(app.imageDiskMb)} of disk. ${
    app.databases.length > 0
      ? `Brings its own database (${app.databases.join(" and ")}).`
      : "No extra database needed."
  }`;
}

/** What to send for a launch, or the reason why something is still missing. */
export function readDraft(
  draft: ReadyMadeDraft,
  appsBaseDomain: string | null,
): { problem: string } | { launch: ReadyMadeLaunch } {
  if (!draft.template) return { problem: "Choose an app first." };
  const domain = draft.domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[/?#].*$/, "");
  if (!domain && !draft.noDomain && !appsBaseDomain) {
    return {
      problem:
        "Enter the web address the app should get, or tick “Give it an address later”.",
    };
  }
  return {
    launch: {
      template: draft.template,
      slug: draft.slug.trim().toLowerCase(),
      ...(draft.name.trim() ? { name: draft.name.trim() } : {}),
      ...(draft.noDomain ? { noDomain: true, domain: null } : domain ? { domain } : {}),
      createOnly: true,
    },
  };
}

export interface ReadyMadeLaunch {
  template: string;
  slug: string;
  name?: string;
  domain?: string | null;
  noDomain?: boolean;
  createOnly?: boolean;
  allowMajorUpdate?: boolean;
}

/** Without the long fingerprint behind the version, which only computers read. */
export const shortImage = (image: string): string => image.replace(/@sha256:[0-9a-f]{64}$/, "");

/** Version, port and database of a ready-made app are fixed; T3 Code is built from GitHub. */
export const isReadyMade = (app: {
  sourceType: string;
  runtimeOptions?: { template: string | null } | undefined;
}): boolean => app.sourceType === "image" && Boolean(app.runtimeOptions?.template);
