import { useState } from "react";
import { useSwamp } from "@swamp-club/app-sdk/react";
import { Button } from "@swamp-club/ui";
import { runWorkflow, WORKFLOWS } from "../wizard/wizard.ts";

/**
 * Refresh: the cluster's inspect and Aster's observation, nothing else. The
 * view refreshes itself when the observation is written.
 */
export function Refresh({ cluster }: { cluster: string }) {
  const { client, app } = useSwamp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = async () => {
    setBusy(true);
    setError(null);
    const { error } = await runWorkflow(client, WORKFLOWS.refresh, { cluster });
    setError(error);
    setBusy(false);
  };
  return (
    <span className="inline-flex items-center gap-2">
      <Button
        variant="outline"
        size="sm"
        onClick={refresh}
        disabled={busy || app.local}
      >
        {busy ? "Refreshing" : "Refresh"}
      </Button>
      {error
        ? (
          <span role="alert" style={{ color: "var(--swamp-danger)" }}>
            {error}
          </span>
        )
        : null}
    </span>
  );
}
