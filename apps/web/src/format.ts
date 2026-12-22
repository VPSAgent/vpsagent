// Module-level formatters: constructing an Intl.DateTimeFormat per row is
// expensive when lists render hundreds of timestamps, so they are shared.
const shortDateFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
});
const shortDateWithYearFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
});
const fullDateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

/** "just now", "4 min ago", "3 h ago", "yesterday", "5 days ago", then a short date. */
export function formatRelativeTime(iso: string, now: number = Date.now()): string {
  const thenDate = new Date(iso);
  const then = thenDate.getTime();
  if (Number.isNaN(then)) return iso;
  const nowDate = new Date(now);
  const seconds = Math.round((now - then) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  return (thenDate.getFullYear() === nowDate.getFullYear()
    ? shortDateFormatter
    : shortDateWithYearFormatter
  ).format(thenDate);
}

export function formatTimeLeft(iso: string, now: number = Date.now()): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return iso;
  const minutes = Math.round((then - now) / 60000);
  if (minutes <= 0) return "expiring now";
  if (minutes < 60) return `expires in ${minutes} min`;
  return `expires in ${Math.round(minutes / 60)} h`;
}

/** Date and time, without seconds. */
export function formatFullTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : fullDateTimeFormatter.format(date);
}

/** "512 MB" or "1.5 GB". */
export function formatMb(mb: number): string {
  if (!Number.isFinite(mb)) return "0 MB";
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}
