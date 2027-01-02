import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useSwamp } from "@swamp-club/app-sdk/react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Input,
  Label,
  Skeleton,
} from "@swamp-club/ui";
import {
  type Checked,
  checkedOf,
  firstIsRight,
  type FormField,
  givenOf,
  type Guide,
  hubOf,
  nameProblem,
  type ProviderForm,
  type ProviderRow,
  type Providers,
  runProviders,
  startOf,
  stepsOf,
  type Typed,
  withoutEmpty,
  YOUR_HUB,
} from "../providers/providers.ts";
import { text } from "../clusters/records.ts";
import { Copy } from "./Address.tsx";
import { useDialogs } from "./Dialogs.tsx";
import { Choice, StepFoot, StepHead } from "./Steps.tsx";
import { Doing } from "../ui.tsx";

const Muted = ({ children }: { children: ReactNode }) => (
  <p className="text-sm text-muted-foreground">{children}</p>
);

const Wrong = ({ id, children }: { id?: string; children: ReactNode }) => (
  <p id={id} className="text-sm" style={{ color: "var(--swamp-danger)" }}>
    {children}
  </p>
);

/** Commands, or a prompt, to copy. */
function Code({ text: body, what }: { text: string; what: string }) {
  return (
    <div className="flex items-start gap-3 rounded-md border bg-background p-3">
      <pre
        tabIndex={0}
        aria-label={what}
        className="max-h-96 min-w-0 flex-1 overflow-y-auto font-mono text-xs leading-relaxed break-words whitespace-pre-wrap"
      >
        {body}
      </pre>
      <Copy text={body} what={what} />
    </div>
  );
}

export interface Looking {
  busy: boolean;
  error: string | null;
  again: () => void;
}

/**
 * Has the Hub look for what can be set up, once when `on` and then when asked.
 * `after` reads what it wrote.
 */
