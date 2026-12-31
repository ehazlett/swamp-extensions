import { expect, test } from "bun:test";
import {
  clusterPath,
  destroyPath,
  environmentPath,
  environmentRunPath,
  ENVIRONMENTS_PATH,
  newPath,
  parseRoute,
  REMOVED_PATH,
  runPath,
  TABLE_PATH,
} from "./routes.ts";

test("paths round-trip to views", () => {
  expect(parseRoute("/")).toEqual({ view: "topology" });
  expect(parseRoute("")).toEqual({ view: "topology" });
  expect(parseRoute(TABLE_PATH)).toEqual({ view: "list", removed: false });
  expect(parseRoute(REMOVED_PATH)).toEqual({ view: "list", removed: true });
  expect(parseRoute("/table/other")).toEqual({ view: "topology" });
  expect(parseRoute("/operations")).toEqual({ view: "operations" });
  expect(parseRoute("/providers")).toEqual({ view: "providers" });
  expect(parseRoute("/providers/x")).toEqual({ view: "topology" });
  expect(parseRoute(clusterPath("ci"))).toEqual({
    view: "cluster",
    name: "ci",
  });
  expect(parseRoute(runPath("4d3c-1"))).toEqual({
    view: "run",
    runId: "4d3c-1",
  });
  expect(parseRoute("/runs/4d3c-1/")).toEqual({ view: "run", runId: "4d3c-1" });
});

test("destroying a cluster has a path of its own", () => {
  expect(parseRoute(destroyPath("ci"))).toEqual({
    view: "destroy",
    name: "ci",
  });
  expect(parseRoute("/clusters/ci/destroy/x")).toEqual({ view: "topology" });
});

test("anything else is the map", () => {
  expect(parseRoute("/clusters")).toEqual({ view: "topology" });
  expect(parseRoute("/clusters/a/b")).toEqual({ view: "topology" });
  expect(parseRoute("/runs/%E0%A4%A")).toEqual({ view: "topology" });
  expect(parseRoute("/runs/a%2Fb")).toEqual({ view: "topology" });
  expect(parseRoute("/nope/x")).toEqual({ view: "topology" });
});

test("environments: the list, one, and one of its runs", () => {
  expect(parseRoute(ENVIRONMENTS_PATH)).toEqual({ view: "environments" });
  expect(parseRoute(environmentPath("demo"))).toEqual({
    view: "environment",
    name: "demo",
  });
  expect(parseRoute(environmentRunPath("demo", "4d3c-1"))).toEqual({
    view: "environmentRun",
    name: "demo",
    runId: "4d3c-1",
  });
  for (
    const path of [
      "/environments/demo/runs",
      "/environments/demo/plans/4d3c-1",
      "/environments/demo/runs/4d3c-1/x",
      "/clusters/demo/runs/4d3c-1",
    ]
  ) expect(parseRoute(path)).toEqual({ view: "topology" });
});

test("the wizard: a new cluster, or a new spec for one", () => {
  expect(parseRoute(newPath())).toEqual({ view: "new", cluster: null });
  expect(parseRoute(newPath("ci"))).toEqual({ view: "new", cluster: "ci" });
  expect(parseRoute("/new/a/b")).toEqual({ view: "topology" });
});
