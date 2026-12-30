import type { ReactNode } from "react";
import { useAppLink } from "@swamp-club/app-sdk/react";
import { Badge } from "@swamp-club/ui";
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
