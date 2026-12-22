import { Notice } from "./Notice";

/** Some rows of these servers were left out because they made no sense. */
export function UnreadableNotice({ servers, what }: { servers: string[]; what: string }) {
  if (servers.length === 0) return null;
  return (
    <Notice tone="bad">
      <strong className="font-semibold">{servers.join(" and ")} sent {what} we cannot read.</strong>{" "}
      They are left out here. Check that server, and disconnect it if you do not trust it.{" "}
      <a href="#servers" className="link">
        Show servers
      </a>
    </Notice>
  );
}
