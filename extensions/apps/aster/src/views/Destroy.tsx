import { useState } from "react";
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
  NativeSelect,
  NativeSelectOption,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@swamp-club/ui";
import type { ClusterModel } from "../clusters/clusters.ts";
import { runPath } from "../routes.ts";
import { when } from "../ui.tsx";
import {
  confirmed,
  type DestroyChoices,
  destroyInputs,
  destroyPlanInputs,
  destroyPreviewOf,
  runWorkflow,
  startRun,
  WORKFLOWS,
} from "../wizard/wizard.ts";

/**
 * The narrow destroy: plan it (aster-cluster-destroy-plan), read what it
 * would remove and keep, type the cluster's name, destroy that plan
 * (aster-cluster-destroy). The destroy refuses a plan that is not the
 * newest or no longer matches the cluster.
 */
export function Destroy({ model }: { model: ClusterModel }) {
  const { client, app, navigate } = useSwamp();
  const [busy, setBusy] = useState<"plan" | "destroy" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [choices, setChoices] = useState<DestroyChoices>({
    finalBackup: null,
    backups: "keep",
  });
  // A plan is of the choices it was made with: other ones need another plan.
  const [planned, setPlanned] = useState(true);
  const choose = (over: Partial<DestroyChoices>) => {
    setChoices((c) => ({ ...c, ...over }));
    setPlanned(false);
    setTyped("");
  };
  const preview = destroyPreviewOf(model);

  const plan = async () => {
    setBusy("plan");
    setError(null);
    setTyped("");
    const { error } = await runWorkflow(
      client,
      WORKFLOWS.destroyPlan,
      destroyPlanInputs(model.name, choices),
    );
    setError(error);
    if (!error) setPlanned(true);
    setBusy(null);
  };

  const destroy = async () => {
    if (!preview || !confirmed(preview, typed)) return;
    setBusy("destroy");
    setError(null);
    const started = await startRun(
      client,
      WORKFLOWS.destroy,
      destroyInputs(preview),
    );
    if ("runId" in started) navigate(runPath(started.runId));
    else {
      setError(started.error);
      setBusy(null);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Destroy</CardTitle>
        <CardDescription>
          Removes only the machines this cluster owns, its federation member and
          its worker tokens. Backups are kept unless you choose otherwise;
          shared infrastructure and this Hub are never touched.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <Label htmlFor="final-backup">Final backup</Label>
            <NativeSelect
              id="final-backup"
              value={choices.finalBackup === null
                ? "default"
                : choices.finalBackup
                ? "yes"
                : "no"}
              onChange={(e) =>
                choose({
                  finalBackup: e.target.value === "default"
                    ? null
                    : e.target.value === "yes",
                })}
            >
              <NativeSelectOption value="default">
                if the cluster can make one
              </NativeSelectOption>
              <NativeSelectOption value="yes">
                yes, or stop
              </NativeSelectOption>
              <NativeSelectOption value="no">no</NativeSelectOption>
            </NativeSelect>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="old-backups">Earlier backups</Label>
            <NativeSelect
              id="old-backups"
              value={choices.backups}
              onChange={(e) =>
                choose({ backups: e.target.value as "keep" | "delete" })}
            >
              <NativeSelectOption value="keep">keep</NativeSelectOption>
              <NativeSelectOption value="delete">delete</NativeSelectOption>
            </NativeSelect>
          </div>
          <Button
            variant="outline"
            onClick={plan}
            disabled={busy !== null || app.local}
          >
            {preview ? "Plan the destroy again" : "Plan destroy"}
          </Button>
        </div>
        {error
          ? (
            <Alert variant="destructive" role="alert">
              <AlertTitle>Refused</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )
          : null}
        {preview && !planned
          ? (
            <p className="text-sm text-muted-foreground">
              The plan is of other choices: plan again.
            </p>
          )
          : null}
        {preview && planned
          ? (
            <div className="flex flex-col gap-3">
              <p className="text-sm">
                Destroy plan of {when(preview.plannedAt)}
                {preview.status === "nothing"
                  ? ": nothing left to remove."
                  : ":"}
              </p>
              {preview.machines.length > 0
                ? (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Machine</TableHead>
                        <TableHead>Role</TableHead>
                        <TableHead>Action</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {preview.machines.map((m) => (
                        <TableRow key={m.name}>
                          <TableCell>{m.name}</TableCell>
                          <TableCell>{m.role}</TableCell>
                          <TableCell>
                            <Badge
                              variant="outline"
                              style={m.action === "delete"
                                ? {
                                  color: "var(--swamp-danger)",
                                  borderColor: "var(--swamp-danger)",
                                }
                                : undefined}
                            >
                              {m.action}
                            </Badge>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )
                : null}
              {preview.refusals.length > 0
                ? (
                  <Alert variant="destructive" role="alert">
                    <AlertTitle>The cluster refuses this destroy</AlertTitle>
                    <AlertDescription>
                      {preview.refusals.map((r) => <span key={r}>{r}</span>)}
                    </AlertDescription>
                  </Alert>
                )
                : null}
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                <dt className="text-muted-foreground">Federation member</dt>
                <dd>
                  {preview.member ?? "none"}
                  {preview.joinReservations > 0
                    ? `, ${preview.joinReservations} unused join token(s) revoked`
                    : ""}
                </dd>
                {preview.finalBackup
                  ? (
                    <>
                      <dt className="text-muted-foreground">Final backup</dt>
                      <dd>
                        {preview.finalBackup.action}
                        {preview.finalBackup.reason
                          ? ` (${preview.finalBackup.reason})`
                          : ""}
                      </dd>
                    </>
                  )
                  : null}
                {preview.backups.length > 0
                  ? (
                    <>
                      <dt className="text-muted-foreground">Backups</dt>
                      <dd>
                        {preview.backups.map((b) => (
                          <div
                            key={b.id}
                            style={b.action === "delete"
                              ? { color: "var(--swamp-danger)" }
                              : undefined}
                          >
                            {b.action} {b.createdAt ? when(b.createdAt) : b.id}
                          </div>
                        ))}
                      </dd>
                    </>
                  )
                  : null}
                {preview.publicAddress !== null
                  ? (
                    <>
                      <dt className="text-muted-foreground">
                        Public address removed
                      </dt>
                      <dd className="break-all">
                        {preview.publicAddress || "the one being made"}
                      </dd>
                    </>
                  )
                  : null}
                {preview.networkPaths.length > 0
                  ? (
                    <>
                      <dt className="text-muted-foreground">
                        Network paths removed
                      </dt>
                      <dd>{preview.networkPaths.join(", ")}</dd>
                    </>
                  )
                  : null}
                {preview.notRevoked.length > 0
                  ? (
                    <>
                      <dt className="text-muted-foreground">Stays valid</dt>
                      <dd>{preview.notRevoked.join(", ")}</dd>
                    </>
                  )
                  : null}
                {preview.waiting.length > 0
                  ? (
                    <>
                      <dt className="text-muted-foreground">
                        Left for another destroy
                      </dt>
                      <dd>{preview.waiting.join(", ")}</dd>
                    </>
                  )
                  : null}
              </dl>
              {preview.kept.length > 0
                ? (
                  <p className="text-muted-foreground text-sm">
                    Kept: {preview.kept.join(", ")}
                  </p>
                )
                : null}
              {preview.status === "planned" && preview.refusals.length === 0
                ? (
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="confirm-destroy">
                        Type {preview.cluster} to destroy it
                      </Label>
                      <Input
                        id="confirm-destroy"
                        value={typed}
                        autoComplete="off"
                        onChange={(e) => setTyped(e.target.value)}
                      />
                    </div>
                    <Button
                      variant="destructive"
                      onClick={destroy}
                      disabled={busy !== null || app.local ||
                        !confirmed(preview, typed)}
                    >
                      Destroy
                    </Button>
                  </div>
                )
                : null}
            </div>
          )
          : null}
      </CardContent>
    </Card>
  );
}
