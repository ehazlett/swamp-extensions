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
  destroyInputs,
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
  const preview = destroyPreviewOf(model);

  const plan = async () => {
    setBusy("plan");
    setError(null);
    setTyped("");
    const { error } = await runWorkflow(client, WORKFLOWS.destroyPlan, {
      cluster: model.name,
    });
    setError(error);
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
          its worker tokens. Persistent data is kept; shared infrastructure and
          this Hub are never touched.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div>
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
        {preview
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
              {preview.member
                ? <p className="text-sm">Federation member: {preview.member}</p>
                : null}
              {preview.kept.length > 0
                ? (
                  <p className="text-muted-foreground text-sm">
                    Kept: {preview.kept.join(", ")}
                  </p>
                )
                : null}
              {preview.status === "planned"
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
