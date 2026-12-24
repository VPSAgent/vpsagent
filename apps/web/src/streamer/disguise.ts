/**
 * Hides private data in text that is about to be shown.
 *
 * It works the safe way round: only words that are part of the dashboard's own wording stay
 * readable. Names and addresses get a made-up stand-in, everything else becomes dots. A field
 * that nobody thought of is therefore hidden, not shown.
 */

export interface OwnWording {
  /** Every word the dashboard itself uses, in lower case. */
  words: Iterable<string>;
  /** Fixed texts with a number in them, such as "15 minutes (default)". */
  phrases: Iterable<string>;
  /** Public addresses the dashboard mentions, such as "github.com". */
  hosts: Iterable<string>;
}

export interface Disguise {
  /** Text with stand-ins and dots. */
  text(value: string): string;
  /** Only dots: for logs, commands, passwords and codes. */
  dots(value: string): string;
  /** Remembers the names in a server's answer, so they get a stand-in instead of dots. */
  learn(data: unknown): void;
  /** Wording that is public although it comes from a server, such as the app catalogue. */
  trust(data: unknown): void;
}

export const HIDDEN_WORD = "••••";
export const HIDDEN_NUMBER = "••";

const FIRST =
  "amber autumn brave bright calm clever cobalt copper coral cosmic crimson dapper eager early fancy fuzzy gentle golden happy hidden honest icy ivory jolly kind lively lucky lunar mellow merry mighty misty noble olive polar proud quick quiet rapid rosy royal rustic sandy scarlet shiny silent silver snowy solar spicy stormy sunny swift tidy tiny urban velvet violet vivid wild windy witty young zesty".split(
    " ",
  );
const SECOND =
  "badger beacon beaver birch bison breeze brook canyon cedar cherry comet condor coyote crane creek dolphin eagle ember falcon fern finch forest fox gecko glacier harbor hazel heron island jaguar koala lagoon lemur lynx maple marten meadow moose nebula ocean orchid osprey otter owl panda pebble pepper pine planet puffin rabbit raven reef river robin salmon sparrow spruce thistle tiger tulip turtle walnut willow".split(
    " ",
  );

/** Fields of a server's answer that hold a name somebody chose. */
const NAME_FIELDS = new Set([
  "accountLogin",
  "allowedSlugs",
  "app",
  "appSlug",
  "branch",
  "bucket",
  "changedBuildTimeKeys",
  "changedBy",
  "changedNames",
  "credentialLabel",
  "defaultBranch",
  "envExampleKeys",
  "envKey",
  "fromApp",
  "fullName",
  "gitBranch",
  "hostname",
  "image",
  "key",
  "label",
  "missingEnvKeys",
  "name",
  "owner",
  "prefix",
  "previewBranch",
  "previewOfSlug",
  "previousImage",
  "replacesServer",
  "resolvedBranch",
  "serverName",
  "slug",
  "suggestedName",
  "suggestedSlug",
  "tailnetName",
  "targetSlug",
  "tokenName",
  "user",
]);
/** Lists of names by id, for example server id to server name. */
const NAME_LISTS = new Set(["serverLabels"]);
/** Names in here are those of programs. They stay out, or "docker" would get a stand-in. */
const SKIPPED_FIELDS = new Set(["topProcesses"]);

/** Names so ordinary that they give nothing away and also occur in the dashboard's own text. */
const ORDINARY = new Set(
  "admin api app apps backup backups data database db default dev docker git github home latest main master mcp node postgres preview production redis release server servers site staging task tasks test tests user users vpsagent web website worker".split(
    " ",
  ),
);
const ORDINARY_NAMES = new Set(["main server", "this server"]);

const FILE_ENDINGS = new Set(
  "cfg conf css csv dockerfile env gz html js json jsx lock log md mjs py service sh sock socket sql sqlite tar toml ts tsx txt xml yaml yml zip".split(
    " ",
  ),
);
const UNIT = /^(\d+)(ms|s|m|h|d|kb|mb|gb|tb|kib|mib|gib|x)$/i;

