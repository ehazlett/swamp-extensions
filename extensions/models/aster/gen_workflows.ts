// Write the Aster workflows that wrap one of the cluster package's: a nested
// workflow has a run ID of its own, so each is a copy of the cluster's steps,
// between Aster's own first steps and its record. Run after a change of either:
//
//     deno run --allow-read --allow-write gen_workflows.ts
//
// workflows_test.ts holds the files to `generated()`.
import type { begun } from "./lifecycle.ts";

const out = new URL("../../workflows/aster/", import.meta.url);
const theirs = new URL("../swamp/cluster/workflows/", import.meta.url);

interface Wrapped {
  id: string;
  /** The cluster's workflow, `cluster-<name>`, and ours: `aster-cluster-<name>`. */
  name: "scale" | "destroy" | typeof begun[number];
  description: string;
  /** What a verdict's reader does next. */
  message: string;
}

const wrapped: Wrapped[] = [
  {
    id: "f2ee91b0-19c5-4b6a-8f0d-5b7b6d4d8c01",
    name: "scale",
    description:
      `Change a cluster's workers to its authoritative revision, from the scale
plan a person reviewed (aster-cluster-scale-plan gives the fingerprint):
hand the revision to the cluster (its revise method), run the steps of
@ehazlett/swamp/cluster-scale as they are, and record the run and its
outcome in aster-revisions. A stale plan is refused before anything. A run
that stopped goes on with the same command.`,
    message:
      "Scale incomplete. Read its run record in aster-revisions, and run it again.",
  },
  {
    id: "0a4f5c1e-7f0e-4a51-9c39-c8a2f1f6d202",
    name: "repair",
    description: `Repair a cluster from the drift report a person reviewed
(aster-cluster-refresh records it, with the fingerprint): the steps of
@ehazlett/swamp/cluster-repair as they are, and the run and its outcome
recorded in aster-revisions. Nothing schedules it. A run that stopped goes on
with the same command.`,
    message:
      "Repair incomplete. Read its run record in aster-revisions, and refresh the cluster.",
  },
  {
    id: "3d1c0b8a-52b7-4f3e-a7cb-1e9f4b7a6303",
    name: "backup",
    description:
      `Back up a cluster's member serve to the Hub's disk: the step of
@ehazlett/swamp/cluster-backup as it is, and the run and its outcome recorded
in aster-revisions. The serve stops for the copy. The newest three backups are
kept, so an older one goes.`,
    message:
      "No backup, or the serve is down. Read its run record in aster-revisions.",
  },
  {
    id: "7be2d6f4-0c83-47a9-b5e1-6a0d9c3e8404",
    name: "restore",
    description: `Restore a cluster's member serve from one of its backups
(aster-cluster-refresh records which there are): the steps of
@ehazlett/swamp/cluster-restore as they are, and the run and its outcome
recorded in aster-revisions. What the member did since the backup is lost. A
restore that does not pass is put back; one left open goes on with the same
command.`,
    message:
      "The cluster was not restored. Read its run record in aster-revisions.",
  },
  {
    id: "91f7a3c5-e64d-4d1b-8a72-4c5b0e2f9505",
    name: "upgrade",
    description:
      `Move a cluster to the swamp build of the upgrade plan a person reviewed
(aster-cluster-upgrade-plan gives the fingerprint): the steps of
@ehazlett/swamp/cluster-upgrade as they are, and the run and its outcome
recorded in aster-revisions. A serve that does not pass goes back to its old
build. An upgrade that stopped stays open: the same command goes on with it,
and with back it goes back, which loses what ran on the new build.`,
    message:
      "The cluster was not upgraded. Read its run record in aster-revisions.",
  },
  {
    id: "c5a80e97-2b16-4e6f-93d4-7f1a6b9d0606",
    name: "rotate",
    description:
      `Replace a cluster's credentials as the rotation plan a person reviewed says
(aster-cluster-rotate-plan gives the fingerprint; give the same kinds): the
steps of @ehazlett/swamp/cluster-rotate as they are, and the run and its
outcome recorded in aster-revisions. Nothing schedules it. A rotation that
stopped stays open: the same command goes on with it.`,
    message:
      "Not every credential was rotated. Read its run record in aster-revisions.",
  },
  {
    id: "29739213-fb64-4cb7-bd42-ee2e14c7847c",
    name: "public",
    description:
      `Give an applied cluster an address on the internet, or change who gets in
there: the steps of @ehazlett/swamp/cluster-public as they are, and the run and
its outcome recorded in aster-revisions. People sign in with Swamp Club. The
Hub's shared Swamp Club key needs the scopes serve:* and oauth:manage for it:
Aster's club-key.sh makes one. When it does not work out, the cluster gets back what it had.
aster-cluster-apply runs it too, when it is given admins.`,
    message:
      "The address is not open as asked. Read its run record in aster-revisions.",
  },
  {
    id: "14322a1b-b9e4-4f5d-b0dd-67ddbcea6843",
    name: "private",
    description: `Take a cluster off the internet: the step of
@ehazlett/swamp/cluster-private as it is, and the run and its outcome recorded
in aster-revisions. The cluster itself stays as it is.`,
    message:
      "The address may still be there. Read its run record in aster-revisions.",
  },
  {
    id: "bd97bf94-3a96-4140-9045-527c7d24cc06",
    name: "destroy",
    description: `Destroy a cluster from its reviewed destroy plan
(aster-cluster-destroy-plan gives the fingerprint, which also says what the
person chose to keep): retire records desired state absent in aster-revisions
and the run, then the steps of @ehazlett/swamp/cluster-destroy as they are
(the final backup when the plan has one, each worker's tokens revoked and
machine deleted, the member's join token revoked, the member removed, the
serve's machine deleted; only machines the cluster owns), then the outcome is
recorded. Once all of it is gone, what is left of the cluster is deleted as
aster-cluster-purge does, and it is listed no more; one whose plan keeps a
backup stays listed, with its records and keys. A fingerprint that is not
the newest plan's, a plan that says it would be refused, or one gone stale
stops it before anything is removed. A deletion still running at the provider
ends it as pending: plan and run it again. A cluster that was never made has
only its desired state to remove.`,
    message:
      "The destroy did not finish. Read its run record in aster-revisions and the cluster's destroy record.",
  },
];

