import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useSwamp } from "@swamp-club/app-sdk/react";
import { Button } from "@swamp-club/ui";
import { addressOf, isAddressRun } from "../clusters/address.ts";
import type { ClusterModel, Tone } from "../clusters/clusters.ts";
import type { MemberRead } from "../clusters/members.ts";
import { clusterPath, runPath } from "../routes.ts";
import type { OperationView } from "../runs/operation.ts";
import {
  destroyProgressOf,
  keptBackups,
  lasted,
  nodeDuring,
  progressOf,
  removedBy,
  type Stage,
  type StageStatus,
} from "../runs/progress.ts";
import { machinesUp, topologyOf, withNode } from "../topology/topology.ts";
import { Link } from "../ui.tsx";
import { goingNode } from "../wizard/going.ts";
import { destroyPreviewOf } from "../wizard/wizard.ts";
import { AddressLinks, Approval } from "./Address.tsx";
import { useDialogs, useInside } from "./Dialogs.tsx";
import { Beside, StepFoot, StepHead } from "./Steps.tsx";
import { Dot, TopologyMap } from "./Topology.tsx";

const TONES: Record<StageStatus, Tone> = {
  waiting: "cancelled",
  active: "running",
  done: "success",
  stopped: "danger",
  unreached: "cancelled",
};
const SAYS: Record<StageStatus, string> = {
  waiting: "waiting",
  active: "under way",
  done: "done",
  stopped: "stopped",
  unreached: "not reached",
};

/** The time now, each second, while something counts. */
function useNow(counting: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!counting) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [counting]);
  return now;
}

function StageRow({ stage, now }: { stage: Stage; now: number }) {
  const { status, startedAt, endedAt } = stage;
  const idle = status === "waiting" || status === "unreached";
  const time = startedAt && !idle && (endedAt || status === "active")
    ? lasted((endedAt ? Date.parse(endedAt) : now) - Date.parse(startedAt))
    : "";
  return (
    <li
      className="flex items-baseline gap-3 border-t py-3 first:border-t-0"
      aria-current={status === "active" ? "step" : undefined}
    >
      <Dot tone={TONES[status]} hollow={idle} pulse={status === "active"} />
      <span className="min-w-0 flex-1">
        <span
          className={idle ? "block text-muted-foreground" : "block font-medium"}
        >
          {stage.label}
          <span className="sr-only">, {SAYS[status]}</span>
        </span>
        {stage.detail
          ? (
            <span className="block text-sm break-words text-muted-foreground">
              {stage.detail}
            </span>
          )
          : null}
        {stage.now
          ? <span className="block text-sm break-words">{stage.now}…</span>
          : null}
      </span>
      <span className="text-sm whitespace-nowrap tabular-nums text-muted-foreground">
        {time}
      </span>
    </li>
  );
}

/** Stages with how long each took, or has taken so far. */
export function StageList(
  { stages, live, skewMs = 0 }: {
    stages: readonly Stage[];
    live: boolean;
    skewMs?: number;
  },
) {
  const now = useNow(live) - skewMs;
  return (
    <ol aria-label="Progress">
      {stages.map((s) => <StageRow key={s.key} stage={s} now={now} />)}
    </ol>
  );
}

/** A destroy as what it removes, on the map and beside it. */
export function DestroyProgress(
  { cluster, view, models, read }: {
    cluster: string;
    view: OperationView;
    models: Map<string, ClusterModel>;
    read: MemberRead;
  },
) {
  // Its own run deletes what is recorded of it at the end: what was there last
  // is still what this run did.
  const last = useRef<ClusterModel | undefined>(undefined);
  const there = models.get(cluster);
  if (there?.runs.some((r) => r.runId === view.runId)) last.current = there;
  const model = last.current ?? there;
  const own = model?.runs.find((r) => r.runId === view.runId);
  const newest = destroyPreviewOf(model);
  // A later plan says nothing about this run.
  const plan = newest && own?.fingerprint === newest.fingerprint
    ? newest
    : null;
  const progress = destroyProgressOf(view, model, plan);
  const { live, done } = progress;
  const refused = own?.status === "refused";
  // Its machines are gone, and what Aster kept of it is not.
  const listed = progress.stages.some((s) =>
    s.key === "clear" && s.status === "stopped"
  );
  const all = topologyOf(models, read);
  const now = all.clusters.find((c) => c.name === cluster) ?? null;
  const map = model && plan
    ? withNode(
      all,
      goingNode(
        model,
        plan,
        now,
        live ? "live" : done ? "done" : "stopped",
        removedBy(view, plan, progress),
      ),
    )
    : all;
  const kept = keptBackups(plan);
  const inside = useInside();
  const { open, close } = useDialogs();
  const { navigate } = useSwamp();
  const body = (
    <>
      <StepHead
        title={live
          ? `Destroying ${cluster}`
          : done
          ? `${cluster} is gone`
          : refused
          ? `${cluster} was not destroyed`
          : listed
          ? `${cluster} is destroyed, but still listed`
          : `${cluster} is not all gone`}
      >
        {live
          ? inside
            ? "You can close this. It goes on without it."
            : "You can leave this page: the work goes on, and the run stays under Operations."
          : done
          ? kept > 0
            ? "It stays in the table until you delete its backups. You can use its name again."
            : "You can use its name again."
          : refused
          ? "Nothing was removed. Check it again to see why."
          : listed
          ? "Its machines are gone. Some of its records or keys could not be deleted."
          : "Check again what is left, and go on from there."}
      </StepHead>
      <StageList
        stages={progress.stages}
        live={live}
        skewMs={view.skewMs}
      />
      {done && plan
        ? (
          <p className="text-sm">
            {kept === 0
              ? "No backups were kept."
              : kept === 1
              ? "1 backup was kept."
              : `${kept} backups were kept.`}
          </p>
        )
        : null}
      {live ? <RunFoot runId={view.runId} /> : (
        <StepFoot>
          {done && there
            ? (
              <Button
                variant="outline"
                onClick={() => open({ kind: "new", cluster })}
              >
                Create it again
              </Button>
            )
            : inside
            ? <LogLink runId={view.runId} />
            : <span />}
          {done
            ? (
              <Button
                onClick={() => {
                  close();
                  navigate("/");
                }}
              >
                {inside ? "Done" : "Back to the map"}
              </Button>
            )
            : listed
            ? (
              <Button
                onClick={() => open({ kind: "purge", clusters: [cluster] })}
              >
                Delete what is left
              </Button>
            )
            : (
              <Button onClick={() => open({ kind: "destroy", cluster })}>
                {refused ? "Check again" : "Check what is left"}
              </Button>
            )}
        </StepFoot>
      )}
    </>
  );
  return inside
    ? body
    : (
      <Beside map={map} selected={cluster} label={`Destroy ${cluster}`}>
        {body}
      </Beside>
    );
}

