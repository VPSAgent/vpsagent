import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Modal } from "./Modal";
import { buttonDanger, buttonPrimary, buttonSecondary } from "./PageHeader";

export interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  confirmLabel: string;
  /** Red button, for things that delete or interrupt. */
  danger?: boolean;
}

type Confirm = (options: ConfirmOptions) => Promise<boolean>;

const ConfirmContext = createContext<Confirm | null>(null);

/** The one "Are you sure?" dialog. `serverName` is added when there are several servers. */
export function ConfirmProvider({
  serverName,
  children,
}: {
  serverName?: string | null;
  children: ReactNode;
}) {
  const [open, setOpen] = useState<ConfirmOptions | null>(null);
  const answerRef = useRef<((ok: boolean) => void) | null>(null);

  const answer = useCallback((ok: boolean) => {
    answerRef.current?.(ok);
    answerRef.current = null;
    setOpen(null);
  }, []);

  const confirm = useCallback<Confirm>(
    (options) =>
      new Promise((resolve) => {
        answerRef.current?.(false);
        answerRef.current = resolve;
        setOpen(options);
      }),
    [],
  );

  // Going back, or leaving the page any other way, counts as "no".
  useEffect(() => {
    const cancel = () => answer(false);
    window.addEventListener("hashchange", cancel);
    return () => {
      window.removeEventListener("hashchange", cancel);
      answerRef.current?.(false);
      answerRef.current = null;
    };
  }, [answer]);

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {open && (
        <Modal label={open.title} onClose={() => answer(false)}>
          <div className="space-y-4 p-5">
            <div className="space-y-2">
              <h2 className="text-[17px] font-semibold tracking-[-0.02em] text-fg break-words">
                {open.title}
              </h2>
              {serverName && (
                <p className="text-[13px] text-fg-2">
                  Server: <strong className="font-medium text-fg">{serverName}</strong>
                </p>
              )}
              {open.message && (
                <p className="whitespace-pre-line break-words text-[13px] leading-relaxed text-muted">
                  {open.message}
                </p>
              )}
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                autoFocus
                onClick={() => answer(false)}
                className={buttonSecondary}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => answer(true)}
                className={open.danger ? buttonDanger : buttonPrimary}
              >
                {open.confirmLabel}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </ConfirmContext.Provider>
  );
}

export function useConfirm(): Confirm {
  const confirm = useContext(ConfirmContext);
  if (!confirm) throw new Error("useConfirm needs <ConfirmProvider>.");
  return confirm;
}
