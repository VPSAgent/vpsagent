import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { collectOwnWording } from "./src/streamer/own-wording.ts";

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
      if (from.includes("/node_modules/") || from.includes("/src/streamer/jsx-")) return null;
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

export default defineConfig({
  plugins: [streamerMode(), react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:3001",
      "/mcp": "http://127.0.0.1:3001",
    },
  },
  esbuild: {
    legalComments: "none",
  },
  optimizeDeps: {
    include: ["react", "react-dom"],
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    reportCompressedSize: false,
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, "/");
          if (
            normalized.includes("/node_modules/react/") ||
            normalized.includes("/node_modules/react-dom/") ||
            normalized.includes("/node_modules/scheduler/")
          ) {
            return "react-vendor";
          }
          return undefined;
        },
      },
    },
  },
});
