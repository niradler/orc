import { AgentDefinitionSchema } from "@orc/core/agent-instances";
import { type AssistantSettings, AssistantSettingsSchema } from "@orc/core/chat";
import type { TeamChange, TeamSettings } from "@orc/core/team";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { api, getApiUrl } from "@/api/client";
import { AgentSettingsFields } from "@/components/AssistantSettingsForm";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useProjects } from "@/hooks/useProjects";

const grid = "grid gap-3 sm:grid-cols-2";
const select =
  "block min-h-11 w-full rounded-md border border-border bg-surface px-2 text-base md:min-h-9 md:text-sm";
function Field({
  name,
  label,
  password = false,
  children,
}: {
  name: string;
  label: string;
  password?: boolean;
  children?: ReactNode;
}) {
  return (
    <label htmlFor={`field-team-${name}`} className="block min-w-0 space-y-1 text-sm">
      {label}
      {children ? (
        <select
          id={`field-team-${name}`}
          name={name}
          required
          data-testid={`team-${name}`}
          className={select}
        >
          {children}
        </select>
      ) : (
        <Input
          id={`field-team-${name}`}
          name={name}
          required
          type={password ? "password" : "text"}
          autoComplete={password ? "new-password" : "off"}
          data-testid={`team-${name}`}
        />
      )}
    </label>
  );
}
function Section({
  title,
  help,
  id,
  children,
}: {
  title: string;
  help: string;
  id: string;
  children: ReactNode;
}) {
  return (
    <details className="border-t border-border py-2" data-testid={`team-${id}`}>
      <summary data-testid={`team-${id}-toggle`} className="cursor-pointer py-2 font-medium">
        {title}{" "}
        <HelpPopover label={title} testId={`team-${id}-help`}>
          {help}
        </HelpPopover>
      </summary>
      <div className="space-y-3 py-2">{children}</div>
    </details>
  );
}
function Copy({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="text-sm">{label}</span>
      <code className="min-w-0 flex-1 break-all text-xs">{value}</code>
      <Button
        type="button"
        variant="outline"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
          } catch {
            setCopied(false);
          }
        }}
      >
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}
function TeamAgent() {
  const list = useQuery({
    queryKey: ["team-agent", getApiUrl()],
    queryFn: api.agentInstances.list,
  });
  const current = list.data?.instances.find((item) => item.id === "team");
  const [draft, setDraft] = useState<AssistantSettings>();
  const [message, setMessage] = useState("");
  if (list.error) return <p role="alert">{list.error.message}</p>;
  if (!list.data) return null;
  if (current && current.profile !== "orc-assistant/assistant")
    return <p role="alert">The team ID already belongs to another agent.</p>;
  const settings = draft ?? current?.settings ?? AssistantSettingsSchema.parse({});
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          const definition = AgentDefinitionSchema.parse({
            ...current,
            id: "team",
            profile: "orc-assistant/assistant",
            settings,
          });
          await api.agentInstances.save({ definition, ...(current ? { previous: current } : {}) });
          await list.refetch();
          setMessage("Saved");
        } catch (err) {
          setMessage(err instanceof Error ? err.message : "Unable to save agent.");
        }
      }}
    >
      <div className={grid}>
        <AgentSettingsFields
          settings={settings}
          setDraft={(value) => {
            setDraft(value);
            setMessage("");
          }}
          prefix="team-assistant"
        />
      </div>
      <Button type="submit" data-testid="team-agent-save">
        {current ? "Save settings" : "Create Team Assistant"}
      </Button>{" "}
      <span role="status">{message}</span>
    </form>
  );
}
type Submit = (change: TeamChange) => Promise<boolean>;
function Grants({ data, submit }: { data: TeamSettings; submit: Submit }) {
  const projects = useProjects();
  const agents = useQuery({
    queryKey: ["team-agent", getApiUrl()],
    queryFn: api.agentInstances.list,
  });
  const profiles = useQuery({ queryKey: ["team-profiles", getApiUrl()], queryFn: api.agents.list });
  const [selected, setSelected] = useState<string[]>([]);
  const choices = [
    ...(agents.data?.instances ?? [])
      .filter((a) => a.id !== "assistant")
      .map((a) => ({
        id: a.id,
        label: a.id === "team" && a.profile === "orc-assistant/assistant" ? "Team Assistant" : a.id,
      })),
    { id: "assistant", label: "Personal Assistant" },
    ...(profiles.data?.agents ?? [])
      .filter((a) => a.source !== "project")
      .map((a) => ({ id: `profile:${a.id}`, label: `${a.name} · regular` })),
  ];
  const agentName = (id: string) => choices.find((a) => a.id === id)?.label ?? id;
  const [method, setAuthentication] = useState("direct");
  const authentication = data.issuer || data.trust ? method : "direct";
  const [full, setFull] = useState(false);
  const directTokens = data.tokens.filter(
    (t) => t.purpose === "a2a" && t.expires > Date.now() / 1000,
  );
  return (
    <Section
      id="grants"
      title={`Incoming access · ${data.grants.length}`}
      help="A standard grant covers one project. Trusted access applies across projects. A status request can disclose task counts and blocked task titles. A message also allows a private question."
    >
      {data.grants.map((g) => (
        <div
          className="flex flex-wrap items-center gap-2 border-b border-border py-2 text-sm"
          key={JSON.stringify(g)}
        >
          <span className="min-w-0 flex-1 break-all">
            {agentName(g.agent)} ·{" "}
            {projects.data?.find((p) => p.id === g.project)?.name ?? g.project} ·{" "}
            {g.access === "full" ? "Project and task reads" : g.access}
            <br />
            {g.credentialId ? data.tokens.find((t) => t.id === g.credentialId)?.name : g.auth} ·{" "}
            {g.peer}
          </span>
          <Button
            variant="outline"
            className="min-h-11 md:min-h-8"
            onClick={() => void submit({ op: "deny", grant: g })}
          >
            Revoke
          </Button>
        </div>
      ))}
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          void submit({
            op: "grantAgents",
            agents: selected,
            grant: {
              ...(authentication === "direct"
                ? {
                    peer: directTokens.find((t) => t.id === form.get("incoming"))?.peer ?? "",
                    credentialId: String(form.get("incoming")),
                  }
                : { peer: String(form.get("incoming")) }),
              project: full ? "*" : String(form.get("project")),
              auth: authentication === "team" ? "team" : "direct",
              access: full ? "full" : form.get("access") === "message" ? "message" : "status",
            },
          });
        }}
      >
        <div className={grid}>
          <label className="space-y-1 text-sm">
            Authentication
            <select
              className={select}
              data-testid="team-auth"
              value={authentication}
              onChange={(e) => setAuthentication(e.target.value)}
            >
              <option value="direct">Direct token</option>
              {(data.issuer || data.trust) && <option value="team">Team JWT</option>}
            </select>
          </label>
          {authentication === "direct" ? (
            <Field name="incoming" label="Direct token">
              <option value="">Select a token from Security</option>
              {directTokens.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name} · {t.peer.slice(0, 8)}
                </option>
              ))}
            </Field>
          ) : (
            <Field name="incoming" label="Peer installation ID" />
          )}
          {!full && (
            <>
              <Field name="project" label="Project">
                <option value="">Select a project</option>
                {projects.data?.map((p) => (
                  <option value={p.id} key={p.id}>
                    {p.name}
                  </option>
                ))}
              </Field>
              <Field name="access" label="Permission">
                <option value="status">Project status</option>
                <option value="message">Status and messages</option>
              </Field>
            </>
          )}
        </div>
        <details className="border-y border-border text-sm" data-testid="team-agents">
          <summary className="min-h-11 cursor-pointer py-3" data-testid="team-agents-toggle">
            {selected.length ? `Agents · ${selected.length}` : "Select agents"}
            {selected.length > 0 && (
              <span className="ml-2 break-words text-muted-foreground">
                {selected.slice(0, 2).map(agentName).join(", ")}
                {selected.length > 2 ? ` +${selected.length - 2}` : ""}
              </span>
            )}
          </summary>
          <div className="grid max-h-56 overflow-y-auto sm:grid-cols-2">
            {choices.map(({ id, label }) => (
              <label
                key={id}
                className="flex min-h-11 min-w-0 cursor-pointer items-center gap-2 py-1 md:min-h-9"
              >
                <input
                  type="checkbox"
                  className="size-4 shrink-0"
                  data-testid={`team-agent-${id}`}
                  checked={selected.includes(id)}
                  onChange={(e) => {
                    setSelected(
                      e.target.checked
                        ? [...selected, id]
                        : selected.filter((current) => current !== id),
                    );
                    setFull(false);
                  }}
                />
                <span className="break-all">{label}</span>
              </label>
            ))}
          </div>
        </details>
        {selected.length === 1 && selected[0] === "assistant" && (
          <label className="flex items-start gap-2 py-2 text-sm">
            <input
              type="checkbox"
              data-testid="team-trusted"
              checked={full}
              onChange={(e) => setFull(e.target.checked)}
            />
            Allow this peer to read project and task details across all projects, including private
            tasks.
          </label>
        )}
        <Button
          type="submit"
          className="min-h-11 md:min-h-8"
          disabled={!selected.length}
          data-testid="team-grant"
        >
          {selected.length > 1 ? `Save ${selected.length} grants` : "Save grant"}
        </Button>
      </form>
    </Section>
  );
}
function Connections({ data, submit }: { data: TeamSettings; submit: Submit }) {
  const [direct, setDirect] = useState(true);
  return (
    <Section
      id="connections"
      title={`Connections · ${data.connections.length}`}
      help="Enter the destination ORC origin. Use its direct token or let your manager issue a short-lived JWT. The destination must grant access separately."
    >
      {data.connections.map((c) => (
        <div key={c.peer} className="flex flex-wrap items-center gap-2 text-sm">
          <div className="min-w-0 flex-1 break-all">
            {c.name} · {c.auth}
            <br />
            {c.url}
          </div>
          <Button variant="outline" onClick={() => void submit({ op: "disconnect", peer: c.peer })}>
            Disconnect
          </Button>
        </div>
      ))}
      <form
        className="space-y-3"
        onSubmit={async (e) => {
          e.preventDefault();
          const el = e.currentTarget;
          const f = new FormData(el);
          if (
            await submit({
              op: "connect",
              connection: {
                name: String(f.get("name")),
                url: String(f.get("url")),
                peer: String(f.get("remote")),
                auth: direct ? "direct" : "team",
              },
              ...(direct ? { credential: String(f.get("token")) } : {}),
            })
          ) {
            el.reset();
            setDirect(true);
          }
        }}
      >
        <div className={grid}>
          <Field name="name" label="Peer name" />
          <Field name="url" label="ORC URL" />
        </div>
        <Field name="remote" label="Destination installation ID" />
        <label className="block space-y-1 text-sm">
          Authentication
          <select
            data-testid="team-method"
            className={select}
            value={direct ? "direct" : "team"}
            onChange={(e) => setDirect(e.target.value === "direct")}
          >
            <option value="direct">Direct token</option>
            {(data.trust || data.issuer) && <option value="team">Team JWT</option>}
          </select>
        </label>
        {direct && <Field name="token" password label="Destination token" />}
        <Button type="submit" data-testid="team-connect">
          Save connection
        </Button>
      </form>
    </Section>
  );
}
function Membership({ data, submit }: { data: TeamSettings; submit: Submit }) {
  const authority = data.issuer ?? data.trust;
  const [confirm, setConfirm] = useState(false);
  return (
    <Section
      id="membership"
      title={data.issuer ? "Team issuer" : data.trust ? "Team membership" : "Join or manage a team"}
      help="Only the manager enables signing. Share the public key and issuer ID with members. Issue each installation an enrollment credential in Settings → Security."
    >
      {authority ? (
        <>
          <Copy label="Issuer ID" value={authority.issuer} />
          <Copy label="Public key" value={authority.key} />
          {data.trust && (
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (data.trust)
                  void submit({
                    op: "trust",
                    authority: data.trust,
                    credential: String(new FormData(e.currentTarget).get("renew")),
                  });
              }}
            >
              <Field name="renew" label="New enrollment credential" password />
              <Button variant="outline" type="submit">
                Renew enrollment
              </Button>
            </form>
          )}
          {confirm ? (
            <div className="space-y-2">
              <p>
                This clears team grants and connections. An issuer also loses its signing key and
                member credentials.
              </p>
              <Button onClick={() => void submit({ op: "leave" })}>Confirm</Button>{" "}
              <Button variant="outline" onClick={() => setConfirm(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <Button variant="outline" onClick={() => setConfirm(true)}>
              {data.issuer ? "Stop issuing" : "Leave team"}
            </Button>
          )}
        </>
      ) : (
        <>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void submit({
                op: "trust",
                authority: {
                  url: String(f.get("manager")),
                  issuer: String(f.get("issuer")),
                  key: String(f.get("key")),
                },
                credential: String(f.get("membershipToken")),
              });
            }}
          >
            <div className={grid}>
              <Field name="manager" label="Manager ORC URL" />
              <Field name="issuer" label="Issuer ID" />
            </div>
            <Field name="key" label="Trusted public key" />
            <Field name="membershipToken" label="Enrollment credential" password />
            <Button type="submit" data-testid="team-join">
              Join team
            </Button>
          </form>
          <Button
            variant="outline"
            data-testid="team-enable"
            onClick={() => void submit({ op: "issuer" })}
          >
            Enable signing on this ORC
          </Button>
        </>
      )}
    </Section>
  );
}
export function TeamSettingsPanel({ credentials = false }: { credentials?: boolean }) {
  const client = useQueryClient();
  const key = ["team", getApiUrl()];
  const { data, error } = useQuery({ queryKey: key, queryFn: api.team.read, retry: false });
  const [secret, setSecret] = useState("");
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  if (error) return <p role="alert">{error.message}</p>;
  if (!data) return <p>Loading team settings…</p>;
  const submit: Submit = async (input) => {
    if (busy) return false;
    setNotice("");
    setBusy(true);
    try {
      const result = await api.team.change(input);
      client.setQueryData(key, result.settings);
      setReveal(false);
      setSecret(result.credential ?? "");
      setNotice("Saved");
      return true;
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Unable to save.");
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <fieldset
      disabled={busy}
      className="min-w-0 max-w-2xl space-y-3"
      data-testid={credentials ? "scoped-tokens" : "team-settings"}
    >
      {credentials ? (
        <Section
          id="credentials"
          title={`Scoped access tokens · ${data.tokens.length}`}
          help="A direct token requires a separate Team grant. Enrollment lets a member request five-minute credentials from this issuer. Revoking enrollment blocks renewal."
        >
          {data.tokens.map((t) => (
            <div key={t.id} className="flex items-center gap-2 py-1 text-sm">
              <div className="min-w-0 flex-1 break-all">
                {t.name} · {t.purpose} · {new Date(t.expires * 1000).toLocaleDateString()}
                <br />
                {t.peer}
              </div>
              <Button variant="outline" onClick={() => void submit({ op: "revoke", id: t.id })}>
                Revoke
              </Button>
            </div>
          ))}
          {secret ? (
            <div className="flex flex-wrap items-center gap-2">
              <span>Available once</span>
              <Button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(secret);
                    setNotice("Copied");
                  } catch {
                    setReveal(true);
                    setNotice("Copy the credential manually.");
                  }
                }}
              >
                Copy credential
              </Button>
              {reveal && (
                <Input
                  aria-label="Issued credential"
                  readOnly
                  value={secret}
                  onFocus={(e) => e.target.select()}
                />
              )}
              <Button variant="outline" onClick={() => setSecret("")}>
                Done
              </Button>
            </div>
          ) : (
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                void submit({
                  op: "mint",
                  name: String(f.get("tokenName")),
                  peer: String(f.get("peer")),
                  purpose: f.get("purpose") === "membership" ? "membership" : "a2a",
                  expires: Math.floor(Date.now() / 1000) + Number(f.get("days")) * 86400,
                });
              }}
            >
              <Field name="tokenName" label="Name" />
              <Field name="peer" label="Installation ID" />
              <div className={grid}>
                <Field name="purpose" label="Purpose">
                  <option value="a2a">Direct A2A</option>
                  {data.issuer && <option value="membership">Team enrollment</option>}
                </Field>
                <Field name="days" label="Expires in">
                  {[30, 7, 90, 365].map((d) => (
                    <option key={d} value={d}>
                      {d} days
                    </option>
                  ))}
                </Field>
              </div>
              <Button type="submit" data-testid="team-mint">
                Generate credential
              </Button>
            </form>
          )}
        </Section>
      ) : (
        <>
          <Copy label="Installation ID" value={data.installation} />
          <p className="text-sm">
            Incoming access is off until you grant it. Create credentials in Settings → Security.
          </p>
          <Membership data={data} submit={submit} />
          <Section
            title="Team Assistant"
            id="assistant"
            help="An independent persistent Assistant with separate settings, memory and project knowledge. Remote turns use only granted data."
          >
            <TeamAgent />
          </Section>
          <Grants data={data} submit={submit} />
          <Connections data={data} submit={submit} />
        </>
      )}
      {notice && (
        <p role="status" className="break-words text-sm">
          {notice}
        </p>
      )}
    </fieldset>
  );
}