const EMAIL = String.raw`[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*`;
const IPV4 = String.raw`(?<![\p{L}\p{N}.])(?:\d{1,3}\.){3}\d{1,3}(?![\p{L}\p{N}]|\.\d)`;
const IPV6 = String.raw`(?<![\p{L}\p{N}:])(?=[0-9a-f:]*(?:::|(?:[0-9a-f]+:){4}))[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?![\p{L}\p{N}:])`;
const HOST = String.raw`(?<![\p{L}\p{N}])[\p{L}\p{N}](?:[\p{L}\p{N}_-]*[\p{L}\p{N}])?(?:\.[\p{L}\p{N}](?:[\p{L}\p{N}_-]*[\p{L}\p{N}])?)*\.(?:xn--[\p{L}\p{N}-]+|\p{L}{2,})(?![\p{L}\p{N}])`;
/** A key or password: long, without spaces, with digits and letters in it. */
const SECRET = String.raw`(?<![\p{L}\p{N}_+=-])(?=[\p{L}_+=-]*\d)(?=[\d_+=-]*\p{L})[\p{L}\p{N}_+=-]{24,}`;
const NUMBER = String.raw`(?<![\p{L}\p{N}])\d+(?:[.,:]\d+)*(?![\p{L}\p{N}])`;
const WORD = String.raw`[\p{L}\p{M}\p{N}]+`;

const escapeRegExp = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
const plain = (name: string) => name.toLowerCase().replace(/[\s_-]+/g, "-");

function hash(text: string): number {
  let value = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    value = Math.imul(value ^ text.charCodeAt(i), 0x01000193) >>> 0;
  }
  // Spreads the last characters over all bits, so "app-1" and "app-2" look unrelated.
  value = Math.imul(value ^ (value >>> 15), 0x2c1b3c6d) >>> 0;
  return (value ^ (value >>> 13)) >>> 0;
}

/** Two words that belong to this value as long as `seed` stays the same. */
function createStandIns(seed: string) {
  const given = new Map<string, string>();
  const taken = new Set<string>();
  return (key: string): string => {
    const known = given.get(key);
    if (known) return known;
    const total = FIRST.length * SECOND.length;
    const start = hash(`${seed}|${key}`) % total;
    let standIn = "";
    for (let step = 0; step < total; step++) {
      const at = (start + step) % total;
      standIn = `${FIRST[at % FIRST.length]}-${SECOND[Math.floor(at / FIRST.length)]}`;
      if (!taken.has(standIn)) break;
    }
    given.set(key, standIn);
    taken.add(standIn);
    return standIn;
  };
}

/** Writes "amber-fox" the way the real name is written: "Amber Fox", "AMBER_FOX". */
function writtenLike(standIn: string, real: string): string {
  if (/_/.test(real) && real === real.toUpperCase()) return standIn.toUpperCase().replace("-", "_");
  if (/_/.test(real)) return standIn.replace("-", "_");
  if (/\s/.test(real) || /^\p{Lu}/u.test(real)) {
    return standIn
      .split("-")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ");
  }
  return standIn;
}

