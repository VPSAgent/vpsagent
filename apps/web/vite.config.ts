import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { collectOwnWording } from "./src/streamer/own-wording.ts";

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);
const PRECOMPRESS_EXTS = new Set([".html", ".js", ".css", ".svg", ".json"]);

/** Pre-compresses built dashboard assets (.br q=11 and .gz level=9) so the API never stalls on cold load. */
function precompressStaticAssets(): Plugin {
  let outDir = "dist";
  return {
    name: "vpsagent-precompress-static",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      const files: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else if (
            entry.isFile() &&
            PRECOMPRESS_EXTS.has(path.extname(entry.name).toLowerCase())
          ) {
            files.push(full);
          }
        }
      };
      await walk(outDir);
      await Promise.all(
        files.map(async (filePath) => {
          const raw = await fs.promises.readFile(filePath);
          if (raw.length < 1024) return;
          const [br, gz] = await Promise.all([
            brotliCompressAsync(raw, {
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
            }),
            gzipAsync(raw, { level: 9 }),
          ]);
          const writes: Promise<void>[] = [];
          if (br.length < raw.length) {
            writes.push(fs.promises.writeFile(`${filePath}.br`, br));
          }
          if (gz.length < raw.length) {
            writes.push(fs.promises.writeFile(`${filePath}.gz`, gz));
          }
          await Promise.all(writes);
        }),
      );
    },
  };
}

const sourceFile = (path: string) => fileURLToPath(new URL(`./src/${path}`, import.meta.url));

/**
 * Streamer mode sits between the dashboard and React: every element is made by
 * src/streamer/jsx-runtime.ts, which can hide what is private.
 */
function streamerMode(): Plugin {
  const wording = "virtual:own-wording";
  return {
    name: "streamer-mode",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === wording) return `\0${wording}`;
      const runtime = /^react\/(jsx-(?:dev-)?runtime)$/.exec(source)?.[1];
      if (!runtime || !importer) return null;
      const from = importer.replace(/\\/g, "/");
      if (
        from.includes("/node_modules/") ||
        from.includes("/src/streamer/jsx-") ||
        from.includes("/src/docs/MarkdownView.tsx") ||
        from.includes("/src/docs/DocsPage.tsx")
      ) {
        return null;
      }
      return sourceFile(`streamer/${runtime}.ts`);
    },
    load(id) {
      if (id !== `\0${wording}`) return null;
      return Object.entries(collectOwnWording(sourceFile("")))
        .map(([name, list]) => `export const ${name} = ${JSON.stringify(list)};`)
        .join("\n");
    },
  };
}

/**
 * Small parts that many pages use. In one file of their own they are loaded once; otherwise the
 * bundler merges them into some page, and every other page has to load that page as well.
 */
const SHARED_PARTS = new RegExp(
  "/src/(?:" +
    [
      "(?:env-utils|format)",
      "apps/(?:addresses|asleep)",
      "components/(?:AppIcon|AppStatus|CopyBox|FilterBar|LoadFailed|ServerTag|Tabs|TextField|UnreadableNotice|useCopy|useMessages)",
      "all/(?:AppRows|app-rows)",
      "servers/(?:useLinkStatus|useOwnerCheck)",
      "settings/(?:SettingsCard|SettingsLayout|alert-state)",
    ].join("|") +
    ")\\.tsx?$",
);

const DOC_FILES = [
  "01-getting-started.md",
  "02-architecture-and-security.md",
  "03-dashboard-guide.md",
  "04-connecting-ai-agents.md",
  "05-mcp-reference.md",
  "06-api-and-operations.md",
  "07-multi-vps-design.md",
] as const;

const docsDir = fileURLToPath(new URL("../../docs", import.meta.url));

/** Bundles the repo's markdown guides into the lazy-loaded Docs page (single source of truth). */
function bundledDocs(): Plugin {
  const virtualId = "virtual:docs";
  return {
    name: "vpsagent-docs",
    resolveId(source) {
      return source === virtualId ? `\0${virtualId}` : null;
    },
    load(id) {
      if (id !== `\0${virtualId}`) return null;
      const entries: Record<string, string> = {};
      for (const file of DOC_FILES) {
        const fullPath = path.join(docsDir, file);
        this.addWatchFile(fullPath);
        entries[file] = fs.readFileSync(fullPath, "utf8");
      }
      return `export const DOC_SOURCES = ${JSON.stringify(entries)};`;
    },
  };
}

export default defineConfig({
  plugins: [streamerMode(), bundledDocs(), react(), tailwindcss(), precompressStaticAssets()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "http://127.0.0.1:3001", ws: true },
      "/mcp": "http://127.0.0.1:3001",
    },
  },
  esbuild: {
    legalComments: "none",
  },
  optimizeDeps: {
    include: ["react", "react-dom"],
    esbuildOptions: {
      target: "es2022",
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    reportCompressedSize: false,
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: {
        // Tiny files cost more to ask for than to send, so they join a neighbour.
        experimentalMinChunkSize: 12_000,
        manualChunks(id) {
          const normalized = id.replace(/\\/g, "/");
          if (
            normalized.includes("/node_modules/react/") ||
            normalized.includes("/node_modules/react-dom/") ||
            normalized.includes("/node_modules/scheduler/")
          ) {
            return "react-vendor";
          }
          if (SHARED_PARTS.test(normalized)) return "shared";
          return undefined;
        },
      },
    },
  },
});