function LogLink({ runId }: { runId: string }) {
  return (
    <Button asChild variant="outline">
      <Link to={runPath(runId)} className="">Open run log</Link>
    </Button>
  );
}

/** Under an operation that is followed in a dialog. */
export function RunFoot({ runId, children }: {
  runId: string;
  /** The way on, instead of Close. */
  children?: ReactNode;
}) {
  const { close } = useDialogs();
  if (!useInside()) return null;
  return (
    <StepFoot>
      <LogLink runId={runId} />
      {children ?? <Button variant="outline" onClick={close}>Close</Button>}
    </StepFoot>
  );
}

/** An apply as what it makes: the cluster on the map, and its stages. */
export function ApplyProgress(
  { cluster, view, models, read }: {
    cluster: string;
    view: OperationView;
    models: Map<string, ClusterModel>;
    read: MemberRead;
  },
) {
  const model = models.get(cluster);
  const progress = useMemo(() => progressOf(view, model), [view, model]);
  const map = useMemo(() => {
    // An older run's machines are not what the cluster has now.
    const last = model?.runs.find((r) => !isAddressRun(r));
    if (!model || last?.runId !== view.runId) return null;
    const t = topologyOf(new Map([[cluster, model]]), read);
    return {
      ...t,
      clusters: t.clusters.map((n) => nodeDuring(n, view, model, progress)),
    };
  }, [cluster, model, view, progress, read]);
  const now = useNow(progress.live) - view.skewMs;
  const node = map?.clusters[0];
  const machines = node ? machinesUp(node) : null;
  const took = view.startedAt
    ? lasted(
      (view.endedAt ? Date.parse(view.endedAt) : now) -
        Date.parse(view.startedAt),
    )
    : null;
  const { first, live, done } = progress;
  const address = model ? addressOf(model) : null;
  const title = live
    ? `${first ? "Creating" : "Applying"} ${cluster}`
    : done
    ? `${cluster} is ${first ? "ready" : "as desired"}`
    : `${cluster} stopped part way`;
  if (useInside()) {
    return (
      <>
        <StepHead title={title}>
          {live
            ? "You can close this. It goes on without it."
            : done
            ? `It took ${took ?? "a moment"}.`
            : "Go on from the cluster's page."}
        </StepHead>
        <Approval address={address} />
        <StageList stages={progress.stages} live={live} skewMs={view.skewMs} />
        {done && address?.state === "open" && address.hostname
          ? <AddressLinks hostname={address.hostname} />
          : null}
        <RunFoot runId={view.runId}>
          {live ? undefined : (
            <Button asChild>
              <Link to={clusterPath(cluster)} className="">Open cluster</Link>
            </Button>
          )}
        </RunFoot>
      </>
    );
  }
  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold break-words">{title}</h2>
          <p className="text-sm tabular-nums text-muted-foreground">
            {[
              machines
                ? `${machines.up} of ${machines.wanted} machines up`
                : "",
              took
                ? live
                  ? `${took} so far`
                  : done
                  ? `took ${took}`
                  : `stopped after ${took}`
                : "",
            ].filter(Boolean).join(", ")}
          </p>
        </div>
        <Button asChild variant={live ? "outline" : "default"}>
          <Link to={clusterPath(cluster)} className="">
            {live || done ? "Open cluster" : "Go on from the cluster's page"}
          </Link>
        </Button>
      </div>
      <Approval address={address} />
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_20rem]">
        {map && node
          ? (
            <div className="hidden min-w-0 md:block">
              <TopologyMap model={map} selected={cluster} />
            </div>
          )
          : null}
        <div className="rounded-xl border bg-card px-5 py-2">
          <ol aria-label="Progress">
            {progress.stages.map((s) => (
              <StageRow key={s.key} stage={s} now={now} />
            ))}
          </ol>
          {done && address?.state === "open" && address.hostname
            ? (
              <div className="border-t py-3">
                <AddressLinks hostname={address.hostname} />
              </div>
            )
            : null}
          {live
            ? (
              <p className="border-t py-3 text-sm text-muted-foreground">
                You can leave this page: the work goes on, and the run stays
                under Operations.
              </p>
            )
            : null}
        </div>
      </div>
    </section>
  );
}
