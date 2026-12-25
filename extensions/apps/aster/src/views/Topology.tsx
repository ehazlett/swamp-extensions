import { type CSSProperties, useMemo, useState } from "react";
import {
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@swamp-club/ui";
import { type Address, ADDRESS_SAYS } from "../clusters/address.ts";
import type { ClusterModel, Tone } from "../clusters/clusters.ts";
import type { MemberRead } from "../clusters/members.ts";
import { clusterPath, newPath, runPath, TABLE_PATH } from "../routes.ts";
import {
  type Box,
  cellsOf,
  type ClusterNode,
  type Ends,
  firstOf,
  isThere,
  layoutOf,
  type Machine,
  type MachineState,
  machinesUp,
  shortName,
  shortSize,
  type TopologyModel,
  topologyOf,
} from "../topology/topology.ts";
import { Link, when } from "../ui.tsx";
import { ADDRESS_TONES, AddressLinks, Approval, Outside } from "./Address.tsx";
import { Refresh } from "./Refresh.tsx";

const TONES: Record<MachineState, Tone> = {
  up: "success",
  down: "danger",
  missing: "warning",
  waiting: "running",
  extra: "info",
  working: "running",
  planned: "info",
  over: "danger",
  checking: "running",
  checked: "success",
};
const SAYS: Record<MachineState, string> = {
  up: "Running",
  down: "Down",
  missing: "Missing",
  waiting: "Not there yet",
  extra: "Not wanted",
  working: "Being set up",
  planned: "To be made",
  over: "Over the provider's limit",
  checking: "Being checked",
  checked: "Checked, not made yet",
};

const token = (t: Tone) => `var(--swamp-${t})`;
const tint = (t: Tone, percent: number) =>
  `color-mix(in srgb, ${token(t)} ${percent}%, var(--swamp-surface))`;
const at = (b: Box): CSSProperties => ({
  position: "absolute",
  left: b.x,
  top: b.y,
  width: b.w,
  height: b.h,
});

export function Dot(
  { tone, hollow = false, pulse = false }: {
    tone: Tone;
    hollow?: boolean;
    pulse?: boolean;
  },
) {
  return (
    <span
      aria-hidden
      className={`size-2.5 shrink-0 rounded-full border-2 ${
        pulse ? "aster-pulse" : ""
      }`}
      style={{
        borderColor: token(tone),
        background: hollow ? "transparent" : token(tone),
      }}
    />
  );
}

function MachineCell({ machine, pool }: { machine: Machine; pool: string }) {
  const { state } = machine;
  const tone = TONES[state];
  const there = isThere(state);
  const filled = there || state === "checked" || state === "over";
  return (
    <li
      className="flex h-[30px] min-w-0 items-center gap-1.5 rounded-md border px-2 text-xs"
      style={{
        borderColor: `color-mix(in srgb, ${token(tone)} 55%, transparent)`,
        borderStyle: there ? "solid" : "dashed",
        background: filled ? tint(tone, 12) : "transparent",
      }}
      title={[
        machine.name,
        SAYS[state],
        shortSize(machine.size),
        machine.reason,
      ]
        .filter(Boolean).join(", ")}
    >
      <Dot
        tone={tone}
        hollow={!filled}
        pulse={state === "working" || state === "checking"}
      />
      <span aria-hidden className="truncate font-mono">
        {shortName(pool, machine.name)}
      </span>
      <span className="sr-only">{machine.name}, {SAYS[state]}</span>
    </li>
  );
}

function ClusterCard(
  { node, selected, onSelect, style }: {
    node: ClusterNode;
    selected: boolean;
    /** Left out, the card only shows. */
    onSelect?: () => void;
    style?: CSSProperties;
  },
) {
  const { up, wanted } = machinesUp(node);
  const Card = onSelect ? "button" : "div";
  return (
    <Card
      {...(onSelect
        ? {
          type: "button" as const,
          "aria-pressed": selected,
          onClick: onSelect,
        }
        : {})}
      title={node.name}
      className={`flex min-h-[68px] w-full items-center gap-3 rounded-lg border bg-card px-4 text-left ${
        onSelect
          ? "cursor-pointer outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
          : ""
      }`}
      style={{
        ...style,
        borderColor: selected ? token(node.health.tone) : undefined,
        boxShadow: selected
          ? `0 0 0 1px ${token(node.health.tone)}`
          : undefined,
      }}
    >
      <Dot tone={node.health.tone} />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-semibold">{node.name}</span>
        <span className="block truncate text-sm text-muted-foreground">
          {node.health.label}
        </span>
      </span>
      <span
        className="text-sm tabular-nums text-muted-foreground"
        title="machines running, of those wanted"
      >
        {up}/{wanted}
      </span>
    </Card>
  );
}

/** Where people come in: above the cluster, dashed until it is open. */
function AddressCell(
  { address, cluster, style }: {
    address: Address;
    cluster: string;
    style: CSSProperties;
  },
) {
  const { state, hostname } = address;
  const tone = ADDRESS_TONES[state];
  const open = state === "open" && hostname !== null;
  const label = open
    ? hostname
    : state === "planned"
    ? "Public address"
    : ADDRESS_SAYS[state];
  return (
    <div
      title={[hostname, ADDRESS_SAYS[state]].filter(Boolean).join(", ")}
      className="flex items-center gap-2 rounded-lg border px-3 text-sm"
      style={{
        ...style,
        borderStyle: open ? "solid" : "dashed",
        borderColor: `color-mix(in srgb, ${token(tone)} 55%, transparent)`,
        background: open || state === "waiting" ? tint(tone, 10) : undefined,
      }}
    >
      <Dot
        tone={tone}
        hollow={!open}
        pulse={state === "working" || state === "waiting"}
      />
      {open
        ? (
          <Outside
            href={`https://${hostname}`}
            className="min-w-0 truncate text-xs text-foreground no-underline hover:text-primary"
          >
            <span className="sr-only">{`Address of ${cluster}: `}</span>
            {label}
          </Outside>
        )
        : (
          <span className="min-w-0 truncate text-muted-foreground">
            {label}
          </span>
        )}
    </div>
  );
}

function hubLine(t: TopologyModel): string {
  if (!t.members) return "Members not read";
  if (t.members.total === 0) return "No members yet";
  return `${t.members.online} of ${t.members.total} online`;
}

export function TopologyMap(
  { model, selected, onSelect, pool: chosen = null, onPool }: {
    model: TopologyModel;
    selected: string | null;
    onSelect?: (name: string) => void;
    /** The pool that is selected, by its place in the first cluster. */
    pool?: number | null;
    onPool?: (index: number) => void;
  },
) {
  const layout = useMemo(() => layoutOf(model, selected), [model, selected]);
  return (
    <div
      className="overflow-x-auto pb-2"
      role="group"
      aria-label="Map of the clusters"
    >
      <div
        className="relative"
        style={{ width: layout.width, height: layout.height }}
      >
        {layout.bands.map((b) => (
          <div
            key={b.environment ?? ""}
            className="rounded-xl border"
            style={{
              ...at(b),
              background:
                "color-mix(in srgb, var(--swamp-surface) 45%, var(--swamp-bg))",
            }}
          >
            <span className="absolute left-4 top-2.5 text-xs font-medium text-muted-foreground">
              {b.environment
                ? `Environment ${b.environment}`
                : "In no environment"}
            </span>
          </div>
        ))}
        <svg
          aria-hidden
          className="pointer-events-none absolute inset-0"
          width={layout.width}
          height={layout.height}
          fill="none"
        >
          {layout.lines.map((l, i) => (
            <path
              key={i}
              d={l.d}
              strokeWidth={2}
              strokeDasharray={l.dashed ? "6 6" : undefined}
              className={l.tone === "running" ? "aster-flow" : undefined}
              style={{
                stroke: l.tone ? token(l.tone) : "var(--swamp-border-strong)",
              }}
            />
          ))}
        </svg>
        <div
          className="flex flex-col justify-center rounded-lg border px-4"
          style={{
            ...at(layout.hub),
            background: tint("info", 10),
            borderColor: token("info"),
          }}
        >
          <span className="font-semibold">Hub</span>
          <span className="text-sm text-muted-foreground">
            {hubLine(model)}
          </span>
        </div>
        {layout.addresses.map(({ cluster, address, ...box }) => (
          <AddressCell
            key={cluster}
            cluster={cluster}
            address={address}
            style={at(box)}
          />
        ))}
        {layout.clusters.map(({ node, ...box }) => (
          <ClusterCard
            key={node.name}
            node={node}
            selected={node.name === selected}
            onSelect={onSelect && (() => onSelect(node.name))}
            style={at(box)}
          />
        ))}
        {layout.pools.map(({ cluster, pool, ...box }, index) => {
          const { machines, more } = cellsOf(pool);
          const over = machines.some((m) => m.state === "over");
          const ring = index === chosen
            ? token(over ? "danger" : "info")
            : undefined;
          const about = (
            <>
              <span className="block truncate text-sm leading-tight font-medium">
                {pool.name}
              </span>
              <span className="block truncate text-xs text-muted-foreground">
                {shortSize(pool.machines[0]?.size ?? null)}
              </span>
            </>
          );
          return (
            <div
              key={onPool ? index : `${cluster}/${pool.name}`}
              className={`flex items-center gap-3 rounded-lg border bg-card px-3 ${
                onPool ? "hover:bg-accent" : ""
              }`}
              style={{
                ...at(box),
                borderColor: ring ?? (over ? token("danger") : undefined),
                boxShadow: ring ? `0 0 0 1px ${ring}` : undefined,
              }}
            >
              {onPool
                ? (
                  // The button covers the whole pool.
                  <button
                    type="button"
                    aria-pressed={index === chosen}
                    onClick={() => onPool(index)}
                    className="w-32 shrink-0 cursor-pointer text-left outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring"
                  >
                    {about}
                  </button>
                )
                : (
                  <span className="w-32 shrink-0" title={`pool ${pool.name}`}>
                    {about}
                  </span>
                )}
              <ul
                aria-label={`Workers of ${cluster}, pool ${pool.name}`}
                className="grid min-w-0 flex-1 grid-cols-4 gap-1.5"
              >
                {machines.map((m) => (
                  <MachineCell key={m.name} machine={m} pool={pool.name} />
                ))}
                {more > 0
                  ? (
                    <li
                      className="flex h-[30px] items-center px-2 text-xs text-muted-foreground"
                      title={`${more} more workers`}
                    >
                      +{more}
                    </li>
                  )
                  : null}
              </ul>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: string }) {
  return (
    <div className="flex justify-between gap-4 border-t py-2.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right tabular-nums">{children}</dd>
    </div>
  );
}

function Details({ node }: { node: ClusterNode }) {
  const { up, wanted } = machinesUp(node);
  const troubled = [node.serve, ...node.pools.flatMap((p) => p.machines)]
    .filter((m) =>
      m.state === "missing" || m.state === "down" || m.state === "extra"
    );
  return (
    <aside
      aria-label={node.name}
      className="flex flex-col gap-4 rounded-xl border bg-card p-5 text-sm xl:sticky xl:top-4"
    >
      <div>
        <h2 className="text-lg font-semibold break-words">{node.name}</h2>
        <p className="mt-1 flex items-center gap-2">
          <Dot tone={node.health.tone} />
          {node.health.label}
        </p>
      </div>
      {troubled.length
        ? (
          <ul className="flex flex-col gap-2">
            {troubled.slice(0, 5).map((m) => (
              <li key={m.name} className="flex items-baseline gap-2">
                <Dot tone={TONES[m.state]} hollow={m.state === "missing"} />
                <span className="min-w-0 break-words">
                  <span className="font-mono">{m.name}</span>:{" "}
                  {SAYS[m.state].toLowerCase()}
                  {m.reason ? `, ${m.reason}` : ""}
                </span>
              </li>
            ))}
            {troubled.length > 5
              ? (
                <li className="text-muted-foreground">
                  {troubled.length - 5} more
                </li>
              )
              : null}
          </ul>
        )
        : null}
      <Approval address={node.address} />
      {node.address?.state === "open" && node.address.hostname
        ? <AddressLinks hostname={node.address.hostname} />
        : null}
      <dl>
        <Fact label="Machines running">{`${up} of ${wanted}`}</Fact>
        <Fact label="Provider">
          {`${node.provider ?? "–"}${node.simulated ? " (simulated)" : ""}`}
        </Fact>
        <Fact label="Serve size">{shortSize(node.serve.size) || "–"}</Fact>
        <Fact label="Last looked at">{when(node.observedAt)}</Fact>
      </dl>
      <div className="flex flex-wrap items-center gap-2">
        {node.activeRunId
          ? (
            <Button asChild size="sm">
              <Link to={runPath(node.activeRunId)} className="">
                Follow operation
              </Link>
            </Button>
          )
          : null}
        <Button
          asChild
          size="sm"
          variant={node.activeRunId ? "outline" : "default"}
        >
          <Link to={clusterPath(node.name)} className="">Open cluster</Link>
        </Button>
        <Refresh key={node.name} cluster={node.name} />
      </div>
    </aside>
  );
}

/** The first screen: the Hub, every cluster and its machines, as a map. */
export function Topology(
  { models, read, ends, limited }: {
    models: Map<string, ClusterModel>;
    read: MemberRead;
    ends: Ends;
    limited: boolean;
  },
) {
  const model = useMemo(() => topologyOf(models, read, ends), [
    models,
    read,
    ends,
  ]);
  const [chosen, setChosen] = useState<string | null>(null);
  const node = model.clusters.find((c) => c.name === chosen) ?? firstOf(model);
  if (!node) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>No clusters yet</EmptyTitle>
          <EmptyDescription>
            Create one, and it appears here as its machines come up.
            {model.removed > 0
              ? ` The table still lists ${model.removed} removed.`
              : ""}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button asChild>
            <Link to={newPath()} className="">New cluster</Link>
          </Button>
          {model.removed > 0
            ? (
              <Button asChild variant="outline">
                <Link to={TABLE_PATH} className="">Show the table</Link>
              </Button>
            )
            : null}
        </EmptyContent>
      </Empty>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="hidden min-w-0 md:block">
          <TopologyMap
            model={model}
            selected={node.name}
            onSelect={setChosen}
          />
        </div>
        <ul className="flex flex-col gap-2 md:hidden">
          {model.clusters.map((c) => (
            <li key={c.name}>
              <ClusterCard
                node={c}
                selected={c.name === node.name}
                onSelect={() => setChosen(c.name)}
              />
            </li>
          ))}
        </ul>
        <Details node={node} />
      </div>
      <p className="text-sm text-muted-foreground">
        {model.removed > 0
          ? `${model.removed} removed ${
            model.removed === 1 ? "cluster is" : "clusters are"
          } only in the table. `
          : ""}
        {limited
          ? "Only the newest records were read: some clusters may be missing."
          : ""}
      </p>
    </div>
  );
}
