import type { ClusterModel } from "../clusters/clusters.ts";
import {
  addressSummary,
  backupsSummary,
  buildSummary,
  credentialsSummary,
  repairSummary,
  type Summary,
  workersSummary,
} from "../clusters/summary.ts";
import type { Ends } from "../topology/topology.ts";
import { PublicAddress } from "./Address.tsx";
import { type Area, AREAS, useDialogs } from "./Dialogs.tsx";
import {
  Backups,
  Credentials,
  Repair,
  Upgrade,
  Workers,
} from "./Lifecycle.tsx";

const NAMES: Record<Area, string> = {
  workers: "Workers",
  build: "Swamp build",
  backups: "Backups",
  credentials: "Credentials",
  address: "Public address",
  repair: "Repair",
};
const SUMMARIES: Record<Area, (m: ClusterModel, ends: Ends) => Summary> = {
  workers: workersSummary,
  build: buildSummary,
  backups: backupsSummary,
  credentials: (m) => credentialsSummary(m),
  address: addressSummary,
  repair: repairSummary,
};

/** Every part of a cluster and how it is; each opens in a dialog. */
export function Maintenance(
  { model, ends }: { model: ClusterModel; ends: Ends },
) {
  const { open } = useDialogs();
  return (
    <ul className="overflow-hidden rounded-xl border bg-card">
      {AREAS.map((area) => {
        const { text, attention } = SUMMARIES[area](model, ends);
        return (
          <li key={area} className="border-t first:border-t-0">
            <button
              type="button"
              className="flex min-h-15 w-full cursor-pointer items-center gap-4 px-5 py-2 text-left hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              onClick={() => open({ kind: "area", cluster: model.name, area })}
            >
              <span className="flex min-w-0 flex-1 flex-col gap-x-4 sm:flex-row">
                <span className="shrink-0 font-semibold sm:w-50">
                  {NAMES[area]}
                </span>
                <span
                  className="min-w-0 break-words text-muted-foreground"
                  style={attention
                    ? { color: "var(--swamp-warning)" }
                    : undefined}
                >
                  {text}
                </span>
              </span>
              <svg
                aria-hidden
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="size-4 shrink-0 text-muted-foreground"
              >
                <path d="M6 3l5 5-5 5" />
              </svg>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** One of them, opened. */
export function AreaDialog(
  { area, model, ends }: { area: Area; model: ClusterModel; ends: Ends },
) {
  return area === "workers"
    ? <Workers model={model} />
    : area === "build"
    ? <Upgrade model={model} />
    : area === "backups"
    ? <Backups model={model} />
    : area === "credentials"
    ? <Credentials model={model} />
    : area === "address"
    ? <PublicAddress model={model} ends={ends} />
    : <Repair model={model} />;
}
