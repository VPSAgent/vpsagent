import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

/**
 * Runs while the dashboard is built, not in the browser. It collects the words the dashboard
 * itself uses, so streamer mode can tell them apart from somebody's data.
 */
export interface Wording {
  words: string[];
  phrases: string[];
  hosts: string[];
}

/** Ordinary words of server messages that the dashboard's own text happens to miss. */
const MESSAGE_WORDS =
  "added approved asked blocked built called connected created deployed deployment disabled enabled exited expired failed finished healthy high installed logged low moved owner rebuilt rejected removed renamed reset rolled saved set signed started stopped succeeded timed today turned unhealthy usage uses was were";
const ENTITIES: Record<string, string> = {
  amp: "&", apos: "'", ldquo: "“", lsquo: "‘", middot: "·", nbsp: "\u00a0", rarr: "→", rdquo: "”", rsquo: "’",
};

/** Attributes that hold code, never something to read. */
const CODE_ATTRIBUTES = new Set(["className", "d", "points", "viewBox", "transform", "id", "href"]);
const COUNT = /\b1 (?:app|request|server)\b/i;
const HOST = /(?<![\w.-])[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}(?![\w-])/gi;

export function readOwnWording(file: string, source: string, into: Record<keyof Wording, Set<string>>) {
  const add = (raw: string) => {
    const text = raw
      .replace(/&(\w+);/g, (entity, name: string) => ENTITIES[name] ?? entity)
      .replace(/\s*\n\s*/g, " ")
      .trim();
    for (const word of text.match(/[\p{L}\p{N}]*\p{L}[\p{L}\p{N}]*/gu) ?? []) {
      into.words.add(word.toLowerCase());
    }
    for (const host of text.match(HOST) ?? []) into.hosts.add(host.toLowerCase());
    // "1 app" is written out in the code, but it is still somebody's number of apps.
    if (/\d/.test(text) && /\p{L}/u.test(text) && /\s/.test(text) && !COUNT.test(text)) {
      into.phrases.add(text);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
    if (ts.isJsxAttribute(node) && CODE_ATTRIBUTES.has(node.name.getText())) {
      // A link's address is not read, but the public site it goes to is no secret.
      if (node.name.getText() === "href" && node.initializer && ts.isStringLiteral(node.initializer)) {
        add(node.initializer.text);
      }
      return;
    }
    if (
      ts.isJsxText(node) ||
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
}

/** All wording in a folder with source code, except in the code for streamer mode itself. */
export function collectOwnWording(folder: string): Wording {
  const found = { words: new Set(MESSAGE_WORDS.split(" ")), phrases: new Set<string>(), hosts: new Set<string>() };
  for (const name of readdirSync(folder, { recursive: true, encoding: "utf8" })) {
    if (/\.tsx?$/.test(name) && !name.startsWith("streamer")) {
      const file = join(folder, name);
      readOwnWording(file, readFileSync(file, "utf8"), found);
    }
  }
  return {
    words: [...found.words].sort(),
    phrases: [...found.phrases].sort(),
    hosts: [...found.hosts].sort(),
  };
}