export function useLook(on: boolean, after: () => void): Looking {
  const { client, pageUrl } = useSwamp();
  const hub = hubOf(pageUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const asked = useRef(false);
  const done = useRef(after);
  done.current = after;
  const again = useCallback(async () => {
    asked.current = true;
    setBusy(true);
    const r = await runProviders(
      client,
      "look",
      { server: hub },
      "providers",
    );
    setError("error" in r ? r.error : null);
    setBusy(false);
    done.current();
  }, [client, hub]);
  useEffect(() => {
    if (on && !asked.current) void again();
  }, [on, again]);
  return { busy, error, again };
}

const LookAgain = ({ look }: { look: Looking }) => (
  <Button variant="outline" disabled={look.busy} onClick={look.again}>
    <Doing busy={look.busy} says="Looking">Look again</Doing>
  </Button>
);

function LookFailed({ look }: { look: Looking }) {
  if (!look.error) return null;
  return (
    <Alert variant="destructive">
      <AlertTitle>Could not look for providers</AlertTitle>
      <AlertDescription>
        {look.error}
        <span className="mt-1 block">
          Connecting one needs the right to run aster-providers, which
          aster-setup makes.
        </span>
      </AlertDescription>
    </Alert>
  );
}

function HubHint() {
  const { pageUrl } = useSwamp();
  const hub = hubOf(pageUrl);
  return hub === YOUR_HUB
    ? (
      <Muted>
        Put your Hub's address in place of{" "}
        {YOUR_HUB}, and run it where you are signed in to the Hub.
      </Muted>
    )
    : (
      <Muted>
        Run it on any computer with swamp. To sign in to the Hub first:{" "}
        <code className="break-all">
          swamp auth server-login --server {hub}
        </code>
      </Muted>
    );
}

/** The providers there are to add: install one, then connect it. */
function Available(
  { providers, look }: { providers: Providers; look: Looking },
) {
  const { open } = useDialogs();
  // What aster-setup wrote is for someone on the Hub: the app asks again.
  if (!providers.looked || (look.busy && !providers.forHub)) {
    return look.busy
      ? <Skeleton className="h-24 w-full" aria-label="Looking for providers" />
      : null;
  }
  return (
    <ul className="flex flex-col gap-3">
      {providers.guides.map((g) => (
        <li
          key={g.type}
          className="flex flex-col gap-4 rounded-xl border bg-card p-5"
        >
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
            <div className="min-w-0 flex-[1_1_16rem]">
              <h3 className="font-semibold">{g.title}</h3>
              <Muted>{g.summary}</Muted>
            </div>
            {g.installed
              ? (
                <Button onClick={() => open({ kind: "connect", type: g.type })}>
                  Connect {g.title}
                </Button>
              )
              : null}
          </div>
          {g.installed ? null : (
            <>
              <Code
                text={g.steps[0]?.commands.join("\n") ?? ""}
                what="the install command"
              />
              <HubHint />
              <div>
                <LookAgain look={look} />
              </div>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

/** The same without this page: by command, or with an agent. */
function Terminal({ guides }: { guides: readonly Guide[] }) {
  const [agent, setAgent] = useState(false);
  return (
    <section className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">Set it up from a terminal</h3>
        <div className="flex gap-1 rounded-lg border p-1">
          {[false, true].map((a) => (
            <Button
              key={`${a}`}
              variant={a === agent ? "secondary" : "ghost"}
              aria-pressed={a === agent}
              onClick={() => setAgent(a)}
            >
              {a ? "Ask an agent" : "Run the commands"}
            </Button>
          ))}
        </div>
      </div>
      {agent
        ? (
          <Muted>
            Give this to an agent that can run commands on your computer. It
            asks you for each setting. For a secret it gives you a command to
            run yourself, so that the secret never gets into the chat.
          </Muted>
        )
        : null}
      <HubHint />
      {guides.map((g) => (
        <div key={g.type} className="flex flex-col gap-4">
          {guides.length > 1
            ? <h4 className="font-medium">{g.title}</h4>
            : null}
          {agent
            ? <Code text={g.prompt} what={`the prompt for ${g.title}`} />
            : (
              <ol className="flex flex-col gap-5">
                {g.steps.map((s, i) => (
                  <li key={i} className="flex gap-3 text-sm">
                    <span
                      aria-hidden
                      className="w-5 shrink-0 text-right font-semibold text-muted-foreground"
                    >
                      {i + 1}
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col gap-2">
                      <p>{s.title}</p>
                      {s.commands.length
                        ? (
                          <Code
                            text={s.commands.join("\n")}
                            what={`step ${i + 1}`}
                          />
                        )
                        : null}
                    </div>
                  </li>
                ))}
              </ol>
            )}
        </div>
      ))}
    </section>
  );
}

/** The first screen of a swamp that has no provider. */
export function Start(
  { providers, look }: { providers: Providers; look: Looking },
) {
  const [terminal, setTerminal] = useState(false);
  return (
    <div className="mx-auto mt-6 flex w-full max-w-4xl flex-col gap-7">
      <header>
        <h2 className="text-2xl font-bold">Add a provider to start</h2>
        <p className="mt-2 text-muted-foreground">
          A provider makes the machines your clusters run on. Install one, then
          connect it with your own account.
        </p>
      </header>
      <LookFailed look={look} />
      <Available providers={providers} look={look} />
      {providers.guides.length === 0 || (look.busy && !providers.forHub)
        ? null
        : terminal
        ? <Terminal guides={providers.guides} />
        : (
          <p className="text-sm text-muted-foreground">
            Rather not use this page?{" "}
            <Button
              variant="link"
              className="h-auto p-0"
              onClick={() => setTerminal(true)}
            >
              Set it up with commands or an agent
            </Button>
          </p>
        )}
    </div>
  );
}

/** The command that is left after connecting. */
function Fleet({ command, look }: { command: string; look: Looking }) {
  return (
    <>
      <Code text={command} what="the command" />
      <HubHint />
      {look.busy
        ? null
        : (
          <p role="status" className="text-sm text-muted-foreground">
            Not there yet.
          </p>
        )}
    </>
  );
}

const STATES = {
  connected: ["success", "Connected"],
  fleet: ["warning", "One command left"],
  failed: ["danger", "Not connected"],
  outside: ["success", "Ready"],
} as const;

export function ProviderList(
  { rows, look }: { rows: readonly ProviderRow[]; look: Looking },
) {
  const { open } = useDialogs();
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-semibold">Providers</h2>
        <div className="flex flex-wrap gap-2">
          <LookAgain look={look} />
          <Button
            variant="outline"
            onClick={() => open({ kind: "connect", type: null })}
          >
            Connect a provider
          </Button>
        </div>
      </div>
      <LookFailed look={look} />
      <ul className="flex flex-col gap-3">
        {rows.map((r) => {
          const [tone, says] = STATES[r.state];
          const { form } = r;
          return (
            <li
              key={r.name}
              className="flex flex-col gap-4 rounded-xl border bg-card p-5"
            >
              <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
                <div className="min-w-0 flex-[1_1_16rem]">
                  <h3 className="font-semibold break-words">{r.name}</h3>
                  <Muted>
                    {r.about}.{" "}
                    {r.clusters === 1 ? "1 cluster" : `${r.clusters} clusters`}.
                  </Muted>
                </div>
                <span className="inline-flex items-center gap-2 text-sm">
                  <span
                    aria-hidden
                    className="size-2 shrink-0 rounded-full"
                    style={{ background: `var(--swamp-${tone})` }}
                  />
                  {says}
                </span>
                {!form ? null : r.state === "failed"
                  ? (
                    <Button
                      variant="outline"
                      onClick={() =>
                        open({
                          kind: "connect",
                          type: form.type,
                          name: r.name,
                        })}
                    >
                      Try again
                    </Button>
                  )
                  : (
                    <Button
                      variant="outline"
                      onClick={() => open({ kind: "credential", name: r.name })}
                    >
                      Replace credential
                    </Button>
                  )}
                {r.ours
                  ? (
                    <Button
                      variant="outline"
                      aria-label={`Delete ${r.name}`}
                      disabled={r.clusters > 0}
                      title={r.clusters > 0
                        ? "Destroy its clusters first"
                        : undefined}
                      onClick={() =>
                        open({ kind: "removeProvider", name: r.name })}
                    >
                      Delete
                    </Button>
                  )
                  : null}
              </div>
              {r.state === "failed" ? <Wrong>{r.detail}</Wrong> : null}
              {r.state === "fleet"
                ? (
                  <>
                    <Code text={r.detail} what={`the command for ${r.name}`} />
                    <HubHint />
                  </>
                )
                : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Fields(
  { fields, typed, checked, disabled, onChange }: {
    fields: readonly FormField[];
    typed: Typed;
    checked: Checked | null;
    disabled: boolean;
    onChange: (field: FormField, value: string) => void;
  },
) {
  return (
    <div className="grid gap-4 sm:grid-cols-6">
      {fields.map((f) => {
        const id = `provider-${f.name}`;
        const wrong = checked?.problems[f.name];
        const under = (
          <>
            {wrong
              ? <Wrong id={`${id}-wrong`}>{wrong}</Wrong>
              : f.kind === "choice"
              ? null
              : <Muted>{f.help}.</Muted>}
          </>
        );
        if (f.kind === "choice") {
          return (
            <div key={f.name} className="min-w-0 sm:col-span-3">
              <Choice
                id={id}
                label={f.label}
                value={typed[f.name] ?? ""}
                options={checked?.choices[f.name] ?? []}
                disabled={disabled}
                onChange={(v) => onChange(f, v)}
              >
                {under}
              </Choice>
            </div>
          );
        }
        return (
          <div
            key={f.name}
            className={`flex min-w-0 flex-col gap-2 ${
              f.kind === "number" ? "sm:col-span-2" : "sm:col-span-6"
            }`}
          >
            <Label htmlFor={id}>
              {f.label}
              {f.required
                ? null
                : (
                  <span className="font-normal text-muted-foreground">
                    optional
                  </span>
                )}
            </Label>
            <Input
              id={id}
              type={f.kind === "secret" ? "password" : "text"}
              inputMode={f.kind === "number" ? "numeric" : undefined}
              autoComplete={f.kind === "secret" ? "new-password" : "off"}
              spellCheck={false}
              value={typed[f.name] ?? ""}
              placeholder={f.example}
              disabled={disabled}
              aria-invalid={wrong ? true : undefined}
              aria-describedby={wrong ? `${id}-wrong` : undefined}
              onChange={(e) => onChange(f, e.target.value)}
            />
            {under}
          </div>
        );
      })}
    </div>
  );
}

const STEPS = ["Account", "Choices"] as const;

/** Connect one provider, by its own form. */
function ConnectForm(
  { form, providers, taken, again, look, onConnected }: {
    form: ProviderForm;
    providers: Providers;
    taken: readonly string[];
    /** The name of one that did not get connected, to go on with. */
    again: string | null;
    look: Looking;
    onConnected: () => void;
  },
) {
  const { client } = useSwamp();
  const { close } = useDialogs();
  const before = providers.connections.find((c) => c.name === again);
  const [name, setName] = useState(
    again ?? form.type.slice(form.type.lastIndexOf("/") + 1),
  );
  const [typed, setTyped] = useState<Typed>(() => ({
    ...startOf(form),
    ...Object.fromEntries(
      Object.entries(before?.answers ?? {}).map(([k, v]) => [k, `${v}`]),
    ),
  }));
  const [step, setStep] = useState(0);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<string | null>(null);
  const last = useRef(0);
  const steps = stepsOf(form);
  const badName = nameProblem(name, taken.filter((n) => n !== again));

  const check = async (now: Typed) => {
    const mine = ++last.current;
    const r = await runProviders(
      client,
      "check",
      { type: form.type, ...givenOf(form, now) },
      "checked",
    );
    // A later one was asked meanwhile.
    if (mine !== last.current) return null;
    if ("error" in r) {
      setError(r.error);
      return null;
    }
    setError(null);
    return withoutEmpty(checkedOf(r.record), now);
  };

  const first = async (e: FormEvent) => {
    e.preventDefault();
    if (badName) return;
    setBusy("Checking");
    const c = await check(typed);
    setBusy(null);
    if (!c) return;
    setChecked(c);
    if (!firstIsRight(form, c)) return;
    // One thing to choose from is no choice.
    setTyped((t) => ({
      ...t,
      ...Object.fromEntries(
        steps.second.filter((f) =>
          f.kind === "choice" && !t[f.name] && c.choices[f.name]?.length === 1
        ).map((f) => [f.name, c.choices[f.name][0].value]),
      ),
    }));
    setStep(1);
  };

  const change = (f: FormField, value: string) => {
    const now = { ...typed, [f.name]: value };
    setTyped(now);
    setChecked((c) => {
      if (!c) return c;
      const { [f.name]: _, ...problems } = c.problems;
      return { ...c, problems };
    });
    // One choice can change what the others offer.
    if (f.kind === "choice") void check(now).then((c) => c && setChecked(c));
  };

  const connect = async (e: FormEvent) => {
    e.preventDefault();
    last.current++;
    setBusy("Connecting");
    const r = await runProviders(
      client,
      "connect",
      { type: form.type, name, ...givenOf(form, typed) },
      `connection-${name}`,
    );
    if ("error" in r) setError(r.error);
    else if (text(r.record.status) !== "connected") {
      setError(text(r.record.reason) ?? "It did not get connected");
    } else {
      // The secret has done its work.
      setTyped({});
      setError(null);
      setMade(name);
      look.again();
    }
    setBusy(null);
    onConnected();
  };

  if (made) {
    const command = providers.fleets.get(made);
    return (
      <>
        <StepHead title={`${made} is connected`}>
          {command
            ? "One command is left. Clusters reach their machines through what it makes, and only the swamp command line can make it."
            : look.busy
            ? "Looking for what is left to do."
            : "It is ready for clusters."}
        </StepHead>
        {command
          ? <Fleet command={command} look={look} />
          : look.busy
          ? <Skeleton className="h-16 w-full" />
          : null}
        <LookFailed look={look} />
        <StepFoot>
          <Button variant="outline" onClick={close}>Close</Button>
          {command ? <LookAgain look={look} /> : null}
        </StepFoot>
      </>
    );
  }
  const missing = (step === 0 ? steps.first : steps.second).some((f) =>
    f.required && !typed[f.name]?.trim()
  );
  const wrong = error ?? checked?.problems[""] ?? null;
  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={step === 0 ? first : connect}
    >
      <StepHead step={step} steps={STEPS} title={`Connect ${form.title}`}>
        {step === 0
          ? "Aster tries it before it keeps anything."
          : "It works. Choose where machines are made."}
      </StepHead>
      {step === 0
        ? (
          <>
            {form.before.length
              ? (
                <ol className="list-decimal pl-5 text-sm text-muted-foreground">
                  {form.before.map((b) => <li key={b}>{b}.</li>)}
                </ol>
              )
              : null}
            <div className="flex flex-col gap-2">
              <Label htmlFor="provider-name">Name</Label>
              <Input
                id="provider-name"
                autoComplete="off"
                spellCheck={false}
                value={name}
                disabled={!!busy || !!again}
                aria-invalid={badName ? true : undefined}
                aria-describedby="provider-name-says"
                onChange={(e) => setName(e.target.value)}
              />
              <div id="provider-name-says">
                {badName
                  ? <Wrong>{badName}</Wrong>
                  : <Muted>What you call it in Aster.</Muted>}
              </div>
            </div>
          </>
        )
        : null}
      <Fields
        fields={step === 0 ? steps.first : steps.second}
        typed={typed}
        checked={checked}
        disabled={!!busy}
        onChange={change}
      />
      {step === 0 && providers.vault
        ? (
          <Muted>
            Secrets go into the vault{" "}
            {providers.vault}. Aster does not show them again.
          </Muted>
        )
        : null}
      {step === 1
        ? checked?.notes.map((n) => <Muted key={n}>{n}.</Muted>)
        : null}
      {wrong
        ? (
          <Alert variant="destructive">
            <AlertTitle>
              {step === 0 ? "Could not check it" : "Not connected"}
            </AlertTitle>
            <AlertDescription>{wrong}</AlertDescription>
          </Alert>
        )
        : null}
      <StepFoot>
        <Button
          type="button"
          variant="outline"
          disabled={!!busy}
          onClick={() => {
            if (step === 0) return close();
            setError(null);
            setStep(0);
          }}
        >
          {step === 0 ? "Cancel" : "Back"}
        </Button>
        <Button type="submit" disabled={!!busy || missing || !!badName}>
          <Doing busy={!!busy} says={busy}>
            {step === 0 ? "Check" : "Connect"}
          </Doing>
        </Button>
      </StepFoot>
    </form>
  );
}

/** Connect a provider; without a type, choose one first. */
export function Connect(
  { type, again, providers, taken, look, onConnected }: {
    type: string | null;
    again: string | null;
    providers: Providers;
    taken: readonly string[];
    look: Looking;
    onConnected: () => void;
  },
) {
  const form = providers.forms.find((f) => f.type === type);
  return form
    ? (
      <ConnectForm
        key={form.type}
        form={form}
        providers={providers}
        taken={taken}
        again={again}
        look={look}
        onConnected={onConnected}
      />
    )
    : (
      <>
        <StepHead title="Connect a provider">
          Install one, then connect it with your own account.
        </StepHead>
        <LookFailed look={look} />
        <Available providers={providers} look={look} />
      </>
    );
}

/** Take a provider away, after saying what goes with it. */
export function RemoveProvider(
  { name, onRemoved }: { name: string; onRemoved: () => void },
) {
  const { client } = useSwamp();
  const { close } = useDialogs();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = async () => {
    setBusy(true);
    const r = await runProviders(
      client,
      "remove",
      { name },
      `connection-${name}`,
    );
    setBusy(false);
    setError("error" in r ? r.error : null);
    if ("error" in r) return;
    onRemoved();
    close();
  };
  return (
    <>
      <StepHead title={`Delete ${name}`}>
        Its settings and the credential Aster stored for it are deleted. You can
        connect a provider by this name again.
      </StepHead>
      <Muted>
        This does not end the credential itself: revoke it where you made it if
        you no longer need it.
      </Muted>
      {error
        ? (
          <Alert variant="destructive" role="alert">
            <AlertTitle>Not deleted</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )
        : null}
      <StepFoot>
        <Button variant="outline" disabled={busy} onClick={close}>
          Cancel
        </Button>
        <Button variant="destructive" disabled={busy} onClick={remove}>
          <Doing busy={busy} says="Deleting">Delete provider</Doing>
        </Button>
      </StepFoot>
    </>
  );
}

/** A new credential for a provider, kept only once it works. */
export function ReplaceCredential(
  { name, form, onReplaced }: {
    name: string;
    form: ProviderForm;
    onReplaced: () => void;
  },
) {
  const { client } = useSwamp();
  const { close } = useDialogs();
  const secrets = form.fields.filter((f) => f.kind === "secret");
  const [typed, setTyped] = useState<Typed>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const r = await runProviders(
      client,
      "replaceCredential",
      { name, credentials: givenOf(form, typed).credentials },
      `connection-${name}`,
    );
    setBusy(false);
    setError("error" in r ? r.error : null);
    if ("error" in r) return;
    setTyped({});
    setDone(true);
    onReplaced();
  };
  if (done) {
    return (
      <>
        <StepHead title="Credential replaced">
          {name} uses the new one from now on. You can revoke the old one.
        </StepHead>
        <StepFoot>
          <span />
          <Button onClick={close}>Close</Button>
        </StepFoot>
      </>
    );
  }
  return (
    <form className="flex flex-col gap-5" onSubmit={submit}>
      <StepHead title={`Replace the credential of ${name}`}>
        Aster tries the new one first. If it does not work, nothing changes.
      </StepHead>
      <Fields
        fields={secrets}
        typed={typed}
        checked={null}
        disabled={busy}
        onChange={(f, v) => setTyped((t) => ({ ...t, [f.name]: v }))}
      />
      {error
        ? (
          <Alert variant="destructive">
            <AlertTitle>Not replaced</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )
        : null}
      <StepFoot>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={close}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={busy || !secrets.some((f) => typed[f.name]?.trim())}
        >
          <Doing busy={busy} says="Checking">Replace</Doing>
        </Button>
      </StepFoot>
    </form>
  );
}
