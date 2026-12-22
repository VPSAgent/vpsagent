/** The message to show for a failed action, or `fallback` when there is none. */
export function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}
