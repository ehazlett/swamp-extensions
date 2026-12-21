import { expect, test } from "bun:test";
import { clusterPath, newPath, parseRoute, runPath } from "./routes.ts";

test("paths round-trip to views", () => {
  expect(parseRoute("/")).toEqual({ view: "list" });
  expect(parseRoute("")).toEqual({ view: "list" });
  expect(parseRoute("/operations")).toEqual({ view: "operations" });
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

test("anything else is the list", () => {
  expect(parseRoute("/clusters")).toEqual({ view: "list" });
  expect(parseRoute("/clusters/a/b")).toEqual({ view: "list" });
  expect(parseRoute("/runs/%E0%A4%A")).toEqual({ view: "list" });
  expect(parseRoute("/runs/a%2Fb")).toEqual({ view: "list" });
  expect(parseRoute("/nope/x")).toEqual({ view: "list" });
});

test("the wizard: a new cluster, or a new spec for one", () => {
  expect(parseRoute(newPath())).toEqual({ view: "new", cluster: null });
  expect(parseRoute(newPath("ci"))).toEqual({ view: "new", cluster: "ci" });
  expect(parseRoute("/new/a/b")).toEqual({ view: "list" });
});
