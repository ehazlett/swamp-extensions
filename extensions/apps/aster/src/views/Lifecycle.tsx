import { type ReactNode, useState } from "react";
import { useSwamp } from "@swamp-club/app-sdk/react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Input,
  Label,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@swamp-club/ui";
import {
  type ClusterModel,
  desiredOf,
  observedOf,
  poolCounts,
} from "../clusters/clusters.ts";
import { buildDate, matches, shortWhen } from "../clusters/summary.ts";
import {
  ACTIONS,
  backupsOf,
  backupsStale,
  buildOf,
  driftOf,
  formatBytes,
  LOSES,
  type Open,
  operationWord,
  ready,
  repairable,
  type Review,
  reviewOf,
  ROTATION_KINDS,
  rotationView,
  scaleView,
  type Start,
  upgradeView,
} from "../lifecycle/lifecycle.ts";
import { runPath } from "../routes.ts";
import { Act, Doing, Link, Status } from "../ui.tsx";
import { useDialogs } from "./Dialogs.tsx";
import { Refresh } from "./Refresh.tsx";
import { Lines, Radios, StepFoot, StepHead } from "./Steps.tsx";
import { runWorkflow, startRun, WORKFLOWS } from "../wizard/wizard.ts";

/** Starts a run and shows it here; a refused start is an error to show. */
export function useStart() {
  const { client, app } = useSwamp();
  const { open } = useDialogs();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async (s: Start) => {
    setBusy(true);
    setError(null);
    const started = await startRun(client, s.workflow, s.inputs);
    setBusy(false);
    if ("runId" in started) {
      open({
        kind: "run",
        runId: started.runId,
        cluster: typeof s.inputs.cluster === "string" ? s.inputs.cluster : null,
      });
    } else setError(started.error);
  };
  return { start, busy, error, off: busy || app.local };
}

/** Makes a plan and stays here: its record is shown once it is written. */
function useReview() {
  const { client, app } = useSwamp();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<
    { error: string; runId: string | undefined } | null
  >(null);
  const plan = async (s: Start) => {
    setBusy(true);
    setFailed(null);
    const { state, error } = await runWorkflow(client, s.workflow, s.inputs);
    setFailed(error ? { error, runId: state.runId } : null);
    setBusy(false);
  };
  return { plan, busy, failed, off: busy || app.local };
}

