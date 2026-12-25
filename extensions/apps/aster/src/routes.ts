/** The app's views, by the path after `/apps/@ehazlett/aster`. */
export type Route =
  /** The first screen: the map. */
  | { view: "topology" }
  /** Every cluster in a table, removed ones too. */
  | { view: "list" }
  | { view: "cluster"; name: string }
  /** Destroying one, in steps. */
  | { view: "destroy"; name: string }
  | { view: "operations" }
  | { view: "run"; runId: string }
  /** The creation wizard; with a cluster, a new desired spec for it. */
  | { view: "new"; cluster: string | null }
  | { view: "environments" }
  | { view: "environment"; name: string }
  | { view: "environmentRun"; name: string; runId: string };

const decode = (s: string): string | null => {
  try {
    const d = decodeURIComponent(s);
    return d.length > 0 && !d.includes("/") ? d : null;
  } catch {
    return null;
  }
};

export function parseRoute(path: string): Route {
  const [first, second, third, fourth, ...more] = path.replace(/^\/+|\/+$/g, "")
    .split("/");
  if (first === "operations" && second === undefined) {
    return { view: "operations" };
  }
  if (first === "table" && second === undefined) return { view: "list" };
  if (first === "new" && second === undefined) {
    return { view: "new", cluster: null };
  }
  if (first === "environments" && second === undefined) {
    return { view: "environments" };
  }
  if (
    first === "environments" && third === "runs" && fourth !== undefined &&
    more.length === 0
  ) {
    const name = decode(second);
    const runId = decode(fourth);
    if (name && runId) return { view: "environmentRun", name, runId };
  }
  if (first === "clusters" && third === "destroy" && fourth === undefined) {
    const name = decode(second);
    if (name) return { view: "destroy", name };
  }
  if (second !== undefined && third === undefined) {
    const value = decode(second);
    if (value && first === "clusters") return { view: "cluster", name: value };
    if (value && first === "runs") return { view: "run", runId: value };
    if (value && first === "new") return { view: "new", cluster: value };
    if (value && first === "environments") {
      return { view: "environment", name: value };
    }
  }
  return { view: "topology" };
}

export const TABLE_PATH = "/table";
export const clusterPath = (name: string) =>
  `/clusters/${encodeURIComponent(name)}`;
export const destroyPath = (name: string) => `${clusterPath(name)}/destroy`;
export const runPath = (runId: string) => `/runs/${encodeURIComponent(runId)}`;
export const ENVIRONMENTS_PATH = "/environments";
export const environmentPath = (name: string) =>
  `${ENVIRONMENTS_PATH}/${encodeURIComponent(name)}`;
export const environmentRunPath = (name: string, runId: string) =>
  `${environmentPath(name)}/runs/${encodeURIComponent(runId)}`;
export const OPERATIONS_PATH = "/operations";
export const newPath = (cluster?: string) =>
  cluster ? `/new/${encodeURIComponent(cluster)}` : "/new";
