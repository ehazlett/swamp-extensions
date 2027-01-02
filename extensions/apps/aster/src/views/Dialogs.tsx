import { createContext, type ReactNode, useContext, useState } from "react";
import { Button, Dialog, DialogClose, DialogContent } from "@swamp-club/ui";

/** The parts of a cluster that are looked after, each in a dialog of its own. */
export const AREAS = [
  "workers",
  "build",
  "backups",
  "credentials",
  "address",
  "repair",
] as const;
export type Area = typeof AREAS[number];

/** What is open over the page. One at a time: the next takes its place. */
export type Shown =
  /** With a cluster, a new desired spec for it. */
  | { kind: "new"; cluster: string | null }
  | { kind: "destroy"; cluster: string }
  /** Delete what is left of destroyed ones. */
  | { kind: "purge"; clusters: string[] }
  | { kind: "area"; cluster: string; area: Area }
  /** Connect a provider: of that type, or of one to choose. */
  | { kind: "connect"; type: string | null; name?: string }
  | { kind: "credential"; name: string }
  | { kind: "removeProvider"; name: string }
  /** An operation, followed. Its record may not name its cluster yet. */
  | { kind: "run"; runId: string; cluster: string | null };

const Dialogs = createContext<{ open: (d: Shown) => void; close: () => void }>({
  open: () => {},
  close: () => {},
});
export const DialogsProvider = Dialogs.Provider;
export const useDialogs = () => useContext(Dialogs);

const Inside = createContext(false);
/** Whether this is in a dialog, whose title and foot are the dialog's. */
export const useInside = () => useContext(Inside);

/**
 * A dialog over the page one is on. Its own title and description come from the
 * `StepHead` in it. A click beside it does not close it: a form would be lost.
 */
export function Modal(
  { wide = false, onClose, children }: {
    wide?: boolean;
    onClose: () => void;
    children: ReactNode;
  },
) {
  // Where the keyboard was: a dialog opened without a trigger gives it nowhere.
  const [from] = useState(() => document.activeElement);
  return (
    <Dialog open onOpenChange={(on: boolean) => on || onClose()}>
      <DialogContent
        showCloseButton={false}
        onCloseAutoFocus={(e: Event) => {
          e.preventDefault();
          if (from instanceof HTMLElement && from.isConnected) from.focus();
        }}
        onInteractOutside={(e: Event) => e.preventDefault()}
        className={`flex max-h-[calc(100dvh-2rem)] flex-col gap-5 overflow-y-auto rounded-xl bg-card ${
          wide ? "sm:max-w-3xl" : "sm:max-w-xl"
        }`}
      >
        <Inside.Provider value>{children}</Inside.Provider>
        <DialogClose asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Close"
            className="absolute top-4 right-4 text-muted-foreground"
          >
            <svg
              aria-hidden
              viewBox="0 0 18 18"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <path d="M4 4l10 10M14 4L4 14" />
            </svg>
          </Button>
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}
