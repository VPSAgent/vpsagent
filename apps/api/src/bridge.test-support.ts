import type { RuntimeBridge } from "@vpsagent/shared";

const notUsed = (method: string) => async (): Promise<never> => {
  throw new Error(`The test bridge got an unexpected call: ${method}`);
};

/** A Runtime Bridge that only answers what a test gives it. Every other call fails loudly. */
export function createStubBridge(answers: Partial<RuntimeBridge> = {}): RuntimeBridge {
  return {
    health: async () => ({ ok: true, hostAdminEnabled: false }),
    getHostStats: notUsed("getHostStats"),
    lifecycle: notUsed("lifecycle"),
    buildGitImage: notUsed("buildGitImage"),
    getLogs: async () => [],
    routeCaddy: async ({ slug, domain }) => ({ ok: true, slug, domain, routed: Boolean(domain) }),
    routeCoreDomain: notUsed("routeCoreDomain"),
    removeWorkload: async (slug) => ({ ok: true, slug }),
    getStatuses: async () => ({}),
    inspectWorkload: notUsed("inspectWorkload"),
    waitForReadiness: notUsed("waitForReadiness"),
    execInApp: notUsed("execInApp"),
    runHostCommand: notUsed("runHostCommand"),
    listHostFiles: notUsed("listHostFiles"),
    readHostFile: notUsed("readHostFile"),
    writeHostFile: notUsed("writeHostFile"),
    deleteHostFile: notUsed("deleteHostFile"),
    listHostServices: notUsed("listHostServices"),
    manageHostService: notUsed("manageHostService"),
    dockerCleanup: notUsed("dockerCleanup"),
    ...answers,
  };
}
