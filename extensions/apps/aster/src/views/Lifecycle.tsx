import { type ReactNode, useState } from "react";
import { useSwamp } from "@swamp-club/app-sdk/react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@swamp-club/ui";
import type { ClusterModel } from "../clusters/clusters.ts";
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
import { newPath, runPath } from "../routes.ts";
import { Link, Status, when } from "../ui.tsx";
import { runWorkflow, startRun, WORKFLOWS } from "../wizard/wizard.ts";

/** Starts a run and goes to it; a refused start is an error to show. */
export function useStart() {
  const { client, app, navigate } = useSwamp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async (s: Start) => {
    setBusy(true);
    setError(null);
    const started = await startRun(client, s.workflow, s.inputs);
    if ("runId" in started) navigate(runPath(started.runId));
    else {
      setError(started.error);
      setBusy(false);
    }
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
        The plan of {when(review.plannedAt)}{" "}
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
          (planned {when(review.plannedAt)})
        </span>
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm">Plan of {when(review.plannedAt)}:</p>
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
          <Button size="sm" onClick={() => start(open.goOn)} disabled={off}>
            Go on with the {operationWord(run.kind)}
          </Button>
          {goBack
            ? (
              <Button
                size="sm"
                variant="destructive"
                onClick={() => start(goBack)}
                disabled={off || !accepted}
              >
                Go back to the old build
              </Button>
            )
            : null}
        </span>
        {error ? <Problem title="Not started">{error}</Problem> : null}
      </AlertDescription>
    </Alert>
  );
}

/** What a scale would do with every worker, and its button. */
export function ScaleReview({ model }: { model: ClusterModel }) {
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
      <div>
        <Button
          onClick={() =>
            ready(review) && start({
              workflow: WORKFLOWS.scale,
              inputs: { cluster: model.name, fingerprint: review.fingerprint },
            })}
          disabled={off || !ready(review)}
        >
          Scale
        </Button>
      </div>
    </>
  );
}

export function Scale({ model }: { model: ClusterModel }) {
  const { plan, busy, failed, off } = useReview();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Workers</CardTitle>
        <CardDescription>
          Scale to the desired revision. To change it, give the cluster a{" "}
          <Link to={newPath(model.name)}>new desired spec</Link>.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div>
          <Button
            variant="outline"
            disabled={off}
            onClick={() =>
              plan({
                workflow: WORKFLOWS.scalePlan,
                inputs: { cluster: model.name },
              })}
          >
            {busy ? "Planning" : "Plan scale"}
          </Button>
        </div>
        <Reviewed
          review={reviewOf(model, "scale")}
          failed={failed}
          nothing="Every worker is as desired."
        >
          <ScaleReview model={model} />
        </Reviewed>
      </CardContent>
    </Card>
  );
}

export function Upgrade({ model }: { model: ClusterModel }) {
  const { plan, busy, failed, off } = useReview();
  const { start, off: starting, error } = useStart();
  const [build, setBuild] = useState("");
  const review = reviewOf(model, "upgrade");
  const to = upgradeView(review?.plan ?? {});
  return (
    <Card>
      <CardHeader>
        <CardTitle>Swamp build</CardTitle>
        <CardDescription>
          Runs{" "}
          <span className="font-mono text-xs">
            {buildOf(model) ?? "an unknown build"}
          </span>
          , as its newest run recorded.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex min-w-64 flex-1 flex-col gap-1">
            <Label htmlFor="build">Upgrade to</Label>
            <Input
              id="build"
              value={build}
              placeholder="the cluster template's build"
              autoComplete="off"
              onChange={(e) => setBuild(e.target.value)}
            />
          </div>
          <Button
            variant="outline"
            disabled={off}
            onClick={() =>
              plan({
                workflow: WORKFLOWS.upgradePlan,
                inputs: { cluster: model.name, build: build.trim() },
              })}
          >
            {busy ? "Planning" : "Plan upgrade"}
          </Button>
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
          <div>
            <Button
              disabled={starting || !ready(review)}
              onClick={() =>
                ready(review) && start({
                  workflow: WORKFLOWS.upgrade,
                  inputs: {
                    cluster: model.name,
                    fingerprint: review.fingerprint,
                  },
                })}
            >
              Upgrade
            </Button>
          </div>
        </Reviewed>
      </CardContent>
    </Card>
  );
}

