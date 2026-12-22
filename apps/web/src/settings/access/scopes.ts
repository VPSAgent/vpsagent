import type { McpTokenScope } from "../../api/types";

/** What a key may do, from least to most. */
export const SCOPES: ReadonlyArray<{
  id: McpTokenScope;
  title: string;
  detail: string;
  dot: string;
  text: string;
}> = [
  {
    id: "read-only",
    title: "Read only",
    detail: "Looks at health and logs. Can never change anything.",
    dot: "bg-muted",
    text: "text-fg-2",
  },
  {
    id: "approval-required",
    title: "Ask first",
    detail: "Every change waits for your approval.",
    dot: "bg-warn",
    text: "text-warn",
  },
  {
    id: "safe-auto-deploy",
    title: "Deploy freely",
    detail: "Launches and updates apps right away. Asks before deleting one.",
    dot: "bg-info",
    text: "text-info",
  },
  {
    id: "auto-approve",
    title: "Trusted",
    detail: "Also deletes apps without asking. Commands on the server itself still ask.",
    dot: "bg-ok",
    text: "text-ok",
  },
  {
    id: "host-admin",
    title: "Full admin",
    detail: "Runs any command on the server as root, without asking. Use with great care.",
    dot: "bg-bad",
    text: "text-bad",
  },
];

export const scopeInfo = (id: McpTokenScope) => SCOPES.find((s) => s.id === id) ?? SCOPES[0]!;
