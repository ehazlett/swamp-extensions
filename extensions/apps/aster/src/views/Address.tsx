import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useCopyText, useSwamp } from "@swamp-club/app-sdk/react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Input,
  Label,
} from "@swamp-club/ui";
import {
  type AccessForm,
  accessInputs,
  accessProblem,
  type Address,
  ADDRESS_SAYS,
  addressOf,
  failedTry,
  KEY_CHECK,
  type KeyCheck,
  keyCheckOf,
  keyCommand,
  type KeyPlace,
  needsKey,
  noAccess,
} from "../clusters/address.ts";
import type { ClusterModel, Tone } from "../clusters/clusters.ts";
import { hubOf, YOUR_HUB } from "../providers/providers.ts";
import { runPath } from "../routes.ts";
import { runMethod } from "../runs/method.ts";
import type { Ends } from "../topology/topology.ts";
import { Act, Doing, Link, Spinner } from "../ui.tsx";
import { WORKFLOWS } from "../wizard/wizard.ts";
import { useStart } from "./Lifecycle.tsx";
import { Lines, StepFoot, StepHead } from "./Steps.tsx";

export const ADDRESS_TONES: Record<Address["state"], Tone> = {
  planned: "info",
  working: "running",
  waiting: "warning",
  open: "success",
  stopped: "warning",
};

/** A page outside the dashboard, in a tab of its own. */
export function Outside(
  { href, className, children }: {
    href: string;
    className?: string;
    children: ReactNode;
  },
) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={className ??
        "font-medium text-primary no-underline hover:opacity-80"}
    >
      {children}
    </a>
  );
}

export function Copy({ text, what }: { text: string; what: string }) {
  const { copy, status, supported } = useCopyText();
  if (!supported) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      aria-label={`Copy ${what}`}
      onClick={() => copy(text)}
    >
      {status === "copied"
        ? "Copied"
        : status === "error"
        ? "Not copied"
        : "Copy"}
    </Button>
  );
}

/** The address itself: open it, or copy it. */
export function AddressLinks({ hostname }: { hostname: string }) {
  const url = `https://${hostname}`;
  return (
    <div className="flex flex-col gap-2">
      <Outside
        href={url}
        className="font-medium break-all text-primary no-underline hover:opacity-80"
      >
        {hostname}
      </Outside>
      <div className="flex flex-wrap gap-2">
        <Button asChild size="sm" variant="outline">
          <Outside href={url} className="">Open</Outside>
        </Button>
        <Copy text={url} what="the address" />
      </div>
    </div>
  );
}

/** How to make the key a public address needs, on the reader's computer. */
function KeyHelp({ place }: { place?: KeyPlace }) {
  const hub = hubOf(useSwamp().pageUrl);
  const command = keyCommand(hub, place);
  return (
    <div className="mt-3 flex flex-col items-start gap-2">
      <p>
        These commands make the key and store it on the Hub, without showing it.
        Fill in{" "}
        {hub === YOUR_HUB ? "the first two lines" : "your collective"}. Run them
        where you are signed in to Swamp Club, as an owner or admin of the
        collective, then try again.
      </p>
      <code className="block w-full rounded-md border p-2 font-mono text-xs break-all whitespace-pre-wrap">
        {command}
      </code>
      <Copy text={command} what="the commands" />
    </div>
  );
}

export interface KeyChecking {
  busy: boolean;
  /** Null until the Hub answered, and when the check itself did not run. */
  said: KeyCheck | null;
  error: string | null;
  again: () => void;
}

/** Asks the Hub about its Swamp Club key, once when `on` and then when asked. */
export function useKeyCheck(on: boolean): KeyChecking {
  const { client } = useSwamp();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<KeyCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const asked = useRef(false);
  const again = useCallback(async () => {
    asked.current = true;
    setBusy(true);
    const r = await runMethod(
      client,
      KEY_CHECK,
      KEY_CHECK.method,
      {},
      KEY_CHECK.record,
    );
    setSaid("error" in r ? null : keyCheckOf(r.record));
    setError("error" in r ? r.error : null);
    setBusy(false);
  }, [client]);
  useEffect(() => {
    if (on && !asked.current) void again();
  }, [on, again]);
  return { busy, said, error, again };
}

/** What the check of the key came to. A key that will do needs no words. */
export function KeyState({ check }: { check: KeyChecking }) {
  const { busy, said, error, again } = check;
  const refused = said?.state === "refused";
  if (busy && !refused) {
    return (
      <p
        role="status"
        className="flex items-center gap-2 text-sm text-muted-foreground"
      >
        <Spinner />
        Checking the Hub's Swamp Club key.
      </p>
    );
  }
  if (!refused) {
    return error || said?.state === "unknown"
      ? (
        <p role="status" className="text-sm text-muted-foreground">
          The Hub's Swamp Club key could not be checked:{" "}
          {error || said?.reason}. You can go on; the address may not open.
        </p>
      )
      : null;
  }
  return (
    <Alert variant="destructive" role="alert">
      <AlertTitle>A public address needs another Swamp Club key</AlertTitle>
      <AlertDescription>
        The Hub says: {said.reason}. To go on without an address, choose None.
        <KeyHelp place={said.place} />
        <Button
          size="sm"
          variant="outline"
          className="mt-3"
          disabled={busy}
          onClick={again}
        >
          <Doing busy={busy} says="Checking">Check the key again</Doing>
        </Button>
      </AlertDescription>
    </Alert>
  );
}

