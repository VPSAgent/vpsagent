import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const apiDir = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(apiDir, "..", "..");

function loadEsbuild() {
  try {
    return require("esbuild");
  } catch {
    const vitePath = require.resolve("vite", {
      paths: [path.join(repoRoot, "apps", "web"), repoRoot],
    });
    const viteRequire = createRequire(vitePath);
    return viteRequire("esbuild");
  }
}

const esbuild = loadEsbuild();
const entryPoint = path.join(apiDir, "dist", "index.js");
const outfile = path.join(apiDir, "dist", "server.mjs");

if (!fs.existsSync(entryPoint)) {
  console.error(`Missing compiled entry point: ${entryPoint}. Run "pnpm --filter @vpsagent/api build" first.`);
  process.exit(1);
}

await esbuild.build({
  entryPoints: [entryPoint],
  bundle: true,
  minify: true,
  platform: "node",
  target: "node24",
  format: "esm",
  legalComments: "none",
  // CommonJS packages such as ws load Node's own modules with require, which ES modules do not have.
  banner: { js: 'import { createRequire as nodeRequire } from "node:module"; const require = nodeRequire(import.meta.url);' },
  outfile,
});

const sizeKb = (fs.statSync(outfile).size / 1024).toFixed(1);
console.log(`Bundled @vpsagent/api runtime server -> dist/server.mjs (${sizeKb} KB)`);