export function Drift({ model }: { model: ClusterModel }) {
  const { start, off, error } = useStart();
  const drift = driftOf(model);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-3">
          Drift
          {drift ? <Status status={drift.status} /> : null}
        </CardTitle>
        <CardDescription>
          {drift
            ? `The report of the refresh of ${when(drift.at)}.`
            : "No report yet: refresh the cluster."}
        </CardDescription>
      </CardHeader>
      {drift
        ? (
          <CardContent className="flex flex-col gap-3">
            {drift.status === "refused"
              ? <p className="text-sm">No report: {drift.reason}</p>
              : null}
            {drift.status === "clean"
              ? <p className="text-sm">Nothing differs from the plan.</p>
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
            {drift.status === "drift" && repairable(drift)
              ? (
                <div>
                  <Button
                    disabled={off}
                    onClick={() =>
                      start({
                        workflow: WORKFLOWS.repair,
                        inputs: {
                          cluster: model.name,
                          fingerprint: drift.fingerprint!,
                        },
                      })}
                  >
                    Repair what a repair can
                  </Button>
                </div>
              )
              : null}
          </CardContent>
        )
        : null}
    </Card>
  );
}

export function Backups({ model }: { model: ClusterModel }) {
  const { start, off, error } = useStart();
  const [chosen, setChosen] = useState<string | null>(null);
  const [newMachine, setNewMachine] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const list = backupsOf(model);
  const backup = list?.backups.find((b) => b.id === chosen);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Backups</CardTitle>
        <CardDescription>
          {list
            ? `On the Hub's disk at the refresh of ${when(list.at)}.`
            : "Not read yet: refresh the cluster."}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="outline"
            disabled={off}
            onClick={() =>
              start({
                workflow: WORKFLOWS.backup,
                inputs: { cluster: model.name },
              })}
          >
            Back up now
          </Button>
          <span className="text-sm text-muted-foreground">
            The member's serve is down while its state is copied.
          </span>
        </div>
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
        {list && list.backups.length === 0
          ? <p className="text-sm">There is none.</p>
          : null}
        {list && list.backups.length > 0
          ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Taken</TableHead>
                  <TableHead>Build</TableHead>
                  <TableHead>Size</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.backups.map((b) => (
                  <TableRow key={b.id}>
                    <TableCell title={b.id}>{when(b.createdAt)}</TableCell>
                    <TableCell className="font-mono text-xs">
                      {b.version ?? "–"}
                    </TableCell>
                    <TableCell className="tabular-nums">
                      {formatBytes(b.size)}
                    </TableCell>
                    <TableCell>
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label={`Review a restore of ${b.id}`}
                        onClick={() => {
                          setChosen(b.id);
                          setAccepted(false);
                          setNewMachine(false);
                        }}
                      >
                        Restore
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )
          : null}
        {backup
          ? (
            <div className="flex flex-col gap-3 rounded-md border p-3">
              <p className="text-sm font-medium">
                Restore the backup of {when(backup.createdAt)}
              </p>
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                <dt className="text-muted-foreground">Backup</dt>
                <dd className="font-mono text-xs">{backup.id}</dd>
                <dt className="text-muted-foreground">Build then</dt>
                <dd className="font-mono text-xs">{backup.version ?? "–"}</dd>
                <dt className="text-muted-foreground">Workers then</dt>
                <dd>{backup.workers.join(", ") || "none"}</dd>
              </dl>
              <Accept
                id="new-machine"
                checked={newMachine}
                onChange={setNewMachine}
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
              <div className="flex gap-2">
                <Button
                  variant="destructive"
                  disabled={off || !accepted}
                  onClick={() =>
                    start({
                      workflow: WORKFLOWS.restore,
                      inputs: {
                        cluster: model.name,
                        backup: backup.id,
                        newMachine,
                      },
                    })}
                >
                  Restore this backup
                </Button>
                <Button variant="outline" onClick={() => setChosen(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          )
          : null}
        {error ? <Problem title="Not started">{error}</Problem> : null}
      </CardContent>
    </Card>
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
  const seconds = (n: number | null, each = true) =>
    n === null ? "" : `, about ${n} s${each ? " each" : ""}`;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Credentials</CardTitle>
        <CardDescription>
          {drift
            ? `When they end, at the refresh of ${when(drift.at)}.`
            : "When they end is not read yet: refresh the cluster."}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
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
                      {when(c.expiresAt)}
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
        <div>
          <Button
            variant="outline"
            // none chosen would mean all of them
            disabled={off || kinds.length === 0}
            onClick={() =>
              plan({
                workflow: WORKFLOWS.rotatePlan,
                inputs: { cluster: model.name, kinds },
              })}
          >
            {busy ? "Planning" : "Plan rotation"}
          </Button>
        </div>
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
                  The certificate ends {when(view.certificateEnd.now)}{" "}
                  now, the new one {when(view.certificateEnd.next)}.
                </li>
              )
              : null}
            {view.notes.map((n) => <li key={n}>{n}</li>)}
          </ul>
          {error ? <Problem title="Not started">{error}</Problem> : null}
          <div>
            <Button
              disabled={starting || !ready(review)}
              onClick={() =>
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
            </Button>
          </div>
        </Reviewed>
      </CardContent>
    </Card>
  );
}