const own = (step: string, method: string, inputs: string[], rest = "") =>
  `      - name: ${step}
${rest}        task:
          type: behavior
          behaviorType: "@ehazlett/aster/revisions"
          behaviorName: aster-revisions
          methodName: ${method}
          inputs:
            cluster: \${{ inputs.cluster }}
${inputs.map((i) => "            " + i + "\n").join("")}`;
const ran = (step: string) =>
  `has(steps.${step}) && has(steps.${step}.outputs)`;
const after = (step: string, type: string) =>
  `        dependsOn:
          - step: ${step}
            condition: { type: ${type} }
`;
const guard = (expr: string) => `        guard: \${{ !(${expr}) }}\n`;
const RUN = "run: ${{ run.id }}";
const FINGERPRINT = "fingerprint: ${{ inputs.fingerprint }}";

/** Aster's steps before the cluster's, and what the cluster's first waits for. */
function lead(w: Wrapped, inputs: string[]) {
  switch (w.name) {
    case "destroy":
      return {
        first: "retire",
        steps: own("retire", "retire", [FINGERPRINT, RUN]),
        // A cluster that was never made has no behavior to ask.
        wait: after("retire", "succeeded") +
          guard(ran("retire") + ' && steps.retire.outputs.status == "running"'),
      };
    case "scale":
      return {
        first: "stage",
        steps: own("stage", "stage", [
          "revision: 0",
          RUN,
          "kind: scale",
          FINGERPRINT,
        ]) +
          `      - name: revise
${after("stage", "succeeded")}        task:
          type: behavior
          behavior: \${{ inputs.cluster }}
          methodName: revise
          inputs:
            desired: \${{ steps.stage.outputs.desired }}
`,
        wait: after("revise", "always") +
          guard(ran("revise") + ' && steps.revise.outputs.status == "staged"'),
      };
    default:
      return {
        first: "begin",
        steps: own("begin", "begin", [
          RUN,
          "kind: " + w.name,
          ...inputs.map((i) => `${i}: \${{ inputs.${i} }}`),
        ]),
        wait: after("begin", "succeeded"),
      };
  }
}

