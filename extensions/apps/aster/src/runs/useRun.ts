import { useEffect, useRef, useState } from "react";
import { useSwamp, useWorkflowRun } from "@swamp-club/app-sdk/react";
import {
  endOf,
  fromHistory,
  fromRunState,
  type Opening,
  openRun,
  type OperationView,
  readEnd,
  type RunEnd,
} from "./operation.ts";

export interface FollowedRun {
  /** Null until the run's history has answered. */
  view: OperationView | null;
  following: boolean;
  opening: Opening | null;
  /** How the run ended, once its history says so. */
  end: RunEnd | null;
}

/**
 * One run, by the ID the path carries (from a run record). Reads its history
 * first: a finished run is shown as recorded, any other is attached to. A
 * reload restores the path and so attaches again. Leaving stops following
 * only; the workflow goes on.
 */
export function useFollowedRun(runId: string): FollowedRun {
  const { request } = useSwamp();
  const { run, following, attach, stop } = useWorkflowRun();
  const [opening, setOpening] = useState<Opening | null>(null);
  const rechecked = useRef(false);

  useEffect(() => {
    let current = true;
    setOpening(null);
    rechecked.current = false;
    void openRun((type, payload) => request(type, payload), runId).then(
      (next) => {
        if (!current) return;
        setOpening(next);
        if (next.kind === "attach") void attach(runId);
      },
    );
    return () => {
      current = false;
      stop();
    };
  }, [runId, request, attach, stop]);

  // When following ends (the run ended, or the attach failed), read the
  // history once more: the record is the truth for a finished run.
  useEffect(() => {
    if (
      opening?.kind !== "attach" || following || run.status === "idle" ||
      rechecked.current
    ) return;
    rechecked.current = true;
    let current = true;
    void openRun((type, payload) => request(type, payload), runId).then(
      (next) => {
        if (current && next.kind === "finished") setOpening(next);
      },
    );
    return () => {
      current = false;
    };
  }, [opening, following, run.status, runId, request]);

  const view = opening === null
    ? null
    : opening.kind === "finished"
    ? fromHistory(opening.history)
    : fromRunState(runId, run, opening.history?.workflowName ?? null);

  return {
    view,
    following,
    opening,
    end: opening?.kind === "finished" ? endOf(opening.history) : null,
  };
}

/**
 * How the given runs ended, for those that have. A record that still says
 * `running` may be of a cancelled run, which writes no outcome. Asked again
 * whenever `version` changes, until each has ended.
 */
export function useRunEnds(
  runIds: readonly string[],
  version: number,
): ReadonlyMap<string, RunEnd> {
  const { request, connected } = useSwamp();
  const [ends, setEnds] = useState<ReadonlyMap<string, RunEnd>>(new Map());
  const known = useRef(ends);
  known.current = ends;
  const key = runIds.join(" ");
  useEffect(() => {
    if (!connected) return;
    let current = true;
    for (const id of key.split(" ")) {
      if (!id || known.current.get(id)) continue;
      void readEnd((type, payload) => request(type, payload), id).then(
        (end) => {
          if (current && end) setEnds((m) => new Map(m).set(id, end));
        },
      );
    }
    return () => {
      current = false;
    };
  }, [key, version, request, connected]);
  return ends;
}
