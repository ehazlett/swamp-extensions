import { useState } from "react";
import type { RunState } from "@swamp-club/app-sdk";
import { useSwamp } from "@swamp-club/app-sdk/react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Input,
  Label,
} from "@swamp-club/ui";
import { type ClusterModel, desiredOf } from "../clusters/clusters.ts";
import { backupsOf } from "../lifecycle/lifecycle.ts";
import { fromRunState } from "../runs/operation.ts";
import { checkStages, keptBackups } from "../runs/progress.ts";
import { shortWhen } from "../clusters/summary.ts";
import {
  confirmed,
  type DestroyChoices,
  destroyInputs,
  destroyPlanInputs,
  type DestroyPreview,
  destroyPreviewOf,
  runWorkflow,
  startRun,
  WORKFLOWS,
} from "../wizard/wizard.ts";
import { StageList } from "./Progress.tsx";
import { useDialogs } from "./Dialogs.tsx";
import { Lines, Radios, StepFoot, StepHead } from "./Steps.tsx";
import { Doing } from "../ui.tsx";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What goes and what stays, each as a name and what it is. */
function linesOf(p: DestroyPreview) {
  const goes: [string, string][] = [];
  const stays: [string, string][] = [];
  const keeps = keptBackups(p) > 0;
  if (p.status === "nothing" && keeps) {
    goes.push([
      "Its place on the map",
      "The table lists it under Show removed",
    ]);
  }
  if (!keeps) {
    goes.push(["Its place in Aster", "With its history, keys and files"]);
  }
  const names = (action: string) =>
    p.machines.filter((m) => m.action === action).map((m) => m.name);
  const machines = names("delete");
  if (machines.length) {
    goes.push([plural(machines.length, "machine"), machines.join(", ")]);
  }
  if (p.publicAddress !== null) {
    goes.push(["Public address", p.publicAddress || "The one being made"]);
  }
  if (p.member?.startsWith("remove")) {
    goes.push([
      "Its place on the Hub",
      p.joinReservations > 0
        ? `With ${plural(p.joinReservations, "unused join token")}`
        : "And its tokens",
    ]);
  }
  if (p.networkPaths.length) {
    goes.push(["Network paths", p.networkPaths.join(", ")]);
  }
  for (const b of p.backups) {
    (b.action === "delete" ? goes : stays).push([
      "Earlier backup",
      b.createdAt ? shortWhen(b.createdAt) : b.id,
    ]);
  }
  if (p.finalBackup?.action === "take") {
    stays.push(["One last backup", "Taken before anything goes"]);
  } else if (p.finalBackup?.reason) {
    stays.push(["No last backup", p.finalBackup.reason]);
  }
  for (const m of p.machines) {
    if (m.action === "left") stays.push([m.name, m.action]);
  }
  if (p.notRevoked.length) {
    stays.push(["Stays valid", p.notRevoked.join(", ")]);
  }
  if (p.waiting.length) {
    stays.push(["Left for another destroy", p.waiting.join(", ")]);
  }
  if (p.status !== "nothing") {
    stays.push(["Its name", "Free to use again once it is gone"]);
  }
  if (keeps && p.kept.length) stays.push(["Also kept", p.kept.join(", ")]);
  return { goes, stays };
}

type Stage =
  | { kind: "choose" }
  | { kind: "checking"; run: RunState | null }
  | { kind: "refused"; error: string }
  /** The plan of this run, once its record is here. */
  | { kind: "review"; runId: string }
  | { kind: "starting"; runId: string };

/**
 * Destroying a cluster, in steps in a dialog: what happens to its backups,
 * then a plan (aster-cluster-destroy-plan) of what goes and what stays, and
 * its name typed. Destroy (aster-cluster-destroy) takes that plan only, and
 * refuses one that is not the newest or no longer matches the cluster. One
 * whose machines are gone already is destroyed too: that takes it off the map.
 */