/** After a destroy that removed everything: what aster-cluster-purge does. */
const PURGE = `      - name: clear
${
  after("verdict", "succeeded")
}        guard: \${{ !(has(steps.record) && has(steps.record.outputs) && steps.record.outputs.status == "verified" && has(steps.record.outputs.tidy)) }}
        task:
          type: behavior
          behavior: aster-cluster-template
          methodName: purge
          inputs:
            clusters: ["\${{ inputs.cluster }}"]
            leaveBackups: true
      # Last, as these records are what lists a cluster.
      - name: forget
${
  after("clear", "succeeded")
}        guard: \${{ !(has(steps.clear) && has(steps.clear.outputs)) || size(steps.clear.outputs.left) > 0 }}
        task:
          type: behavior
          behaviorType: "@ehazlett/aster/revisions"
          behaviorName: aster-revisions
          methodName: purge
          inputs:
            clusters: \${{ steps.clear.outputs.cleared }}
            refused: \${{ steps.clear.outputs.refused }}
`;

/** Folded text at the description's indent, 78 columns wide. */
function fold(text: string) {
  const lines = [""];
  for (const word of text.split(/\s+/)) {
    const line = lines.at(-1)!;
    if (line && line.length + word.length + 3 > 78) lines.push(word);
    else lines[lines.length - 1] = line ? line + " " + word : word;
  }
  return lines.map((l) => "  " + l + "\n").join("");
}

export async function generated(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const w of wrapped) {
    const source = await Deno.readTextFile(
      new URL(`cluster-${w.name}.yaml`, theirs),
    );
    const part = (from: string, to: string) => {
      const a = source.indexOf(from);
      const b = source.indexOf(to, a);
      if (a < 0 || b < 0) throw new Error(`cluster-${w.name}: no ${from}`);
      return source.slice(a, b);
    };
    const inputs = part("inputs:\n", "jobs:\n").replace(
      /(\n {4}cluster:\n {6}type: string\n {6}description: ).*\n/,
      "$1The @ehazlett/swamp/cluster behavior.\n",
    );
    const names = [...inputs.matchAll(/^ {4}(\w+):$/gm)].map((m) => m[1])
      .filter((n) => n !== "cluster");
    const { first, steps, wait } = lead(w, names);
    const theirSteps = part("      - name: ", "      - name: verdict\n");
    // The cluster's first step waits for Aster's.
    const [head] = theirSteps.split("\n", 1);
    const copied = head + "\n" + wait + theirSteps.slice(head.length + 1);
    const last = [...theirSteps.matchAll(/^ {6}- name: (.*)$/gm)].at(-1)![1];
    const revised = w.name !== "scale"
      ? []
      : ["status", "reason"].map((f) =>
        `revise${f[0].toUpperCase()}${f.slice(1)}: '\${{ ${
          ran("revise")
        } ? steps.revise.outputs.${f} : "" }}'`
      );
    files.set(
      `aster-cluster-${w.name}.yaml`,
      `# Generated by extensions/models/aster/gen_workflows.ts from
# @ehazlett/swamp/cluster-${w.name}. Do not edit: run it again.
id: ${w.id}
name: "@ehazlett/aster/aster-cluster-${w.name}"
description: >-
${
        fold(
          w.description + " Every step runs on the orchestrator: none takes " +
            "a placement.",
        )
      }${inputs}jobs:
  - name: main
    steps:
${steps}${copied}${
        own(
          "record",
          w.name === "destroy" ? "recordDestroy" : "recordRun",
          w.name === "destroy" ? [RUN] : [RUN, "kind: " + w.name, ...revised],
          after(last, "always") + guard(ran(first)),
        )
      }      - name: verdict
${after("record", "succeeded")}        task:
          type: assert
          expr: 'steps.record.outputs.status ${
        w.name === "destroy" ? 'in ["verified", "pending"]' : '== "verified"'
      }'
          message: ${w.message}
          severity: high
${w.name === "destroy" ? PURGE : ""}version: 1
`,
    );
  }
  return files;
}

if (import.meta.main) {
  for (const [file, text] of await generated()) {
    await Deno.writeTextFile(new URL(file, out), text);
  }
}
