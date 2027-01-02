import { useState } from "react";
import { useSwamp } from "@swamp-club/app-sdk/react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Label,
  Switch,
} from "@swamp-club/ui";
import { purgeInputs, runWorkflow, WORKFLOWS } from "../wizard/wizard.ts";
import { useDialogs } from "./Dialogs.tsx";
import { StepFoot, StepHead } from "./Steps.tsx";

/**
 * Deleting what is left of destroyed clusters (aster-cluster-purge), one or all
 * of them. It is the end of their history, and makes no machine less: those
 * went with the destroy.
 */
export function Purge(
  { clusters, onEnded }: {
    clusters: string[];
    /** Some may be gone, also when the run failed. */
    onEnded: (all: boolean) => void;
  },
) {
  const { client } = useSwamp();
  const { close } = useDialogs();
  const [backups, setBackups] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The table is read again while this is open: what was asked for stays.
  const [asked] = useState(clusters);
  const one = asked.length === 1 ? asked[0] : null;
  const remove = async () => {
    setBusy(true);
    setError(null);
    const { error } = await runWorkflow(
      client,
      WORKFLOWS.purge,
      purgeInputs(asked, backups),
    );
    setBusy(false);
    setError(error);
    onEnded(error === null);
    if (error === null) close();
  };
  return (
    <>
      <StepHead
        title={one
          ? `Delete what is left of ${one}?`
          : `Delete what is left of ${asked.length} clusters?`}
      >
        {one ? "It is destroyed already. " : "They are destroyed already. "}
        This deletes the records, run history, certificates and files still kept
        on the Hub. It can't be undone.
      </StepHead>
      {one ? null : (
        <p className="max-h-40 overflow-y-auto text-sm break-words">
          {asked.join(", ")}
        </p>
      )}
      <div className="flex items-start gap-3">
        <Switch
          id="purge-backups"
          checked={backups}
          disabled={busy}
          onCheckedChange={setBackups}
        />
        <div className="flex flex-col gap-1">
          <Label htmlFor="purge-backups">Delete kept backups too</Label>
          <p className="text-sm text-muted-foreground">
            Without this, a cluster that still has backups is left alone.
          </p>
        </div>
      </div>
      {error
        ? (
          <Alert variant="destructive" role="alert">
            <AlertTitle>
              {one ? "Not deleted" : "Not all of them were deleted"}
            </AlertTitle>
            <AlertDescription className="break-words">{error}</AlertDescription>
          </Alert>
        )
        : null}
      <StepFoot>
        <Button variant="outline" disabled={busy} onClick={close}>
          {error ? "Close" : "Cancel"}
        </Button>
        <Button variant="destructive" disabled={busy} onClick={remove}>
          {busy ? "Deleting" : one ? "Delete" : `Delete ${asked.length}`}
        </Button>
      </StepFoot>
    </>
  );
}