/** While a cluster's serve waits for a person: what to do, and by when. */
export function Approval({ address }: { address: Address | null }) {
  if (address?.state !== "waiting" || !address.signIn) return null;
  const { url, code } = address.signIn;
  return (
    <section
      role="status"
      aria-label="Approve the sign-in"
      className="flex flex-col gap-3 rounded-xl border p-5"
      style={{
        borderColor: "var(--swamp-warning)",
        background:
          "color-mix(in srgb, var(--swamp-warning) 10%, var(--swamp-surface))",
      }}
    >
      <div>
        <h3 className="font-semibold">Approve the sign-in at Swamp Club</h3>
        <p className="text-sm text-muted-foreground">
          The cluster needs this once, so that people can sign in to it. Check
          that the page shows the same code. After about ten minutes without it,
          the cluster goes back to what it was.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-mono text-xl font-semibold tracking-wider">
          {code}
        </span>
        <Copy text={code} what="the code" />
        <Button asChild size="sm">
          <Outside href={url} className="">Approve</Outside>
        </Button>
      </div>
    </section>
  );
}

/** Who gets in. */
export function AccessFields(
  { id, form, disabled, onChange }: {
    id: string;
    form: AccessForm;
    disabled: boolean;
    onChange: (f: AccessForm) => void;
  },
) {
  const typed = form.admins.trim() !== "" || form.collectives.trim() !== "";
  const problem = accessProblem(form);
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-4">
        <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor={`${id}-admins`}>Every right on the cluster</Label>
          <Input
            id={`${id}-admins`}
            placeholder="Swamp Club usernames"
            autoCapitalize="none"
            spellCheck={false}
            disabled={disabled}
            value={form.admins}
            onChange={(e) => onChange({ ...form, admins: e.target.value })}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor={`${id}-collectives`}>May sign in and look</Label>
          <Input
            id={`${id}-collectives`}
            placeholder="Swamp Club collectives, optional"
            autoCapitalize="none"
            spellCheck={false}
            disabled={disabled}
            value={form.collectives}
            onChange={(e) => onChange({ ...form, collectives: e.target.value })}
          />
        </div>
      </div>
      {typed && problem
        ? (
          <p className="text-sm" style={{ color: "var(--swamp-warning)" }}>
            {problem}
          </p>
        )
        : null}
    </div>
  );
}

const people = (a: Address) =>
  [
    a.admins.join(", "),
    a.collectives.length ? `and to look, ${a.collectives.join(", ")}` : "",
  ].filter(Boolean).join("; ");

/** The cluster's page: its address, who gets in, and taking it away. */
export function PublicAddress(
  { model, ends }: { model: ClusterModel; ends: Ends },
) {
  const { start, off, error } = useStart();
  const address = addressOf(model, ends);
  const failed = failedTry(model);
  const [form, setForm] = useState<AccessForm | null>(null);
  const [closing, setClosing] = useState(false);
  const moving = address?.state === "working" || address?.state === "waiting";
  const problem = form ? accessProblem(form) : "";
  const cluster = model.name;
  return (
    <>
      <StepHead title="Public address">
        {address
          ? ADDRESS_SAYS[address.state] + "."
          : "The cluster's dashboard on the internet, with Swamp Club sign-in."}
      </StepHead>
      <Approval address={address} />
      {address?.state === "open" && address.hostname
        ? <AddressLinks hostname={address.hostname} />
        : null}
      {address ? <Lines rows={[["Gets in", people(address)]]} /> : (
        <Lines
          rows={[["Address", "None"], ["Who gets in", "Only the Hub"]]}
        />
      )}
      {failed
        ? (
          <Alert>
            <AlertTitle>The last try did not work</AlertTitle>
            <AlertDescription>
              {failed.reason || "Its run says no more."}{" "}
              <Link to={runPath(failed.runId)}>Open its run</Link>
              {needsKey(failed.reason) ? <KeyHelp /> : null}
            </AlertDescription>
          </Alert>
        )
        : null}
      {error
        ? (
          <Alert variant="destructive" role="alert">
            <AlertTitle>Not started</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )
        : null}
      {form
        ? (
          <>
            <AccessFields
              id="access"
              form={form}
              disabled={off}
              onChange={setForm}
            />
            <p className="text-sm text-muted-foreground">
              The serve restarts, and answers nobody until its sign-in is ready.
            </p>
            <StepFoot>
              <Button variant="outline" onClick={() => setForm(null)}>
                Back
              </Button>
              <Act
                disabled={off || problem !== ""}
                act={() =>
                  start({
                    workflow: WORKFLOWS.public,
                    inputs: { cluster, ...accessInputs(form) },
                  })}
              >
                {address ? "Change who gets in" : "Get an address"}
              </Act>
            </StepFoot>
          </>
        )
        : closing
        ? (
          <>
            <p className="text-sm">
              The address stops working for everyone, and a new one gets another
              name. The cluster stays.
            </p>
            <StepFoot>
              <Button variant="outline" onClick={() => setClosing(false)}>
                Back
              </Button>
              <Act
                variant="destructive"
                disabled={off}
                act={() =>
                  start({
                    workflow: WORKFLOWS.private,
                    inputs: { cluster },
                  })}
              >
                Remove the address
              </Act>
            </StepFoot>
          </>
        )
        : moving
        ? null
        : (
          <StepFoot>
            {address
              ? (
                <Button
                  variant="outline"
                  disabled={off}
                  onClick={() => setClosing(true)}
                >
                  Remove
                </Button>
              )
              : <span />}
            <Button
              disabled={off}
              onClick={() =>
                setForm(
                  address
                    ? {
                      on: true,
                      admins: address.admins.join(", "),
                      collectives: address.collectives.join(", "),
                    }
                    : { ...noAccess(), on: true },
                )}
            >
              {address ? "Change who gets in" : "Get an address"}
            </Button>
          </StepFoot>
        )}
    </>
  );
}