function Problem({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Alert variant="destructive" role="alert">
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

/** What has to be read before the button works. */
function Accept(
  { id, checked, onChange, children }: {
    id: string;
    checked: boolean;
    onChange: (on: boolean) => void;
    children: ReactNode;
  },
) {
  return (
    <label htmlFor={id} className="flex items-start gap-2 text-sm">
      <input
        id={id}
        type="checkbox"
        className="mt-1"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>{children}</span>
    </label>
  );
}

/**
 * A plan's outcome above its body: refused, failed, out of date, or nothing
 * to do. The body and the button show only for one that can be started.
 */
function Reviewed(
  { review, failed, nothing, children }: {
    review: Review | null;
    failed: { error: string; runId: string | undefined } | null;
    nothing: string;
    children: ReactNode;
  },
) {
  // The record says why better than the workflow's verdict does; a run that
  // was refused, or made no plan, has the behavior's own words.
  const recorded = failed && review?.status === "refused" &&
    review.runId === failed.runId;
  if (failed && !recorded) {
    return <Problem title="Not planned">{failed.error}</Problem>;
  }
  if (!review) return null;
  if (!review.current) {
    return (
      <p className="text-sm text-muted-foreground">
        The plan of {shortWhen(review.plannedAt)}{" "}
        is from before the last change: plan again.
      </p>
    );
  }
  if (review.status === "refused" || review.status === "failed") {
    return (
      <Problem title={`Plan ${review.status}`}>
        {review.reason || "It made no plan."} {review.runId
          ? <Link to={runPath(review.runId)}>Open its run</Link>
          : null}
      </Problem>
    );
  }
  if (review.status === "nothing") {
    return (
      <p className="text-sm">
        {review.reason || nothing}{" "}
        <span className="text-muted-foreground">
          (planned {shortWhen(review.plannedAt)})
        </span>
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm">Plan of {shortWhen(review.plannedAt)}:</p>
      {children}
    </div>
  );
}

const dangerous = (action: string) =>
  action === "remove" || action === "replace" || action === "delete"
    ? { color: "var(--swamp-danger)", borderColor: "var(--swamp-danger)" }
    : undefined;

/** An operation that stopped part way: go on with it, or, of an upgrade, back. */
export function OpenOperation(
  { open }: { open: Open },
) {
  const { start, off, error } = useStart();
  const [accepted, setAccepted] = useState(false);
  const { run, goBack } = open;
  return (
    <Alert>
      <AlertTitle>
        {run.request?.back === true
          ? "Going back from an upgrade"
          : `The ${operationWord(run.kind)}`}{" "}
        {open.cutOff ? "was cut off" : `is ${run.status}`}
      </AlertTitle>
      <AlertDescription className="flex flex-col gap-3">
        <span>{run.reason || "Its run ended before it said how."}</span>
        <span>
          The cluster may refuse other operations until this one is over.{" "}
          <Link to={runPath(run.runId)}>Open its run</Link>
        </span>
        {goBack
          ? (
            <Accept
              id="accept-back"
              checked={accepted}
              onChange={setAccepted}
            >
              {LOSES.back}
            </Accept>
          )
          : null}
        <span className="flex flex-wrap gap-2">
          <Act size="sm" act={() => start(open.goOn)} disabled={off}>
            Go on with the {operationWord(run.kind)}
          </Act>
          {goBack
            ? (
              <Act
                size="sm"
                variant="destructive"
                act={() => start(goBack)}
                disabled={off || !accepted}
              >
                Go back to the old build
              </Act>
            )
            : null}
        </span>
        {error ? <Problem title="Not started">{error}</Problem> : null}
      </AlertDescription>
    </Alert>
  );
}

/** What a scale would do with every worker, and its button. */
export function ScaleReview(
  { model, back }: {
    model: ClusterModel;
    /** Beside its button. */
    back?: ReactNode;
  },
) {
  const { start, off, error } = useStart();
  const review = reviewOf(model, "scale");
  const view = scaleView(review?.plan ?? {});
  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Worker</TableHead>
            <TableHead>Action</TableHead>
            <TableHead>Machine now</TableHead>
            <TableHead>Size</TableHead>
            <TableHead>Why</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {view.changes.map((c) => (
            <TableRow key={c.name}>
              <TableCell className="font-medium">{c.name}</TableCell>
              <TableCell>
                <Badge variant="outline" style={dangerous(c.action)}>
                  {c.action}
                </Badge>
              </TableCell>
              <TableCell>{c.machine}</TableCell>
              <TableCell>{c.size}</TableCell>
              <TableCell className="text-muted-foreground">
                {c.reason || "–"}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {view.gaps.map((g) => (
        <Alert key={g.pool}>
          <AlertTitle>Pool {g.pool} has no worker for a while</AlertTitle>
          <AlertDescription>
            {g.reason || "Its steps wait until one is there."}
          </AlertDescription>
        </Alert>
      ))}
      {view.waiting.length > 0
        ? (
          <p className="text-sm">
            Left for another scale:{" "}
            {view.waiting.join(", ")}. Plan and scale again after this one.
          </p>
        )
        : null}
      <p className="text-sm text-muted-foreground">
        A worker that is replaced or removed finishes its running steps first.
      </p>
      {error ? <Problem title="Not started">{error}</Problem> : null}
      <StepFoot>
        {back ?? <span />}
        <Act
          act={() =>
            ready(review) && start({
              workflow: WORKFLOWS.scale,
              inputs: { cluster: model.name, fingerprint: review.fingerprint },
            })}
          disabled={off || !ready(review)}
        >
          Scale
        </Act>
      </StepFoot>
    </>
  );
}

/** Its workers: how many there are, changing that, or making it so. */
export function Workers({ model }: { model: ClusterModel }) {
  const { plan, busy, failed, off } = useReview();
  const { open } = useDialogs();
  const pools = poolCounts(desiredOf(model), observedOf(model));
  const review = reviewOf(model, "scale");
  const change = (
    <Button
      variant={ready(review) ? "outline" : "default"}
      onClick={() => open({ kind: "new", cluster: model.name })}
    >
      Change workers
    </Button>
  );
  return (
    <>
      <StepHead title="Workers">Add, remove or resize workers.</StepHead>
      {pools.length === 0
        ? <p className="text-sm">None. The serve runs every job itself.</p>
        : (
          <Lines
            rows={pools.map((p) => [
              `Pool ${p.name}`,
              p.desired === null
                ? `${p.seen} there, none wanted`
                : `${p.observed ?? "–"} of ${p.desired} running`,
            ])}
          />
        )}
      <div className="flex flex-col gap-3">
        <div>
          <Button
            variant="outline"
            size="sm"
            disabled={off}
            onClick={() =>
              plan({
                workflow: WORKFLOWS.scalePlan,
                inputs: { cluster: model.name },
              })}
          >
            <Doing busy={busy} says="Checking">Check against its spec</Doing>
          </Button>
        </div>
        <Reviewed
          review={review}
          failed={failed}
          nothing="Every worker is as desired."
        >
          <ScaleReview model={model} back={change} />
        </Reviewed>
      </div>
      {ready(review) && !failed ? null : (
        <StepFoot>
          <span />
          {change}
        </StepFoot>
      )}
    </>
  );
}

export function Upgrade({ model }: { model: ClusterModel }) {
  const { plan, busy, failed, off } = useReview();
  const { start, off: starting, error } = useStart();
  const [build, setBuild] = useState("");
  const review = reviewOf(model, "upgrade");
  const to = upgradeView(review?.plan ?? {});
  const can = ready(review) && !failed;
  const check = (variant: "default" | "outline") => (
    <Button
      variant={variant}
      disabled={off}
      onClick={() =>
        plan({
          workflow: WORKFLOWS.upgradePlan,
          inputs: { cluster: model.name, build: build.trim() },
        })}
    >
      <Doing busy={busy} says="Checking">
        {can ? "Check again" : "Check for upgrade"}
      </Doing>
    </Button>
  );
  return (
    <>
      <StepHead title="Swamp build">
        The version of swamp this cluster runs.
      </StepHead>
      <Lines
        rows={[[
          "Running now",
          <span key="build" className="font-mono text-xs break-all">
            {buildOf(model) ?? "not known"}
          </span>,
        ]]}
      />
      <div className="flex flex-col gap-2">
        <Label htmlFor="build">Upgrade to</Label>
        <Input
          id="build"
          value={build}
          placeholder="The Hub's build"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setBuild(e.target.value)}
        />
      </div>
      <Reviewed
        review={review}
        failed={failed}
        nothing="The cluster runs that build."
      >
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">From</dt>
          <dd className="font-mono text-xs">{to?.from ?? "–"}</dd>
          <dt className="text-muted-foreground">To</dt>
          <dd className="font-mono text-xs">{to?.to ?? "–"}</dd>
        </dl>
        <p className="text-sm">
          The member is backed up, then its serve and each worker in turn get
          the new build. When the serve fails on it, the cluster goes back by
          itself to the state from just before; what the member did in between
          is lost then.
        </p>
        {error ? <Problem title="Not started">{error}</Problem> : null}
      </Reviewed>
      <StepFoot>
        {can ? check("outline") : <span />}
        {can
          ? (
            <Act
              disabled={starting}
              act={() =>
                ready(review) && start({
                  workflow: WORKFLOWS.upgrade,
                  inputs: {
                    cluster: model.name,
                    fingerprint: review.fingerprint,
                  },
                })}
            >
              Upgrade
            </Act>
          )
          : check("default")}
      </StepFoot>
    </>
  );
}

export function Repair({ model }: { model: ClusterModel }) {
  const { start, off, error } = useStart();
  const drift = driftOf(model);
  const plan = matches(model);
  return (
    <>
      <StepHead title="Repair">
        Compares the cluster with its plan, and puts back what a repair can.
      </StepHead>
      <Lines
        rows={[
          [
            "Matches the plan",
            plan.ok ? "Yes" : plan.text,
          ],
          ["Checked", drift ? shortWhen(drift.at) : "Never"],
        ]}
      />
      {drift
        ? (
          <div className="flex flex-col gap-3">
            {drift.status === "refused"
              ? <p className="text-sm">No report: {drift.reason}</p>
              : null}
            {drift.findings.length > 0
              ? (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>What</TableHead>
                      <TableHead>Found</TableHead>
                      <TableHead>What to do</TableHead>
                      <TableHead>Reason</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {drift.findings.map((f, i) => (
                      <TableRow key={i}>
                        <TableCell className="font-medium">
                          {f.subject}
                        </TableCell>
                        <TableCell>
                          {f.cause}
                          {f.lasting === "transient" ? " (may pass)" : ""}
                        </TableCell>
                        <TableCell>{ACTIONS[f.action] ?? f.action}</TableCell>
                        <TableCell className="text-muted-foreground">
                          {f.reason || "–"}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )
              : null}
            {drift.stale
              ? (
                <p className="text-sm text-muted-foreground">
                  The cluster changed since this report: refresh.
                </p>
              )
              : drift.repairReason && drift.repair !== "available"
              ? <p className="text-sm">Repair: {drift.repairReason}</p>
              : null}
            {error ? <Problem title="Not started">{error}</Problem> : null}
          </div>
        )
        : null}
      <StepFoot>
        <Refresh cluster={model.name} label="Check now" />
        {drift?.status === "drift" && repairable(drift)
          ? (
            <Act
              disabled={off}
              act={() =>
                start({
                  workflow: WORKFLOWS.repair,
                  inputs: {
                    cluster: model.name,
                    fingerprint: drift.fingerprint!,
                  },
                })}
            >
              Repair what a repair can
            </Act>
          )
          : null}
      </StepFoot>
    </>
  );
}

export function Backups({ model }: { model: ClusterModel }) {
  const { start, off, error } = useStart();
  const [restoring, setRestoring] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [newMachine, setNewMachine] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const list = backupsOf(model);
  const all = list?.backups ?? [];
  const backup = all.find((b) => b.id === chosen);
  const problem = error ? <Problem title="Not started">{error}</Problem> : null;
  if (restoring) {
    return (
      <>
        <StepHead title={`Restore ${model.name}?`}>
          Its state goes back to what a backup holds.
        </StepHead>
        <Radios
          legend="Backup"
          name="backup"
          value={chosen ?? ""}
          options={all.map((b) => ({
            value: b.id,
            label: shortWhen(b.createdAt),
            note: formatBytes(b.size),
          }))}
          onChange={(id) => {
            setChosen(id);
            setAccepted(false);
          }}
        />
        {backup
          ? (
            <>
              <Lines
                rows={[
                  [
                    "Build then",
                    <span key="v" className="font-mono text-xs break-all">
                      {backup.version ?? "–"}
                    </span>,
                  ],
                  ["Workers then", backup.workers.join(", ") || "None"],
                ]}
              />
              <Accept
                id="new-machine"
                checked={newMachine}
                onChange={(on) => {
                  setNewMachine(on);
                  // What is lost is another thing now.
                  setAccepted(false);
                }}
              >
                The serve's machine is gone: restore onto a new one.
              </Accept>
              <Accept
                id="accept-restore"
                checked={accepted}
                onChange={setAccepted}
              >
                {LOSES.restore} {newMachine
                  ? "On a new machine there is no replaced state to put back when it fails."
                  : "When it fails, the state it replaced is put back."}
              </Accept>
            </>
          )
          : null}
        {problem}
        <StepFoot>
          <Button variant="outline" onClick={() => setRestoring(false)}>
            Back
          </Button>
          <Act
            variant="destructive"
            disabled={off || !accepted || !backup}
            act={() =>
              backup && start({
                workflow: WORKFLOWS.restore,
                inputs: { cluster: model.name, backup: backup.id, newMachine },
              })}
          >
            Restore this backup
          </Act>
        </StepFoot>
      </>
    );
  }
  return (
    <>
      <StepHead title="Backups">
        {list
          ? `On the Hub's disk, as of ${
            shortWhen(list.at)
          }. The serve is down while a new one is made.`
          : "Not read yet: refresh the cluster."}
      </StepHead>
      {list && backupsStale(model, list.at)
        ? <p className="text-sm">A newer backup was taken: refresh.</p>
        : null}
      {list && list.unreadable > 0
        ? (
          <p className="text-sm">
            {list.unreadable} file(s) in the backup directory cannot be read.
          </p>
        )
        : null}
      {list && all.length === 0
        ? <p className="text-sm">There is none.</p>
        : null}
      {all.length > 0
        ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Taken</TableHead>
                <TableHead>Build</TableHead>
                <TableHead>Size</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {all.map((b) => (
                <TableRow key={b.id}>
                  <TableCell title={b.id}>{shortWhen(b.createdAt)}</TableCell>
                  <TableCell title={b.version ?? undefined}>
                    {buildDate(b.version)}
                  </TableCell>
                  <TableCell className="tabular-nums">
                    {formatBytes(b.size)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )
        : null}
      {problem}
      <StepFoot>
        {all.length > 0
          ? (
            <Button
              variant="outline"
              onClick={() => {
                setChosen(null);
                setAccepted(false);
                setNewMachine(false);
                setRestoring(true);
              }}
            >
              Restore one
            </Button>
          )
          : <span />}
        <Act
          disabled={off}
          act={() =>
            start({
              workflow: WORKFLOWS.backup,
              inputs: { cluster: model.name },
            })}
        >
          Back up now
        </Act>
      </StepFoot>
    </>
  );
}

const label = (kind: string) =>
  ROTATION_KINDS.find((k) => k.kind === kind)?.label ?? kind;

export function Credentials({ model }: { model: ClusterModel }) {
  const { plan, busy, failed, off } = useReview();
  const { start, off: starting, error } = useStart();
  const [kinds, setKinds] = useState<string[]>(
    ROTATION_KINDS.map((k) => k.kind),
  );
  const drift = driftOf(model);
  const review = reviewOf(model, "rotate");
  const view = rotationView(review?.plan ?? {});
  const can = ready(review) && !failed;
  const check = (variant: "default" | "outline") => (
    <Button
      variant={variant}
      // none chosen would mean all of them
      disabled={off || kinds.length === 0}
      onClick={() =>
        plan({
          workflow: WORKFLOWS.rotatePlan,
          inputs: { cluster: model.name, kinds },
        })}
    >
      <Doing busy={busy} says="Checking">
        {can ? "Check again" : "Check a rotation"}
      </Doing>
    </Button>
  );
  const seconds = (n: number | null, each = true) =>
    n === null ? "" : `, about ${n} s${each ? " each" : ""}`;
  return (
    <>
      <StepHead title="Credentials">
        {drift
          ? `When each one ends, as of ${shortWhen(drift.at)}.`
          : "When they end is not read yet: refresh the cluster."}
      </StepHead>
      {drift && drift.credentials.length > 0
        ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Of</TableHead>
                <TableHead>Credential</TableHead>
                <TableHead>Ends</TableHead>
                <TableHead>State</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {drift.credentials.map((c) => (
                <TableRow key={`${c.of}-${c.kind}`}>
                  <TableCell className="font-medium">{c.of}</TableCell>
                  <TableCell>{c.kind}</TableCell>
                  <TableCell className="tabular-nums">
                    {shortWhen(c.expiresAt)}
                  </TableCell>
                  <TableCell>
                    <Status status={c.state} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )
        : null}
      <fieldset className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        <legend className="mb-1 font-medium">Rotate</legend>
        {ROTATION_KINDS.map((k) => (
          <label key={k.kind} className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={kinds.includes(k.kind)}
              onChange={(e) =>
                setKinds(
                  ROTATION_KINDS.map((x) =>
                    x.kind
                  ).filter((x) =>
                    x === k.kind ? e.target.checked : kinds.includes(x)
                  ),
                )}
            />
            {k.label}
          </label>
        ))}
      </fieldset>
      <Reviewed
        review={review}
        failed={failed}
        nothing="There is nothing to rotate."
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Credential</TableHead>
              <TableHead>Of</TableHead>
              <TableHead>Plan</TableHead>
              <TableHead>Why</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {view.parts.map((p) => (
              <TableRow key={`${p.kind}-${p.of}`}>
                <TableCell>{label(p.kind)}</TableCell>
                <TableCell>{p.of}</TableCell>
                <TableCell>
                  <Badge variant="outline">
                    {p.result === "planned" ? "rotate" : p.result}
                  </Badge>
                </TableCell>
                <TableCell className="text-muted-foreground">
                  {p.reason || "–"}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <ul className="list-disc pl-5 text-sm">
          {view.serveRestarts > 0
            ? (
              <li>
                The serve restarts {view.serveRestarts === 1
                  ? "once"
                  : `${view.serveRestarts} times`}
                {seconds(view.seconds.serve, view.serveRestarts > 1)}.
              </li>
            )
            : null}
          {view.workerRestarts.length > 0
            ? (
              <li>
                Workers restart one at a time{seconds(view.seconds.worker)}:
                {" "}
                {view.workerRestarts.map((w) => `${w.name} (${w.restarts})`)
                  .join(", ")}.
              </li>
            )
            : null}
          {view.newCa
            ? (
              <li>
                The CA is another one: workers trust both meanwhile.
              </li>
            )
            : null}
          {view.certificateEnd.next
            ? (
              <li>
                The certificate ends {shortWhen(view.certificateEnd.now)}{" "}
                now, the new one {shortWhen(view.certificateEnd.next)}.
              </li>
            )
            : null}
          {view.notes.map((n) => <li key={n}>{n}</li>)}
        </ul>
        {error ? <Problem title="Not started">{error}</Problem> : null}
      </Reviewed>
      <StepFoot>
        {can ? check("outline") : <span />}
        {can
          ? (
            <Act
              disabled={starting}
              act={() =>
                ready(review) && start({
                  workflow: WORKFLOWS.rotate,
                  // the kinds the plan was made for, not those chosen since
                  inputs: {
                    cluster: model.name,
                    fingerprint: review.fingerprint,
                    kinds: view.kinds,
                  },
                })}
            >
              Rotate {view.kinds.map(label).join(", ")}
            </Act>
          )
          : check("default")}
      </StepFoot>
    </>
  );
}
