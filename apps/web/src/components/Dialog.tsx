import type { ReactNode } from "react";
import { Modal } from "./Modal";

/** A dialog with a title and a form inside. */
export function Dialog({
  title,
  onClose,
  onSubmit,
  children,
}: {
  title: string;
  onClose: () => void;
  onSubmit: () => void;
  children: ReactNode;
}) {
  return (
    <Modal label={title} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
        className="space-y-4 p-5 sm:p-6"
      >
        <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-fg break-words">
          {title}
        </h2>
        {children}
      </form>
    </Modal>
  );
}
