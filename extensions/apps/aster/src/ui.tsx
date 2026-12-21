import type { ReactNode } from "react";
import { useAppLink } from "@swamp-club/app-sdk/react";
import { Badge } from "@swamp-club/ui";
import { statusTone } from "./clusters/clusters.ts";

/** A status word with its `--swamp-*` status token, so themes recolor it. */
export function Status(
  { status, detail }: { status: string; detail?: string | null },
) {
  return (
    <span className="inline-flex items-center gap-2">
      <span
        aria-hidden
        className="size-2 shrink-0 rounded-full"
        style={{ background: `var(--swamp-${statusTone(status)})` }}
      />
      {status}
      {detail
        ? <span className="text-muted-foreground">({detail})</span>
        : null}
    </span>
  );
}

/** A link to a view: a plain click moves in place, Cmd-click opens a new tab. */
export function Link(
  { to, children, className }: {
    to: string;
    children: ReactNode;
    className?: string;
  },
) {
  const link = useAppLink(to);
  return (
    <a
      {...link}
      className={className ?? "font-medium underline-offset-4 hover:underline"}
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
