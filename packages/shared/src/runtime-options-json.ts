import {
  type AppRuntimeOptions,
  AppRuntimeOptionsSchema,
  AppTemplateIdSchema,
  DEFAULT_APP_RUNTIME_OPTIONS,
} from "./types.js";

/**
 * How an app's runtime options are kept in the database.
 *
 * VPSAgent 0.2.1 and older know one template, "t3-code". When they meet another id in the
 * `template` field they drop ALL options of that app, including the user it runs as and
 * where its data is mounted. So other templates are kept in a field of their own: after
 * going back to an older version the app is an ordinary app that still starts correctly.
 */
const READY_MADE_FIELD = "readyMadeApp";
const TEMPLATE_KNOWN_TO_OLD_VERSIONS = "t3-code";
const DEFAULT_RUNTIME_OPTIONS_JSON = JSON.stringify(DEFAULT_APP_RUNTIME_OPTIONS);

export function runtimeOptionsToJson(options: AppRuntimeOptions): string {
  const safe = AppRuntimeOptionsSchema.parse(options);
  if (safe.template === null || safe.template === TEMPLATE_KNOWN_TO_OLD_VERSIONS) {
    return JSON.stringify(safe);
  }
  return JSON.stringify({ ...safe, template: null, [READY_MADE_FIELD]: safe.template });
}

/**
 * Reads stored runtime options. A template this version does not know (written by a newer
 * VPSAgent) only loses its label; every other option stays. Legacy or damaged rows fall
 * back to safe defaults.
 */
export function parseRuntimeOptionsJson(raw: string | null | undefined): AppRuntimeOptions {
  if (!raw || raw === DEFAULT_RUNTIME_OPTIONS_JSON) {
    return { ...DEFAULT_APP_RUNTIME_OPTIONS };
  }
  try {
    const stored: unknown = JSON.parse(raw);
    if (!stored || typeof stored !== "object") return { ...DEFAULT_APP_RUNTIME_OPTIONS };
    const { [READY_MADE_FIELD]: readyMade, ...options } = stored as Record<string, unknown>;
    const template = AppTemplateIdSchema.safeParse(readyMade ?? options.template);
    const parsed = AppRuntimeOptionsSchema.safeParse({
      ...options,
      template: template.success ? template.data : null,
    });
    return parsed.success ? parsed.data : { ...DEFAULT_APP_RUNTIME_OPTIONS };
  } catch {
    return { ...DEFAULT_APP_RUNTIME_OPTIONS };
  }
}
