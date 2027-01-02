import { useEffect, useRef, useState } from "react";
import type { RunState } from "@swamp-club/app-sdk";
import { useSwamp } from "@swamp-club/app-sdk/react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Label,
  Switch,
} from "@swamp-club/ui";
import { Bar } from "../ui.tsx";
import {
  purgeInputs,
  purgeLeft,
  purgeProgress,
  runWorkflow,
  WORKFLOWS,
} from "../wizard/wizard.ts";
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
    /** Some may be gone, also when the run failed. `here`: this is open still. */
    onEnded: (all: boolean, here: boolean) => void;
  },
) {
  const { client } = useSwamp();
  const { close } = useDialogs();
  const [backups, setBackups] = useState(false);
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<RunState | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Closed meanwhile, the run goes on: what is open then is not this.
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  // The table is read again while this is open: what was asked for stays.
  const [asked, setAsked] = useState(clusters);
  const [gone, setGone] = useState(0);
  const one = asked.length === 1 ? asked[0] : null;
  const remove = async () => {
    setBusy(true);
    setRun(null);
    setError(null);
    const { error } = await runWorkflow(
      client,
      WORKFLOWS.purge,
      purgeInputs(asked, backups),
      setRun,
    );
    setBusy(false);
    setError(error);
    if (error !== null) {
      const left = purgeLeft(asked, error);
      setGone(gone + asked.length - left.length);
      setAsked(left);
    }
    onEnded(error === null, here.current);
    if (error === null && here.current) close();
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
              {gone > 0
                ? `${gone} deleted, ${asked.length} not`
                : "Not deleted"}
            </AlertTitle>
            <AlertDescription className="break-words">{error}</AlertDescription>
          </Alert>
        )
        : null}
      {busy
        ? (
          <div className="flex flex-col gap-2">
            <Bar {...purgeProgress(run, asked.length)} />
            <p className="text-sm text-muted-foreground">
              You can close this. It goes on without it.
            </p>
          </div>
        )
        : null}
      <StepFoot>
        <Button variant="outline" onClick={close}>
          {error || busy ? "Close" : "Cancel"}
        </Button>
        {busy ? null : (
          <Button variant="destructive" onClick={remove}>
            {error ? "Try again" : one ? "Delete" : `Delete ${asked.length}`}
          </Button>
        )}
      </StepFoot>
    </>
  );
}
