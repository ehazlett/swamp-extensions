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
import type { MemberRead } from "../clusters/members.ts";
import { backupsOf } from "../lifecycle/lifecycle.ts";
import { clusterPath, runPath } from "../routes.ts";
import { fromRunState } from "../runs/operation.ts";
import { checkStages } from "../runs/progress.ts";
import { type Ends, topologyOf, withNode } from "../topology/topology.ts";
import { Link, when } from "../ui.tsx";
import { goingNode } from "../wizard/going.ts";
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
import { Beside, Choice, Lines, StepFoot, StepHead } from "./Steps.tsx";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What goes and what stays, each as a name and what it is. */
function linesOf(p: DestroyPreview) {
  const goes: [string, string][] = [];
  const stays: [string, string][] = [];
  if (p.status === "nothing") {
    goes.push([
      "Its place on the map",
      "The table lists it under Show removed",
    ]);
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
      b.createdAt ? when(b.createdAt) : b.id,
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
  if (p.kept.length) stays.push(["Also kept", p.kept.join(", ")]);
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
 * Destroying a cluster, in steps beside the map: what happens to its backups,
 * then a plan (aster-cluster-destroy-plan) of what goes and what stays, and
 * its name typed. Destroy (aster-cluster-destroy) takes that plan only, and
 * refuses one that is not the newest or no longer matches the cluster. One
 * whose machines are gone already is destroyed too: that takes it off the map.
 */
export function Destroy(
  { model, models, read, ends }: {
    model: ClusterModel;
    models: Map<string, ClusterModel>;
    read: MemberRead;
    ends: Ends;
  },
) {
  const { client, app, navigate } = useSwamp();
  const cluster = model.name;
  const [stage, setStage] = useState<Stage>({ kind: "choose" });
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [choices, setChoices] = useState<DestroyChoices>({
    finalBackup: null,
    backups: "keep",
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
    if ("runId" in started) navigate(runPath(started.runId));
    else {
      setError(started.error);
      setStage(back);
    }
  };

  const all = topologyOf(models, read, ends);
  const now = all.clusters.find((c) => c.name === cluster) ?? null;
  const map = going && !nothing
    ? withNode(all, goingNode(model, going, now, "plan"))
    : all;
  const checking = stage.kind === "checking";

  return (
    <Beside map={map} selected={cluster} label={`Destroy ${cluster}`}>
      <StepHead
        step={stage.kind === "choose" ? 0 : 1}
        steps={["Backups", "Review"]}
        title={stage.kind === "choose"
          ? `Destroy ${cluster}`
          : stage.kind === "refused"
          ? "The check did not finish"
          : refused
          ? "This cluster can't be destroyed now"
          : over
          ? "Nothing is left to remove"
          : nothing
          ? "Only its place on the map is left"
          : plan
          ? "This is what goes"
          : "Working out what goes"}
      >
        {stage.kind === "choose"
          ? "First, decide what happens to its backups."
          : checking
          ? "This takes some seconds and removes nothing."
          : going && nothing
          ? "It has no machines to delete. Type the name and choose Remove cluster to take it off the map."
          : going
          ? "Nothing is removed until you type the name and choose Destroy."
          : "Nothing was removed."}
      </StepHead>

      {stage.kind === "choose"
        ? (
          <>
            <Choice
              id="last-backup"
              label="Take one last backup?"
              value={choices.finalBackup === false ? "no" : "yes"}
              options={[
                {
                  value: "yes",
                  label: "Yes",
                  note: "Stops if the backup fails",
                },
                {
                  value: "no",
                  label: "No",
                  note: "What is on it now is lost",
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
            <Choice
              id="earlier-backups"
              label="Its earlier backups"
              value={choices.backups}
              options={[
                {
                  value: "keep",
                  label: "Keep them",
                  note: earlier === null
                    ? undefined
                    : `${earlier} at the last refresh`,
                },
                {
                  value: "delete",
                  label: "Delete them",
                  note: "They can't be brought back",
                },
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
              : null}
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
          ? (
            <Button asChild variant="outline">
              <Link to={clusterPath(cluster)} className="">Cancel</Link>
            </Button>
          )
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
              Next: Review
            </Button>
          )
          : going
          ? (
            <Button
              variant="destructive"
              disabled={stage.kind === "starting" || !confirmed(going, typed)}
              onClick={destroy}
            >
              {stage.kind === "starting"
                ? "Starting"
                : nothing
                ? "Remove cluster"
                : "Destroy cluster"}
            </Button>
          )
          : checking || over
          ? null
          : <Button onClick={check}>Check again</Button>}
      </StepFoot>
    </Beside>
  );
}
