/** The app's views, by the path after `/apps/@ehazlett/aster`. */
export type Route =
  | { view: "list" }
  | { view: "cluster"; name: string }
  | { view: "operations" }
  | { view: "run"; runId: string }
  /** The creation wizard; with a cluster, a new desired spec for it. */
  | { view: "new"; cluster: string | null };

const decode = (s: string): string | null => {
  try {
    const d = decodeURIComponent(s);
    return d.length > 0 && !d.includes("/") ? d : null;
  } catch {
    return null;
  }
};

export function parseRoute(path: string): Route {
  const [first, second, ...rest] = path.replace(/^\/+|\/+$/g, "").split("/");
  if (first === "operations" && second === undefined) {
    return { view: "operations" };
  }
  if (first === "new" && second === undefined) {
    return { view: "new", cluster: null };
  }
  if (second !== undefined && rest.length === 0) {
    const value = decode(second);
    if (value && first === "clusters") return { view: "cluster", name: value };
    if (value && first === "runs") return { view: "run", runId: value };
    if (value && first === "new") return { view: "new", cluster: value };
  }
  return { view: "list" };
}

export const clusterPath = (name: string) =>
  `/clusters/${encodeURIComponent(name)}`;
export const runPath = (runId: string) => `/runs/${encodeURIComponent(runId)}`;
export const OPERATIONS_PATH = "/operations";
export const newPath = (cluster?: string) =>
  cluster ? `/new/${encodeURIComponent(cluster)}` : "/new";
