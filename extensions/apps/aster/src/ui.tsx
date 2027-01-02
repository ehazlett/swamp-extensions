import { type ComponentProps, type ReactNode, useState } from "react";
import { useAppLink } from "@swamp-club/app-sdk/react";
import { Badge, Button } from "@swamp-club/ui";
import { statusTone } from "./clusters/clusters.ts";

/** A status word with its `--swamp-*` status token, so themes recolor it. */
export function Status(
  { status, says, detail }: {
    status: string;
    /** Its word, when the record's own is not what a person would say. */
    says?: string;
    detail?: string | null;
  },
) {
  return (
    <span className="inline-flex items-center gap-2">
      <span
        aria-hidden
        className="size-2 shrink-0 rounded-full"
        style={{ background: `var(--swamp-${statusTone(status)})` }}
      />
      {says ?? status}
      {detail
        ? <span className="text-muted-foreground">({detail})</span>
        : null}
    </span>
  );
}

/**
 * A link to a view: a plain click moves in place, Cmd-click opens a new tab.
 * Links are told by their colour: Aster underlines none.
 */
export function Link(
  { to, children, className, current = false }: {
    to: string;
    children: ReactNode;
    className?: string;
    /** It leads to the view that is open. */
    current?: boolean;
  },
) {
  const link = useAppLink(to);
  return (
    <a
      {...link}
      aria-current={current ? "page" : undefined}
      className={className ??
        "font-medium text-primary no-underline hover:opacity-80"}
    >
      {children}
    </a>
  );
}

/** observed/desired, colored when they differ. */
export function Count(
  { observed, desired }: { observed: number | null; desired: number | null },
) {
  const differs = observed !== null && desired !== null && observed !== desired;
  return (
    <span
      className="tabular-nums"
      style={differs ? { color: "var(--swamp-warning)" } : undefined}
      title={differs ? "observed differs from desired" : undefined}
    >
      {observed ?? "–"}/{desired ?? "–"}
    </span>
  );
}

export function DesiredBadge({ state }: { state: string | null }) {
  if (state === null) return null;
  return (
    <Badge
      variant="outline"
      style={state === "absent"
        ? { color: "var(--swamp-danger)", borderColor: "var(--swamp-danger)" }
        : undefined}
    >
      {state}
    </Badge>
  );
}

export const when = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString() : "–";

/** Something is going on, for as long as nobody can say. */
export function Spinner() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      className="size-4 shrink-0 animate-spin motion-reduce:animate-none"
    >
      <circle cx="8" cy="8" r="6" opacity="0.3" />
      <path d="M8 2a6 6 0 0 1 6 6" />
    </svg>
  );
}

/** What a button says: while `busy`, a spinner and what is being done. */
export function Doing(
  { busy, says, children }: {
    busy: boolean;
    says: ReactNode;
    children: ReactNode;
  },
) {
  return busy
    ? (
      <>
        <Spinner />
        {says}
      </>
    )
    : children;
}

/** A button that has a spinner for as long as what it started takes. */
export function Act(
  { act, children, disabled, ...rest }:
    & Omit<ComponentProps<typeof Button>, "onClick">
    & { act: () => unknown },
) {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      {...rest}
      disabled={disabled || busy}
      onClick={async () => {
        setBusy(true);
        try {
          await act();
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? <Spinner /> : null}
      {children}
    </Button>
  );
}

/** How far something is, from 0 to 1, and what it is at. */
export function Bar({ value, says }: { value: number; says: string }) {
  const percent = Math.round(Math.min(1, Math.max(0, value)) * 100);
  return (
    <div className="flex flex-col gap-2">
      <div
        role="progressbar"
        aria-label="Progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={says}
        className="h-2 overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full rounded-full transition-[width] duration-500 motion-reduce:transition-none"
          style={{ width: `${percent}%`, background: "var(--swamp-running)" }}
        />
      </div>
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        <span className="min-w-0 break-words">{says}</span>
      </p>
    </div>
  );
}
