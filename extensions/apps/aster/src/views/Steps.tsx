import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  DialogDescription,
  DialogTitle,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@swamp-club/ui";
import {
  NARROW,
  type TopologyModel,
  WIDE,
  widthOf,
} from "../topology/topology.ts";
import { useInside } from "./Dialogs.tsx";
import { TopologyMap } from "./Topology.tsx";

/** The widest map that fits without scrolling, or the narrow one. */
function useMeasures() {
  const box = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useEffect(() => {
    if (!box.current) return;
    const seen = new ResizeObserver(([e]) =>
      setWide(e.contentRect.width >= WIDTH)
    );
    seen.observe(box.current);
    return () => seen.disconnect();
  }, []);
  return { box, by: wide ? WIDE : NARROW };
}
const WIDTH = widthOf(WIDE);

/** The map, and beside it the panel where the steps are taken. */
export function Beside(
  { map, selected, label, children }: {
    map: TopologyModel;
    /** The cluster that the panel is about. */
    selected: string;
    label: string;
    children: ReactNode;
  },
) {
  const { box, by } = useMeasures();
  return (
    <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_27rem]">
      <section
        aria-label={label}
        className="flex min-w-0 flex-col gap-6 rounded-xl border bg-card p-6 xl:order-last xl:sticky xl:top-4"
      >
        {children}
      </section>
      <div ref={box} className="hidden min-w-0 md:block">
        <TopologyMap model={map} selected={selected} by={by} />
      </div>
    </div>
  );
}

/** The title of what is being done, and which step it is at. */
export function StepHead(
  { step = null, steps = [], title, children }: {
    /** From 0. Null: not in steps. */
    step?: number | null;
    steps?: readonly string[];
    title: string;
    children: ReactNode;
  },
) {
  const inside = useInside();
  const heading = useRef<HTMLHeadingElement>(null);
  const before = useRef(step);
  // A new step is read out from its title, and the keyboard goes on from there.
  useEffect(() => {
    if (before.current !== step) heading.current?.focus();
    before.current = step;
  }, [step]);
  const h = (
    <h2
      ref={heading}
      tabIndex={-1}
      className="text-xl leading-tight font-semibold break-words outline-none"
    >
      {title}
    </h2>
  );
  const p = <p className="mt-1 text-sm text-muted-foreground">{children}</p>;
  return (
    <header className={inside ? "pr-10" : undefined}>
      {step === null ? null : (
        <p className="mb-1 text-sm text-muted-foreground">
          Step {step + 1} of {steps.length}
        </p>
      )}
      {inside ? <DialogTitle asChild>{h}</DialogTitle> : h}
      {inside ? <DialogDescription asChild>{p}</DialogDescription> : p}
    </header>
  );
}

/** Back on the left, the way on at the right; in a dialog always in sight. */
export function StepFoot({ children }: { children: ReactNode }) {
  return (
    <footer
      className={`flex flex-wrap items-center justify-between gap-3 ${
        useInside()
          ? "sticky -bottom-6 z-10 -mx-6 -mb-6 border-t bg-card px-6 py-4"
          : ""
      }`}
    >
      {children}
    </footer>
  );
}

/** One of a few, all in sight, with what each means. */
export function Radios(
  { legend, name, value, options, onChange }: {
    legend: string;
    name: string;
    value: string;
    options: readonly { value: string; label: string; note?: string }[];
    onChange: (value: string) => void;
  },
) {
  return (
    <fieldset className="text-sm">
      <legend className="font-semibold">{legend}</legend>
      {options.map((o) => (
        <label
          key={o.value}
          className="flex min-h-11 cursor-pointer items-center gap-3"
        >
          <input
            type="radio"
            name={name}
            value={o.value}
            checked={o.value === value}
            onChange={() => onChange(o.value)}
            className="size-4.5 shrink-0 accent-primary"
          />
          <span>
            {o.label}
            {o.note
              ? <span className="text-muted-foreground">. {o.note}</span>
              : null}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

export interface Choosable {
  value: string;
  label: string;
  note?: string;
  /** Why it cannot be chosen. */
  off?: string;
}

/** One of a few, with what each means. */
export function Choice(
  { id, label, value, options, placeholder, disabled, onChange, children }: {
    id: string;
    label: string;
    value: string;
    options: readonly Choosable[];
    placeholder?: string;
    disabled?: boolean;
    onChange: (value: string) => void;
    /** Under it. */
    children?: ReactNode;
  },
) {
  const now = options.find((o) => o.value === value);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={now ? value : ""}
        onValueChange={onChange}
        disabled={disabled}
      >
        <SelectTrigger id={id} className="w-full">
          <SelectValue placeholder={placeholder ?? "Choose"}>
            {now
              ? (
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="max-w-full shrink-0 truncate">
                    {now.label}
                  </span>
                  {now.note
                    ? (
                      <span className="truncate text-xs text-muted-foreground">
                        {now.note}
                      </span>
                    )
                    : null}
                </span>
              )
              : undefined}
          </SelectValue>
        </SelectTrigger>
        <SelectContent position="popper">
          {options.map((o) => (
            <SelectItem
              key={o.value}
              value={o.value}
              textValue={o.label}
              disabled={!!o.off && o.value !== value}
            >
              <span className="flex flex-col items-start">
                <span>{o.label}</span>
                {o.off || o.note
                  ? (
                    <span
                      className="text-xs text-muted-foreground"
                      style={o.off
                        ? { color: "var(--swamp-danger)" }
                        : undefined}
                    >
                      {o.off ?? o.note}
                    </span>
                  )
                  : null}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {children}
    </div>
  );
}

/** What is chosen, or what goes: a name and what it is, line by line. */
export function Lines(
  { rows }: { rows: readonly (readonly [string, ReactNode])[] },
) {
  return (
    <dl className="text-sm">
      {rows.map(([k, v], i) => (
        <div
          key={`${i}-${k}`}
          className="flex flex-wrap justify-between gap-x-4 gap-y-0.5 border-b py-2.5 last:border-b-0"
        >
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="min-w-0 break-words tabular-nums">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
