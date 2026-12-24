import { useEffect, useState } from "react";

/** The current time, updated every second while `running` and the tab is visible. */
export function useNow(running: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    let timer: number | null = null;
    // Nobody sees the time in a hidden tab, so it stands still there.
    const follow = () => {
      if (timer !== null) window.clearInterval(timer);
      timer = null;
      if (document.visibilityState === "hidden") return;
      setNow(Date.now());
      timer = window.setInterval(() => setNow(Date.now()), 1_000);
    };
    follow();
    document.addEventListener("visibilitychange", follow);
    return () => {
      document.removeEventListener("visibilitychange", follow);
      if (timer !== null) window.clearInterval(timer);
    };
  }, [running]);
  return now;
}
