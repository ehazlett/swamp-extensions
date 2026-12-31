import { type ReactNode, useState } from "react";
import { useCopyText } from "@swamp-club/app-sdk/react";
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
  KEY_COMMAND,
  needsKey,
  noAccess,
} from "../clusters/address.ts";
import type { ClusterModel, Tone } from "../clusters/clusters.ts";
import { runPath } from "../routes.ts";
import type { Ends } from "../topology/topology.ts";
import { Link } from "../ui.tsx";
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
function KeyHelp() {
  return (
    <div className="mt-3 flex flex-col items-start gap-2">
      <p>
        These commands make the key and store it on the Hub, without showing it.
        Fill in the first two lines. Run them where you are signed in to Swamp
        Club, as an owner or admin of your collective, then try again.
      </p>
      <code className="block w-full rounded-md border p-2 font-mono text-xs break-all whitespace-pre-wrap">
        {KEY_COMMAND}
      </code>
      <Copy text={KEY_COMMAND} what="the commands" />
    </div>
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
              <Button
                disabled={off || problem !== ""}
                onClick={() =>
                  start({
                    workflow: WORKFLOWS.public,
                    inputs: { cluster, ...accessInputs(form) },
                  })}
              >
                {address ? "Change who gets in" : "Get an address"}
              </Button>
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
              <Button
                variant="destructive"
                disabled={off}
                onClick={() =>
                  start({
                    workflow: WORKFLOWS.private,
                    inputs: { cluster },
                  })}
              >
                Remove the address
              </Button>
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
