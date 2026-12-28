# Scratchpads

A scratchpad is a working file a human and agents keep and revisit: a plan, a design
note, a diagram, an interactive page. The human opens it at the deep link that
`pad_create` returns (`/scratchpad/<id>`, under Library) and can edit it there.
Use the KB for cited, durable knowledge; memory for short facts; tasks for tracked
work. A pad is for thinking, showing and iterating with the human.

## Collaborate through a pad

A pad is a shared surface: the human edits it in the dashboard while agents read and
write it through MCP/CLI, and every save is a new revision attributed to its author.

1. **Agent drafts, human shapes.** Draft the plan, design or diagram as a pad, send
   the link and ask for edits in place instead of a long chat reply. The human
   rewrites sections, ticks checklist items, drags diagram boxes or answers inline.
2. **Re-read before you continue.** When the human says they changed it (or before
   acting on it later), `pad_get` it and treat their edits as the decision: removed
   steps are out of scope, rewritten text is the new requirement. Say what you took
   from their change.
3. **Write back without clobbering.** Update with `if_revision`; on a conflict, re-read
   and merge. Keep the human's wording where they edited; change your own sections.
4. **Mark open questions in the pad.** Use a `## Open questions` list or `- [ ]`
   items addressed to the human; when they answer in the pad, fold the answer into
   the plan and remove the question.
5. **Hand over between agents and sessions.** Pads outlive the session. Link a
   handoff, task or session event to the pad id; the next agent finds it with
   `pad_list({session:"current"})`, `pad_list({project, q})` or the id, and continues
   from the latest revision rather than a stale local copy.
6. **Show, then decide.** For choices that are easier to see than describe (UI
   options, data shape, chart of results), make an `html` or `diagram` pad and ask
   the human to pick. For live ORC data, ask them to "Render with ORC access" after
   they have looked at the page.

Approval in a pad is the human's edit or explicit reply, not the absence of changes.
When a pad settles a durable decision, record it where it belongs (task, KB, memory)
and link back to the pad.

## Choose the kind

| Need | Kind | Content |
| --- | --- | --- |
| Plan, spec, RCA, review notes, checklist, flow/sequence diagram | `doc` | Markdown; ```` ```mermaid ```` blocks render as diagrams |
| Freeform architecture sketch, whiteboard the human will rearrange | `diagram` | `.excalidraw` JSON |
| Interactive page: chart, calculator, prototype, dashboard, board | `html` | One standalone HTML document |

Prefer `doc` with mermaid when the diagram follows from structure (flows, states,
sequences, ER). Use `diagram` when layout matters or the human will draw on it.

## Create, read, update

- MCP: `pad_create({kind, title, content?, project?, tags?, ttl?})` → id, revision, link.
  Give the human the link. Pads link to the current agent session by default
  (`link_session:false` to skip); `project` is optional. `ttl` (`1h`, `7d`, `4w`)
  or `expires_at` makes the pad temporary; pass one for most working pads.
- `pad_list({project?, session:"current", kind?, q?, expiry?, pinned?})` finds pads;
  `expiry:"expiring"` is due within two days, `expiry:"expired"` is archived.
  `pad_get({id})` returns the header then the raw file, including any expiry.
- For [live webchat visuals](html-kit.md#live-visuals-in-webchat), reuse a JSON doc
  tagged `chat-data`. Call `pad_update({id, patch:{activeStage:"Test"}, if_revision})`
  at milestones. Only include top-level fields that changed.
- `pad_update({id, content, if_revision})` replaces the whole file. Always pass the
  revision from your last `pad_get`: the human may have edited it. On a mismatch,
  re-read, merge their change and retry; never drop their edit.
- Large content: create empty, then `pad_update({id, via:"url", if_revision})` and
  `curl -T file <upload_url>`; read with `pad_get({id, via:"url"})`. The upload URL
  only replaces content: change title, tags or project in a separate `pad_update`.
  A stale `if_revision` is refused when minting, and an upload after someone else's
  save is refused with 409.
- CLI: `orc pad ls|show|new <kind> <title> -f file|pull <id> [file]|push <id> <file> -r <rev>|rm`.
  `pull` then `push -r` is the safe edit loop for a local file.
- Deleting is permanent; delete only pads you created or were told to remove.

## Lifetime and cleanup

There is no implicit default: a pad without a `ttl` or `expires_at` lives until it is
deleted. In practice most pads are temporary working surfaces, so create them with a
`ttl` (`1h`, `1d`, `7d`) and omit it only for a living plan, a design note the human
will keep, or a human-owned pad. `pad_update({id, ttl:null})` clears
it, `ttl:"7d"` restarts it, `pinned:true` exempts the pad, and `keep_alive:true` slides
the expiry forward on every edit.

When an expiry is due ORC archives the pad (still readable, with a `delete_after`
deadline) and purges it after a default 7-day grace period. Restoring cancels both
and makes the pad permanent. A pinned pad, or a pad whose id appears in another pad,
a task body, a comment, a knowledge-base document or a memory, is not archived: its
expiry is cleared and `pad_get` / `pad_list` show **expiry skipped** with the reason.
`pad_list` returns `expires_at`, so an agent can clean up or extend its own pads.

Quick check: create with `ttl:"1h"`, then `pad_list({expiry:"expiring"})` includes it.

## Plans and docs (`doc`)

Write normal Markdown: headings, task lists (`- [ ]`), tables, code. For a living
plan, keep a short "Status" section at the top and append a dated log rather than
rewriting history. Diagrams:

````markdown
```mermaid
flowchart LR
  A[Request] --> B{Cached?}
  B -- yes --> C[Return]
  B -- no --> D[Fetch] --> C
