/** The same choices as SLEEP_AFTER_HOURS on the server; a test compares them. */
export const SLEEP_CHOICES: ReadonlyArray<readonly [hours: number, label: string]> = [
  [1, "1 hour"],
  [6, "6 hours"],
  [24, "1 day"],
  [72, "3 days"],
  [168, "7 days"],
];
export const SUGGESTED_SLEEP_HOURS = 6;
