import type { DashboardServer } from "../server/server-list";

export function connectionLabel(server: DashboardServer): string | null {
  if (server.connection === "offline") return "Not reachable";
  if (server.connection === "watch-only") return "Watch only";
  return null;
}

export function ConnectionDot({ server }: { server: DashboardServer }) {
  const color =
    server.connection === "connected"
      ? "bg-cpu"
      : server.connection === "offline"
        ? "bg-bad"
        : "bg-muted";
  return (
    <span
      aria-hidden="true"
      className={`inline-block h-[7px] w-[7px] shrink-0 rounded-full ${color}`}
    />
  );
}
