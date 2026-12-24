import type { Disguise } from "./disguise";

/**
 * Streamer mode: everything private is hidden or replaced just before it is drawn. The real
 * data stays as it is in the background, so buttons and saved changes keep working.
 *
 * Switching reloads the page. That way nothing that was already drawn can stay behind.
 */
const STORAGE_KEY = "vpsagent.streamer-mode";

let disguise: Disguise | null = null;

/** Null while streamer mode is off. */
export const currentDisguise = (): Disguise | null => disguise;
export const isStreamerMode = (): boolean => disguise !== null;

/** For text that is not drawn by React, such as the title of the browser tab. */
export const forViewers = (text: string): string => (disguise ? disguise.text(text) : text);

/** The saved value decides which stand-ins are used. Null when streamer mode is off. */
function readSeed(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

/** Must be finished before anything is drawn. */
export async function startStreamerMode(): Promise<void> {
  // Another tab may be on screen as well, so it follows along.
  window.addEventListener("storage", (e) => {
    if (e.key === STORAGE_KEY || e.key === null) {
      if ((readSeed() !== null) !== isStreamerMode()) reload();
    }
  });
  const seed = readSeed();
  if (seed === null) return;
  document.documentElement.dataset["streamer"] = "on";
  const [{ createDisguise }, wording] = await Promise.all([
    import("./disguise"),
    import("virtual:own-wording"),
  ]);
  disguise = createDisguise(wording, seed);
}

/** False when this browser does not let the page remember it. */
export function switchStreamerMode(on: boolean): boolean {
  try {
    if (on) {
      const random = crypto.getRandomValues(new Uint32Array(4));
      window.localStorage.setItem(STORAGE_KEY, Array.from(random, (n) => n.toString(36)).join(""));
    } else {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    return false;
  }
  reload();
  return true;
}

function reload() {
  // Nothing may be readable while the new page loads.
  document.documentElement.style.visibility = "hidden";
  window.location.reload();
}

/** Made-up use in percent, for charts: a calm line that says nothing about the server. */
export const madeUpPercent = (index: number, line: number): number =>
  30 + line * 12 + 9 * Math.sin(index / 6 + line * 2) + 4 * Math.sin(index / 2.3 + line * 5);