```
````

Keep each mermaid block small and valid; one broken block shows an error in place.

## Diagrams (`diagram`)

Content is an Excalidraw file. Omit content for an empty canvas the human draws on.
A minimal file:

```json
{"type":"excalidraw","version":2,"elements":[
  {"id":"api","type":"rectangle","x":0,"y":0,"width":160,"height":60},
  {"id":"api-label","type":"text","x":20,"y":20,"text":"API","fontSize":20,
   "containerId":"api"}
],"appState":{}}
```

Give elements stable ids so later updates can change them in place. Read the current
file before editing; the human may have moved things. Image export (PNG/SVG) is a
human action in the UI.

## Interactive pages (`html`)

The page is one HTML document. ORC injects the look-and-feel kit (theme tokens,
component tags and classes) into every render, so use `<orc-card>`, `<orc-stat>`,
`<orc-tabs>` and other kit components or `orc-*` classes without a custom
`<style>` — see [HTML kit](html-kit.md). Custom CSS/JS you inline still applies; keep it
small. Libraries from a CDN need a pinned version with `integrity` + `crossorigin` and
load only in the editor preview (chat artifacts run a blocking CSP).

**Without ORC access (default).** The page runs in a sandboxed frame with an opaque
origin: scripts, forms, popups and alerts work, but it cannot read ORC's storage, use the
dashboard's credentials or navigate the dashboard. Embed the data it needs in the
page (a JSON `<script>` block or a JS constant). This is right for charts of data you
already have, prototypes and calculators.

**With ORC access.** Only the human can grant it, per view, with "Render with ORC
access". The page stays in the sandbox and gets `window.orc.fetch(path, init)`; the
dashboard makes each call as that human and does not hand the page the API secret
(`path` is an API path starting with `/`, e.g. `/tasks?limit=100`; paths that leave
the API are refused; `init` takes `method`,
`headers` and a string/Blob/ArrayBuffer `body`; it returns a fetch `Response`). Access
ends when they go back to the sandbox, leave, discard to another author's version,
or anyone else edits the pad. Links the page navigates to do not get access. Write the
page so it works both ways:

```html
<script>
const live = Boolean(window.orc);
async function loadTasks() {
  if (!live) return SAMPLE_TASKS; // still useful in the sandbox
  const res = await orc.fetch("/tasks?limit=100");
  if (!res.ok) throw new Error(`ORC API ${res.status}`);
  return (await res.json()).tasks;
}
</script>
```

To run a job from a button and show what it returns, trigger it with `sync=true`: the
call waits for the run (up to `wait_secs`, default and max 240) and answers 200 with
`status`, `exit_code`, `stdout`, `stderr` and `result`, the job's stdout parsed as JSON
(null when it is not JSON). Have the job print one JSON document as its last and only
stdout. A 202 means it is still running: poll `/jobs/{id}/runs` for that `run_id`.

```js
button.onclick = async () => {
  status.textContent = "running…";
  const res = await orc.fetch(`/jobs/${JOB_ID}/trigger?sync=true`, { method: "POST" });
  const run = await res.json();
  if (res.status === 202) return void (status.textContent = `still running (${run.run_id})`);
  if (!res.ok) return void (status.textContent = `ORC API ${res.status}`);
  status.textContent = run.status;
  render(run.result ?? run.stdout); // build nodes with textContent, not innerHTML
};
```

Show which mode the page is in and tell the human that live data needs "Render with
ORC access". Check routes and limits in the OpenAPI spec (`/openapi.json`) rather than
guessing. Writes (`POST`/`PATCH`) act as the human: make each one an explicit user
action in the page, never a side effect of loading. Never put secrets or tokens in a
pad, and never ask the human to grant access to a page they have not looked at.
