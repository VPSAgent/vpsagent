import { useLayoutEffect, useRef, type ReactNode } from "react";

/** A dialog that keeps keyboard focus inside and closes on Escape or a click outside. */
export function Modal({
  label,
  onClose,
  className = "",
  children,
}: {
  label: string;
  onClose: () => void;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  // A layout effect closes the dialog while it is still on the page: only then does the
  // browser give the focus back to the button that opened it.
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className={`m-auto w-[calc(100%-2rem)] max-w-[420px] max-h-[90dvh] overflow-y-auto rounded-[14px] border border-line-strong bg-surface p-0 text-fg shadow-[0_24px_80px_rgba(0,0,0,0.6)] backdrop:bg-black/60 ${className}`}
    >
      {children}
    </dialog>
  );
}
