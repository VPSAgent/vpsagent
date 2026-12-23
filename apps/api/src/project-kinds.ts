import { type AppRecord, DetectedRuntimeSchema, type RegistryStore } from "@vpsagent/shared";

/** The kinds of projects VPSAgent can launch, as shown to AI agents. */
export const LAUNCHABLE_KINDS = DetectedRuntimeSchema.options.filter((kind) => kind !== "unknown");

/** Same words in every MCP text that lists the kinds. */
export const AUTO_BUILD_KINDS =
  "Next.js, Vite, Node.js, Python, Go, Rust, PHP, Ruby, Bun, Deno, static HTML";

/** PHP and Ruby apps prepare their database when they start, on half a CPU by default. */
const SLOW_START_KINDS = new Set(["php", "ruby"]);
const SLOW_START_SECONDS = 60;

export function startWaitSeconds(kind: string | null | undefined, usual: number): number {
  return kind && SLOW_START_KINDS.has(kind) ? Math.max(usual, SLOW_START_SECONDS) : usual;
}

/**
 * The kind an app has now, so that a rebuild does not turn a working web page into another kind of
 * app. A preview has the kind of the app it is a copy of. Another repository is a new project.
 */
export function previousRuntimeOf(
  store: RegistryStore,
  app: AppRecord | null | undefined,
  gitRepoUrl: string | null | undefined,
): { previousRuntime?: string } {
  const source = app?.previewOfSlug ? (store.getApp(app.previewOfSlug) ?? app) : app;
  const kind = source?.gitRepoUrl === gitRepoUrl ? source?.detectedRuntime : null;
  return kind ? { previousRuntime: kind } : {};
}
