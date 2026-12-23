import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** Pixels from the end that still count as being at the end. */
const NEAR_END = 24;

/**
 * Keeps a scrolling box at its end while new rows arrive, but only when the reader is there.
 * Somebody who scrolled up keeps the same rows in view. Give the box `position: relative`.
 */
export function useStickToEnd(rows: unknown) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [atEnd, setAtEnd] = useState(true);
  const placeRef = useRef<{ atEnd: boolean; top: number; row: HTMLElement | null; rowTop: number }>({
    atEnd: true,
    top: 0,
    row: null,
    rowTop: 0,
  });

  const remember = useCallback(() => {
    const box = boxRef.current;
    if (!box) return;
    const top = box.scrollTop;
    const isAtEnd = box.scrollHeight - top - box.clientHeight < NEAR_END;
    const row = isAtEnd
      ? null
      : ([...box.children] as HTMLElement[]).find((el) => el.offsetTop + el.offsetHeight > top);
    placeRef.current = { atEnd: isAtEnd, top, row: row ?? null, rowTop: row?.offsetTop ?? 0 };
    setAtEnd(isAtEnd);
  }, []);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const { atEnd: wasAtEnd, top, row, rowTop } = placeRef.current;
    if (wasAtEnd) {
      // A lower position means: scrolled up just now, and the browser has not told us yet.
      if (box.scrollTop >= top - 1) box.scrollTop = box.scrollHeight;
    } else if (row?.isConnected && row.offsetTop !== rowTop) {
      box.scrollTop += row.offsetTop - rowTop;
    }
    remember();
  }, [rows, remember]);

  const jumpToEnd = useCallback(() => {
    const box = boxRef.current;
    if (!box) return;
    box.scrollTop = box.scrollHeight;
    remember();
    // The button that was used disappears, so the keyboard continues in the box.
    box.focus({ preventScroll: true });
  }, [remember]);

  return { boxRef, atEnd, onScroll: remember, jumpToEnd };
}
