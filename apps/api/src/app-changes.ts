/**
 * Counts the times VPSAgent itself worked on an app. A scheduled task compares
 * the count from before and after its command, to tell "the app was rebuilt
 * under me" apart from "my command failed".
 */
export type AppChangeKind =
  /** Builds, restarts, new settings: work that replaces or stops the container. */
  | "restart"
  /** Backups, which leave the app running. */
  | "backup";

export interface AppChangeMark {
  restarts: number;
  backups: number;
}

export class AppChangeLog {
  private readonly counts = new Map<string, AppChangeMark>();

  begin(slug: string, kind: AppChangeKind): void {
    const { restarts, backups } = this.mark(slug);
    this.counts.set(
      slug,
      kind === "restart"
        ? { restarts: restarts + 1, backups }
        : { restarts, backups: backups + 1 },
    );
  }

  mark(slug: string): AppChangeMark {
    return this.counts.get(slug) ?? { restarts: 0, backups: 0 };
  }
}
