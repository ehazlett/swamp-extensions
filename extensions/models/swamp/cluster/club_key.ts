/**
 * Whether the shared Swamp Club key will do for a public address. A serve
 * needs `serve:*` to run and `oauth:manage` to register its sign-in client.
 */
import { z } from "npm:zod@4";

const whoami = z.object({
  collectiveToken: z.boolean().optional(),
  scopes: z.array(z.string()).optional(),
});
export const MAKE_KEY = "make a new one with swamp auth token create";

/**
 * What the key may do: its scopes, null when Swamp Club refuses it, undefined
 * when it gives no answer to go by.
 */
export async function keyScopes(
  key: string,
): Promise<string[] | null | undefined> {
  try {
    const r = await fetch("https://swamp-club.com/api/whoami", {
      headers: { "x-api-key": key },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (r.status === 401) {
      await r.body?.cancel();
      return null;
    }
    const said = whoami.safeParse(await r.json());
    if (!r.ok || !said.success) return undefined;
    const { collectiveToken, scopes = [] } = said.data;
    // A person's own key runs a serve without that scope.
    return collectiveToken ? scopes : ["serve:*", ...scopes];
  } catch {
    return undefined;
  }
}

/** Why a key with these scopes will not do, or null. */
export function keyProblem(scopes: string[] | null): string | null {
  if (!scopes) return "Swamp Club refuses the shared key: " + MAKE_KEY;
  const lacks = ["serve:*", "oauth:manage"].filter((x) =>
    !scopes.includes(x) && !(x === "serve:*" && scopes.includes("*"))
  );
  return lacks.length
    ? "the shared Swamp Club key lacks " + lacks.join(" and ") + ": " + MAKE_KEY
    : null;
}
