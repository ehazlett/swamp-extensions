// Running one of the methods app.yaml lists, without React.
import type { SwampClient } from "@swamp-club/app-sdk";
import { type Fields, object } from "../clusters/records.ts";

/** Run one method, and return the record of that name it wrote. */
export async function runMethod(
  client: SwampClient,
  on: { behavior: string; type: string },
  method: string,
  inputs: Record<string, unknown>,
  record: string,
): Promise<{ record: Fields } | { error: string }> {
  try {
    for await (
      const event of client.modelMethodRunStream({
        modelIdOrName: on.behavior,
        methodName: method,
        inputs,
        // what is typed is data; never evaluated
        literalInputs: true,
        expectedType: on.type,
      })
    ) {
      if (event.kind === "error") return { error: event.error.message };
      if (event.kind === "cancelled") {
        return { error: event.reason ?? `${method} was cancelled` };
      }
      if (event.kind === "completed") {
        if (event.run.status !== "succeeded") {
          return { error: `${method} finished ${event.run.status}` };
        }
        const made = event.run.dataArtifacts.find((d) => d.name === record);
        return { record: object(made?.attributes) ?? {} };
      }
    }
    return { error: `${method} ended without a result` };
  } catch (reason) {
    return { error: reason instanceof Error ? reason.message : String(reason) };
  }
}
