/**
 * `@ehazlett/aster/setup-report`: after `report` on an
 * `@ehazlett/aster/setup` behavior, what is still missing and the manual
 * steps, as markdown and JSON. Other methods get a one-line note.
 */
import {
  type MissingRecord,
  missingRecord,
} from "../../models/aster/settings.ts";

interface ReportContext {
  modelType: { normalized?: string } | string;
  modelId: string;
  methodName: string;
  executionStatus: "succeeded" | "failed";
  dataHandles: { name: string; specName: string; version: number }[];
  dataRepository: {
    getContent(
      type: unknown,
      modelId: string,
      name: string,
      version?: number,
    ): Promise<Uint8Array | null>;
  };
}

/** The markdown of a missing record. Pure, for tests. */
export function render(value: MissingRecord) {
  const out = ["# Aster setup", ""];
  if (value.complete) {
    out.push("Nothing is missing. This swamp is an Aster cluster manager.");
  } else {
    out.push("## Still missing", "", "| What | How |", "| --- | --- |");
    for (const item of value.items) {
      const cell = (s: string) => s.replaceAll("|", "\\|");
      out.push("| " + cell(item.what) + " | " + cell(item.how) + " |");
    }
  }
  if (value.manualSteps.length > 0) {
    out.push(
      "",
      "## Manual steps (aster-setup does not take them)",
      "",
      ...value.manualSteps.map((s, i) => i + 1 + ". " + s),
    );
    if (value.manualSteps.some((s) => s.includes("federation.role"))) {
      out.push(
        "",
        "```yaml",
        "# .swamp/serve.yaml",
        "version: 2",
        "federation:",
        "  role: hub",
        "```",
      );
    }
  }
  out.push("", "Then: `swamp app approve @ehazlett/aster`.");
  return out.join("\n") + "\n";
}

export const report = {
  name: "@ehazlett/aster/setup-report",
  description: "What aster-setup still finds missing, and its manual steps",
  scope: "method" as const,
  labels: ["aster", "setup"],
  async execute(context: ReportContext) {
    const handle = context.dataHandles.find((h) => h.specName === "missing");
    if (context.methodName !== "report" || !handle) {
      return {
        markdown: "aster-setup " + context.methodName + ": " +
          context.executionStatus + ".\n",
        json: { method: context.methodName, status: context.executionStatus },
      };
    }
    const raw = await context.dataRepository.getContent(
      context.modelType,
      context.modelId,
      handle.name,
      handle.version,
    );
    const parsed = missingRecord.safeParse(
      raw ? JSON.parse(new TextDecoder().decode(raw)) : null,
    );
    if (!parsed.success) {
      return {
        markdown: "aster-setup report: the missing record could not be read.\n",
        json: { method: "report", readable: false },
      };
    }
    return { markdown: render(parsed.data), json: { ...parsed.data } };
  },
};