export function createDisguise(own: OwnWording, seed: string): Disguise {
  const words = new Set([...own.words, ...FIRST, ...SECOND]);
  const phrases = new Set(own.phrases);
  const hosts = new Set(own.hosts);
  const standInFor = createStandIns(seed);
  const names = new Map<string, Set<string>>();
  const addresses = new Map<string, string>();
  let pattern: RegExp | null = null;
  let shown = new Map<string, string>();

  const isOwnWord = (word: string) => words.has(word.toLowerCase());

  const addName = (part: string) => {
    const name = part.trim();
    if (name.length < 2 || name.length > 100 || !/\p{L}/u.test(name)) return;
    const lower = name.toLowerCase();
    if (ORDINARY.has(lower) || ORDINARY_NAMES.has(lower)) return;
    const spellings = names.get(lower);
    if (spellings?.has(name)) return;
    if (spellings) spellings.add(name);
    else names.set(lower, new Set([name]));
    pattern = null;
    shown = new Map();
  };

  const learnValue = (value: string) => {
    // Web addresses are recognised by themselves; their parts are still names.
    for (const part of value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/:@]/)) addName(part);
  };

  const learn = (data: unknown, isName = false) => {
    if (typeof data === "string") {
      if (isName) learnValue(data);
    } else if (Array.isArray(data)) {
      for (const item of data) learn(item, isName);
    } else if (typeof data === "object" && data !== null) {
      for (const [field, value] of Object.entries(data)) {
        if (SKIPPED_FIELDS.has(field)) continue;
        if (NAME_LISTS.has(field)) learn(Object.values(value ?? {}), true);
        else learn(value, NAME_FIELDS.has(field));
      }
    }
  };

  const trust = (data: unknown) => {
    if (typeof data === "string") {
      for (const word of data.match(/[\p{L}\p{N}]*\p{L}[\p{L}\p{N}]*/gu) ?? []) {
        words.add(word.toLowerCase());
      }
      for (const host of data.match(new RegExp(HOST, "giu")) ?? []) hosts.add(host.toLowerCase());
      shown = new Map();
    } else if (typeof data === "object" && data !== null) {
      for (const value of Object.values(data)) trust(value);
    }
  };

  const hideAddress = (address: string) => {
    if (/^(?:127\.|0\.0\.0\.0$|203\.0\.113\.)/.test(address) || address === "::1") return address;
    if (address.startsWith("2001:db8::")) return address;
    let standIn = addresses.get(address);
    if (!standIn) {
      // Ranges that are reserved for examples, so they never belong to anybody.
      const number = (addresses.size % 254) + 1;
      standIn = address.includes(":") ? `2001:db8::${number.toString(16)}` : `203.0.113.${number}`;
      addresses.set(address, standIn);
    }
    return standIn;
  };

  /** Null when it is no web address after all, but a file name such as "package.json". */
  const hideHost = (host: string): string | null => {
    const lower = host.toLowerCase();
    if (hosts.has(lower) || lower.endsWith(".example")) return host;
    const labels = lower.split(".");
    if (FILE_ENDINGS.has(labels.at(-1)!)) return null;
    const start = labels.slice(0, -2).map((label) =>
      isOwnWord(label) && !names.has(label) ? label : standInFor(plain(label)),
    );
    return [...start, standInFor(labels.slice(-2).join(".")), "example"].join(".");
  };

  const hideEmail = (email: string) => {
    const at = email.lastIndexOf("@");
    const host = email.slice(at + 1).toLowerCase();
    if (host.endsWith(".example")) return email;
    return `${standInFor(plain(email.slice(0, at)))}@${standInFor(host.split(".").slice(-2).join("."))}.example`;
  };

  const hideWord = (word: string) => {
    if (word.length === 1 && /\p{L}/u.test(word)) return word;
    if (isOwnWord(word)) return word;
    if (!/\p{L}/u.test(word)) return HIDDEN_NUMBER;
    const unit = UNIT.exec(word);
    return unit ? HIDDEN_NUMBER + unit[2] : HIDDEN_WORD;
  };
  const hideWords = (value: string) =>
    value.replace(new RegExp(`${NUMBER}|${WORD}`, "gu"), hideWord);

  const hideName = (match: string): string | null => {
    const spellings = names.get(match.toLowerCase());
    if (!spellings) return null;
    // An app called "monitor" must not rename the Monitor page.
    if (!spellings.has(match) && isOwnWord(match)) return null;
    return writtenLike(standInFor(plain(match)), match);
  };

  const buildPattern = () => {
    const known = [...names.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
    const name = known.length
      ? String.raw`(?<![\p{L}\p{N}])(?:${known.join("|")})(?![\p{L}\p{N}])`
      : "(?!)";
    return new RegExp(
      `(?<email>${EMAIL})|(?<ip>${IPV4}|${IPV6})|(?<host>${HOST})|(?<name>${name})|(?<secret>${SECRET})|${NUMBER}|${WORD}`,
      "giu",
    );
  };

  const hideText = (value: string) => {
    if (phrases.has(value.trim())) return value;
    pattern ??= buildPattern();
    return value.replace(pattern, (match, ...rest) => {
      const groups = rest.at(-1) as Record<string, string | undefined>;
      if (groups["email"]) return hideEmail(match);
      if (groups["ip"]) return hideAddress(match);
      if (groups["host"]) return hideHost(match) ?? hideWords(match);
      if (groups["secret"]) return HIDDEN_WORD + HIDDEN_WORD;
      if (groups["name"]) return hideName(match) ?? hideWords(match);
      return hideWord(match);
    });
  };

  return {
    learn: (data) => learn(data),
    trust,
    dots: (value) => value.replace(/[\p{L}\p{M}\p{N}]+/gu, HIDDEN_WORD),
    text: (value) => {
      let result = shown.get(value);
      if (result === undefined) {
        result = hideText(value);
        if (shown.size > 5000) shown.clear();
        shown.set(value, result);
      }
      return result;
    },
  };
}