export function Destroy(
  { model }: { model: ClusterModel },
) {
  const { client, app } = useSwamp();
  const { open, close } = useDialogs();
  const cluster = model.name;
  const [stage, setStage] = useState<Stage>({ kind: "choose" });
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [choices, setChoices] = useState<DestroyChoices>({
    finalBackup: false,
    backups: "delete",
  });
  const earlier = backupsOf(model)?.backups.length ?? null;

  const check = async () => {
    setTyped("");
    setError(null);
    setStage({ kind: "checking", run: null });
    const { state, error } = await runWorkflow(
      client,
      WORKFLOWS.destroyPlan,
      destroyPlanInputs(cluster, choices),
      (run) => setStage({ kind: "checking", run }),
    );
    setStage(
      error || !state.runId
        ? { kind: "refused", error: error ?? "the check reported no run ID" }
        : { kind: "review", runId: state.runId },
    );
  };

  const newest = destroyPreviewOf(model);
  const reviewing = stage.kind === "review" || stage.kind === "starting";
  const plan = reviewing && newest?.runId === stage.runId ? newest : null;
  const refused = (plan?.refusals.length ?? 0) > 0;
  const nothing = plan?.status === "nothing";
  /** Destroyed already, and off the map. */
  const over = nothing && desiredOf(model).state === "absent";
  /** The plan, when it is one to act on. */
  const going = plan && !refused && !over ? plan : null;
  const { goes, stays } = going ? linesOf(going) : { goes: [], stays: [] };

  const destroy = async () => {
    if (!plan || stage.kind !== "review" || !confirmed(plan, typed)) return;
    const back = stage;
    setError(null);
    setStage({ kind: "starting", runId: stage.runId });
    const started = await startRun(
      client,
      WORKFLOWS.destroy,
      destroyInputs(plan),
    );
    if ("runId" in started) {
      open({ kind: "run", runId: started.runId, cluster });
    } else {
      setError(started.error);
      setStage(back);
    }
  };

  const checking = stage.kind === "checking";

  return (
    <>
      <StepHead
        step={stage.kind === "choose" ? 0 : 1}
        steps={["Backups", "Review"]}
        title={stage.kind === "choose"
          ? `Destroy ${cluster}?`
          : stage.kind === "refused"
          ? "The check did not finish"
          : refused
          ? "This cluster can't be destroyed now"
          : over
          ? "Nothing is left to remove"
          : nothing
          ? "Only its place on the map is left"
          : plan
          ? `Destroy ${cluster}?`
          : "Working out what goes"}
      >
        {stage.kind === "choose"
          ? "First, what happens to its data."
          : checking
          ? "This takes some seconds and removes nothing."
          : going && nothing
          ? "It has no machines to delete. Type the name and choose Remove cluster to take it off the map."
          : going
          ? "This can't be undone. Nothing is removed until you choose Destroy cluster."
          : "Nothing was removed."}
      </StepHead>

      {stage.kind === "choose"
        ? (
          <>
            <Radios
              legend="Take one last backup"
              name="last-backup"
              value={choices.finalBackup === false ? "no" : "yes"}
              options={[
                {
                  value: "no",
                  label: "No",
                  note: "What is on it now is lost.",
                },
                {
                  value: "yes",
                  label: "Yes",
                  note: "Stops if the backup fails.",
                },
              ]}
              onChange={(v) =>
                setChoices((c) => ({
                  ...c,
                  // The cluster's own default: one with nothing to back up
                  // goes on without.
                  finalBackup: v === "no" ? false : null,
                }))}
            />
            <Radios
              legend={earlier === null
                ? "Its earlier backups"
                : `Its ${plural(earlier, "earlier backup")}`}
              name="earlier-backups"
              value={choices.backups}
              options={[
                {
                  value: "delete",
                  label: "Delete them",
                  note: "They can't be brought back.",
                },
                { value: "keep", label: "Keep them" },
              ]}
              onChange={(v) =>
                setChoices((c) => ({
                  ...c,
                  backups: v === "delete" ? "delete" : "keep",
                }))}
            />
            {choices.finalBackup === false && choices.backups === "delete"
              ? (
                <Alert variant="destructive">
                  <AlertTitle>No backup will be left</AlertTitle>
                  <AlertDescription>
                    What is on this cluster can't be restored afterwards.
                  </AlertDescription>
                </Alert>
              )
              : (
                <p className="text-sm text-muted-foreground">
                  With a backup kept, the cluster stays in the table, as
                  removed, until you delete it there.
                </p>
              )}
          </>
        )
        : null}

      {checking
        ? (
          <div aria-live="polite">
            <StageList
              live
              skewMs={stage.run?.clockOffsetMs}
              stages={checkStages(
                "destroy",
                stage.run ? fromRunState("", stage.run, null).steps : [],
              )}
            />
          </div>
        )
        : null}
      {stage.kind === "refused"
        ? (
          <Alert variant="destructive" role="alert">
            <AlertTitle>What it said</AlertTitle>
            <AlertDescription>{stage.error}</AlertDescription>
          </Alert>
        )
        : null}
      {reviewing && !plan
        ? (
          <p role="status" className="text-sm text-muted-foreground">
            Waiting for the plan. If it does not come, someone may have checked
            again since: check again too.
          </p>
        )
        : null}
      {plan && refused
        ? (
          <Alert variant="destructive" role="alert">
            <AlertTitle>Why</AlertTitle>
            <AlertDescription>
              {plan.refusals.map((r) => <span key={r}>{r}</span>)}
            </AlertDescription>
          </Alert>
        )
        : null}
      {goes.length > 0
        ? (
          <div>
            <h3
              className="text-sm font-semibold"
              style={{ color: "var(--swamp-danger)" }}
            >
              Goes for good
            </h3>
            <Lines rows={goes} />
          </div>
        )
        : null}
      {stays.length > 0
        ? (
          <div>
            <h3
              className="text-sm font-semibold"
              style={{ color: "var(--swamp-success)" }}
            >
              Stays
            </h3>
            <Lines rows={stays} />
          </div>
        )
        : null}
      {going
        ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor="confirm-destroy">
              Type {cluster} to {nothing ? "remove" : "destroy"} it
            </Label>
            <Input
              id="confirm-destroy"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              disabled={stage.kind === "starting"}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
          </div>
        )
        : null}
      {error
        ? (
          <Alert variant="destructive" role="alert">
            <AlertTitle>Not started</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )
        : null}
      {app.local
        ? (
          <p className="text-sm text-muted-foreground">
            The local dashboard starts no runs: open this app on swamp serve.
          </p>
        )
        : null}

      <StepFoot>
        {stage.kind === "choose"
          ? <Button variant="outline" onClick={close}>Cancel</Button>
          : (
            <Button
              variant="outline"
              disabled={checking || stage.kind === "starting"}
              onClick={() => setStage({ kind: "choose" })}
            >
              Back
            </Button>
          )}
        {stage.kind === "choose"
          ? (
            <Button disabled={app.local} onClick={check}>
              Review
            </Button>
          )
          : going
          ? (
            <Button
              variant="destructive"
              disabled={stage.kind === "starting" || !confirmed(going, typed)}
              onClick={destroy}
            >
              <Doing busy={stage.kind === "starting"} says="Starting">
                {nothing ? "Remove cluster" : "Destroy cluster"}
              </Doing>
            </Button>
          )
          : checking || over
          ? null
          : <Button onClick={check}>Check again</Button>}
      </StepFoot>
    </>
  );
}
