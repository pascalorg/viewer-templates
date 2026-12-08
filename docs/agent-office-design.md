# Agent office: a Pascal viewer template for watching AI agents work

Consensus between Claude (Opus 5.5) and Antigravity (Gemini 4 Hydrogen, xhigh) after three rounds:
independent proposals, a cross-critique, then sign-off (its last three objections are folded in).
Status: design, nothing built.

## The one-line idea

A viewer that places your running AI agents inside a Pascal building. They sit at desks while they
work, show their tool calls on the desk screen, walk to your desk when they need you, rest on a
couch when idle, and the office goes dark when nothing runs. Live, from a recorded trace, or from
a built-in simulator. Works on any office project with no setup; a manager refines the mapping in
Customize.

## Principles we agreed on

1. **The viewer watches; agents don't drive it.** Agents never call "go sit on the couch". That
   would cost tokens, tie every agent tool to this viewer, and a static site can't receive calls
   anyway. Agent tools already emit what we need (Claude Code hooks and transcripts, Codex session
   logs, OpenTelemetry, ACP). A small bridge turns that into one event stream, and the viewer
   decides where each avatar goes.
2. **MCP is not the runtime path, and not the settings writer either.** Saving viewer settings
   needs a configure credential that only the browser gets from Pascal; an API key can't save
   them. AI-assisted setup goes through the viewer: **Copy setup prompt** (the building's inventory
   plus the settings schema), any agent answers with JSON, **Paste** loads it as a draft, the
   manager presses Save. A direct MCP write would need a new Pascal endpoint (see decision 6).
3. **Works on arrival.** The heuristics map any office in milliseconds. A visitor never lands on
   an empty "connect" card: the simulator or a demo replay is already playing.
4. **Generic.** Nothing names T3, Claude or any vendor in the logic. Roles are free strings, and
   zones pick workers by rules.

## What a visitor sees

**MVP**
- The office as Pascal's own viewer renders it, as in the `pascal` template: its materials,
  daylight, shadows and post-processing, walls up, the roof hidden. (Built first in the
  `home-assistant` template's Noir look, then dropped: the ghosted walls read as low quality.)
- **Floors**, as built (`view/FloorPicker.tsx`, `office/floors.ts`): one entry per level with
  something on it other than roofs, top first, and above them a roof view when the building has a
  roof (named after a level holding only the roof). A floor is Pascal's selected level with the
  levels above it hidden (`hideLevelsAboveSelection`, kept as shadow casters); roofs show only on
  the roof view. The office opens on the top floor under the roof. Agents, their labels, lamps,
  screens and arcs on a floor cut away hide with it; each entry counts the agents on its floor, and
  a picked agent on a floor cut away (or climbing to one) brings that floor into view.
- **Workers** as avatars: one rigged CC0 character (walk, sit, type, idle) tinted by vendor, under
  5 MB. Beyond ~30–40 visible workers, or when zoomed out, they fall back to instanced capsules.
- A worker that is working sits at its own desk. The desk screen (a throttled canvas texture,
  like `MediaEffect`) shows its last tool calls: an edit, `npm test`, a preview passing or
  failing. The desk lamp turns on.
- **Floating cards** (`PinTracker` with clustering into a "+n" pill): name, state and elapsed
  time, task title, branch. The full card shows on hover or focus.
- **Delegation**: an arc flies from parent to child. Short-lived subagents appear near their
  parent's room, not at the front door. Only a session that ends walks out the entrance.
- **Waiting on you**: the worker walks to the human desk and queues there, or shows a "!" if the
  office has no human desk. A badge counts what's waiting.
- **Idle**: after more than 15 s with no activity (so brief gaps between tool calls don't make
  workers bounce), the worker walks to a couch or armchair.
- **Night** (built; as built: 30 s with no event at all, or the visitor's pick in Settings, "Office
  lights": Auto, Day, Night. Night is Pascal's own `timeOfDay: 'night'`: its night sky, and the
  rooms' warm light. The recipes' own lights glow: rack LED strips flicker, desk status LEDs pulse,
  accent lines stay on. Up to four warm desk lamps, always mounted so nothing recompiles, light the
  agents still working.) The spec: 30 s with nothing running turns the office to night. Ceiling
  lights go off, server LEDs blink, and a single lamp stays on for a deep-work worker still running.
  Pascal's night keeps the rooms lit; dimming them further is left to Pascal's look.
- **Room caption**: "Second opinion · Gemini 4 Argon · 592 tasks", counted from task events.
- **Agent drawer**: click a worker to see its profile, current task, tool feed, and links to its
  parent and children.
- **Replay controls**: play/pause, 1x–20x, a scrubber, and "jump to peak".
- **Floors**: avatars, screens and cards on a hidden floor hide with it.

**Later:** human desk actions (approve, snooze, steer) back over the bridge, room heat maps,
sound, a per-host server room.

## Data in

### One schema, three kinds of thing

- **Worker**: one running session or thread, the thing that takes a seat.
- **Profile**: who it is: model, vendor, role (a free string with suggested values such as
  orchestrator, builder, reviewer, qa, research, infra, human), host and tags. It groups workers.
- **Task**: a unit of work with a lifecycle. Tasks are what's counted ("592 tasks", "97.5%
  finish").

```ts
type Profile = { model?: string; vendor?: string; role?: string; host?: string; tags?: string[] }
type Worker  = { id: string; name: string; profile: Profile; parentId?: string; status: 'idle'|'working'|'waiting_human'|'blocked'|'offline' }
type Tool    = { name: string; kind: 'read'|'edit'|'shell'|'browser'|'search'|'web'|'mcp'|'delegate'|'other'; summary?: string }

type OfficeEvent = { v: 1; ts: number; seq: number } & (
  | { type: 'snapshot'; workers: Worker[]; openTasks: Task[]; stats: Stats }  // on connect / seek; Stats = task counts by outcome, per profile and zone
  | { type: 'worker.upsert'; worker: Worker }
  | { type: 'worker.end'; workerId: string }
  | { type: 'task.start'; task: Task }                                  // Task = { id, workerId, startedAt, title?, branch?, parentTaskId?, async? }
  | { type: 'task.state'; taskId: string; state: 'working'|'tool'|'waiting_human'|'blocked'; tool?: Tool }
  | { type: 'task.end'; taskId: string; outcome: 'done'|'failed'|'cancelled' }
  | { type: 'delegate'; fromWorkerId: string; toWorkerId: string; taskId: string }
  | { type: 'handoff'; fromWorkerId: string; toWorkerId: string; artifact: 'plan'|'diff'|'report' }
  | { type: 'human.ping'; workerId: string; summary: string } )
```

### Sources (one `AgentSource` interface in the viewer)

| Source | Where it runs | Role |
| --- | --- | --- |
| **Simulator** | In the viewer, seeded | The default landing, demos and CI. It fills whatever office it's given. |
| **Replay** | An `.ndjson` file dropped on the page, or one served by the site | Shareable demos. The T3 office was made this way, from recorded telemetry. |
| **Bridge** | `npx` package the user runs, or a team relay | Live. It has adapters for Claude Code (hooks, or tailing the transcripts), Codex (session logs), Antigravity (ACP) and an OTel receiver. It serves **one stream**: a `snapshot`, then numbered deltas. (Built as Server-Sent Events, not a WebSocket: the stream only goes one way, the browser reconnects by itself, and Node needs no dependency for it.) |

- The bridge URL and any token stay in the tab (sessionStorage), as `home-assistant` does with
  its Home Assistant key. They never go in viewer settings, which anyone can read.
- The bridge redacts by default (paths, args, branch names optional) and **compacts** exported
  traces: it collapses rapid tool heartbeats so a 100 MB trace loads in a browser.

### Reachability (verified constraints)

- Pascal's own hosting (`*.pascal-viewer.app`) sends a header CSP that limits `connect-src` to
  Pascal, Supabase and the decoder CDNs (`listing/AGENTS.md`), so **a live bridge can't connect
  from Pascal's own hosting today**. Simulator and same-origin replay work there.
- Elsewhere (Vercel, Cloudflare), our meta CSP must name `ws://127.0.0.1:*` / `http://127.0.0.1:*`
  explicitly: `https: wss:` doesn't cover loopback. Chrome then asks the visitor for Local Network
  Access. Safari may block https → `127.0.0.1` entirely, so it needs a `wss://` relay or a local
  copy of the viewer.

## Mapping the building

Read the graph without three.js, extending `home-assistant/src/home/link/` (`scene.ts`,
`classify.ts`, `words.ts`) and `showcase`'s zone membership. Per-node `metadata` is stripped from
published graphs, so meaning comes from catalog words and geometry, and manager overrides go in
settings.

- **Slots** from items: **workstation** (a desk or table with the nearest chair within ~1.2 m;
  the seat faces the desk or monitor), **screen** (a monitor or laptop at that desk), **lamp**,
  **idle** (sofa, with capacity from its width; armchair; beanbag), **meeting** (a conference
  table), **infra** (rack, server, router), **human** desk, **entrance** (an exterior door).
- **Composite assets**: a desk with its chair and monitor modelled as one item has no chair node
  nearby. In that case the seat comes from `asset.dimensions`, and Customize has a per-slot
  `seatOffset` nudge.
- **Zones** are the rooms. Room names are matched against a word table (builders, review, deep
  work, lounge, server, desk…) to suggest a role, and each zone has a rule saying which workers
  sit there (role, model, vendor, host or tag, with globs). A one-room studio falls back to "any
  worker, any desk".
- **Seating**, in order: the manager's pin, then the worker's last seat, then a free desk in a
  matching zone, then any free desk, then standing near the zone.
- **Walking**: a 0.25 m grid per level, built from the slabs, minus the walls (door openings stay
  passable, and the door opens as a worker passes) and the item footprints padded by 0.35 m. A*
  finds the route and string-pulling smooths it. A fade covers places the grid can't reach.
- **Stairs**, as built (`office/stairs.ts`): a stair's walking line is Pascal's own
  (`resolveStairWalkingPaths`, the line its stair tool draws), turned onto the lower floor's plan;
  its footprint is out of bounds on both floors (the stair below, the hole above). A walk to
  another floor is a leg per floor, by the fewest stairs and then the nearest; the stair part of a
  leg carries the height, so agents climb and descend the steps. Someone re-routed on a stair
  finishes it first. A floor reached by stairs needs no outside door. A stair that starts outdoors
  (AI Agent HQ's flight along the south facade up to its roof terrace) makes the ground round the
  building walkable, 3 m out, so agents leave by a door and walk round to its foot. Each floor's
  height is its highest slab's top (the terrace deck is 0.22 m up). A pergola or a gazebo blocks
  only at its corner posts; sun loungers are seats. How an agent sits is measured from each seat's
  model (`view/agents/seatFit.ts`, on every layer Pascal draws on): the cushion's height front to
  back, and the backrest's face and lean. The hip goes where the torso's back meets the backrest,
  on the cushion there (the two settle in a few rounds), and the torso leans back with it; past
  0.4 rad the agent lies back, legs straight, head raised. The probe reaches 1.2 m either side of the
  spot: an L sectional's seats stand at its cushion's front edge, its backrest 0.8 m behind. A
  cushion running 0.38 m or more in front of the hip (a sofa, a chaise) takes the legs along it;
  a chair's (about 0.3 m) has them bend over its edge. No backrest: on the cushion at the spot. A spot inside its item whose nearest free cell
  is closed in (a row of loungers) is walked to from the nearest free cell that can be reached.
  Tested on AI Agent HQ with a copy of its floor upstairs and a straight flight between, and on
  the project's revision 4 with the terrace (`tests/office/moves.test.ts`), and in the browser.
- **Keeping apart**, as built: one walker behind another going the same way slows to a 0.5 m gap
  (a line through a door queues); two meeting head on keep to their right; anyone closer than
  0.55 m is eased apart. Only walkers on the floor move aside, never off the grid nor so that the
  straight walk to their next point would cut a corner, and not on their last metre (a spot can be
  next to someone else's). Over an hour's simulated day, two agents come within 0.3 m about
  3.5 times less often than before; what is left is mostly someone walking past a seated agent
  (chairs don't block the grid, and steering around a row of seated agents made it worse).
- **Fast replay**: walking runs up to six times faster in a fast replay; doors keep real time, and
  open as far ahead (and stay open as far behind) in time as at normal pace.
- **Doors**, as built: the office lists its doors (a bare opening has no leaf and is left out). A
  door opens when a walker's route crosses it within 1.7 m (so its 0.52 s swing is done before
  they arrive) and is wanted until they are 0.9 m past; the front door opens for someone coming in
  and for someone leaving. A door is open while anyone wants it, then 0.6 s more, so walkers in a
  line or meeting from both sides never have it shut on them. The choreography only says which
  doors are open (`openDoors`); the viewer swings them with Pascal's own door animation, not saved,
  leaves alone a door the project already has open, and shuts what it opened when it goes.
  Each swinging door's leaves where they stand open (`leavesOf` in `office/office.ts`: a hinged
  door's one leaf, a double or French door's two half leaves, at 90°, on the side it swings to,
  as Pascal's `door-system` builds them; checked against the viewer's own open leaves to within
  3 cm on every AI Agent HQ door) are in the walk grid, as thin as they are (0.17 m to an agent's
  middle, not a wall's padding), whether the door is open or shut. A walk along a wall goes round
  where the leaf will be, and one through the door from its hinge side comes in square, so the
  door never swings into anyone. Sliding, pocket, folding, barn and garage doors have no leaf.

**Settings** (`v: 1`, saved per project and viewer, public, at most 256 KB; ids that no longer
exist are dropped on read): opening camera and look, `zones: {id: {role, label, rule}}`,
`slots: {itemId: {kind | 'off', seatOffset?}}`, pinned seats, the human desk, night on idle, and
a default replay (a built-in preset id, a small compacted trace inline within the 256 KB, or a
CORS URL, which won't load on Pascal's hosting). Not saved: bridge URLs, tokens, live state.

Three ways to configure, one shape: **auto** on load → **Customize** (click a room to set its role
and rule, click an item to set its kind or turn it off, "Test" spawns simulated workers per rule)
→ **Copy prompt / Paste JSON** for an agent to do it.

## Render rules to keep

- Every new mesh (avatars, arcs, screens) stays single-sided: double-sided materials break
  Pascal's WebGPU MRT pass (see `glassMaterial` in `@pascal-app/viewer`).
- The template keeps the repo's rules: no editor package and no Next, the hosting limits, no
  secrets in `VITE_*`, the plugin allowlist, and `src/pascal/` identical to listing's.

## What the first prototype taught us (AI Agent HQ)

`agent-office/src/office/` (pure TS, no dependencies; `npm run test:office`, `npm run plan`) reads
the user's AI Agent HQ project (published revision 1) in about 15 ms:

- **Furniture made by an agent is `procedural-item`, not catalog `item`.** All 72 pieces are
  recipes: parts of primitive shapes whose size and position are expressions (`add`, `mul`, `sub`
  over parameters such as `width`, plus `index` for repeated parts). Each one also carries
  `classification: { category, functionTags }` (`desk`, `workstation`, `office-chair`,
  `server-rack`, `coffee-bar`…). The reader trusts those tags first and falls back to the word
  table on names; all 72 classify from tags.
- **Exact footprints and named pieces come from the recipe.** Evaluating it gives each item's
  extent, so the walk grid uses real footprints. Named shapes say more: a `keyboard` shape tells
  which side a desk is used from, and `screen` shapes locate the monitors that will show tool
  calls.
- **The office maps with no setup.** All 11 rooms get the right role from their names. The reader
  finds 10 work seats (including the two chairs at the hub island), 6 meeting seats, 6 lounge
  seats, 2 coffee spots, 3 rack spots, 8 play spots and the front door, and every spot is
  reachable through the doors.
- **The setup check pays off at once.** On 8 of the 9 desks the chair sits behind the monitors.
  The reader flags it, and Pascal's own viewer confirms it: the screens face the window. Turning
  those desks 180° clears every issue. Customize, or the agent that built the office, should
  show this list.
- **Plan coordinates are a level's own.** This building sits at (−12, 0, −8) in world space, and
  the renderer applies that offset (`buildingTransform`).

## The viewer prototype

`agent-office/` is now a viewer, forked from `home-assistant`'s shell (loading, Pascal client,
runtime, camera), drawn with Pascal's own render. It runs the simulator on AI Agent HQ, with:

- **Avatars** built from primitives: no assets to download, tinted by vendor. They walk with a
  leg swing, sit on the real chairs and sofas, type at desks, and raise a hand when they need you.
- **A ring and a card on each agent.** Overlapping cards fold into one.
- **Desk monitors** lit with a terminal ticker of the agent's tool calls, turned toward its seat.
  On this project's backwards desks, the ticker shows on the monitors' backs, facing the agent.
- **Delegation and handoff parcels** that fly between agents.
- **A team panel** with play/pause and 1×–60×.
- **A follow camera** that comes in over a seated agent's shoulder.
- **A details panel and a bottom caption** ("Deep work · Fable 5.2 · 2 tasks").
- **Replay of an NDJSON trace** with a scrubber. After a seek, everyone appears already in place.

Two seating rules changed in use: reviewers sit in the meeting room first, and overflow never
takes a desk in the lead's office.

Not built yet: browser tests.

## Customize, as built

- **Code:** it reuses the repo's shared viewer-settings code: `src/pascal` and `src/pascal-react`,
  copied from `listing`, which also brought the agent office's copy up to date. The panel is
  `src/view/Customize.tsx`; the schema is `src/settings.ts`.
- **Settings:** `rooms` sets a room's role and the worker roles seated there first. `items` sets an
  item's kind, or `off`, and `flip`, for a desk used from the side opposite its modelled keyboard.
  `readOffice(nodes, overrides)` applies them; the choreographer takes the seats. All 8 "seat
  behind desk" issues on AI Agent HQ clear with eight `flip`s, so nothing needs editing in the model.
- **Layout issues:** they live only in Customize now, each with a one-click fix.
- **AI setup:** **Copy setup prompt** and paste the JSON answer back as a draft. This is the
  agent-assisted setup from principle 2, without a Pascal write API.
- **Not built:** picking rooms and items by clicking them in 3D, the opening camera, and "Test"
  workers per rule.

## The live bridge

`agent-office/bridge/` (`npm run bridge`), with no dependencies beyond Node:

- **Adapters read what agents already record**, so nothing is installed in the agents:
  - Claude Code transcripts, subagents included, through their `.meta.json`.
  - Codex rollouts, including its newer `item_completed` records.
  - Antigravity's conversation databases (below).
- **Hooks are optional.** They add the two things transcripts don't record: permission prompts and
  a session closing.
- **Catch-up stays quiet.** A log is read from its last megabyte, and the worker is announced as it
  is now. Starting the bridge mid-day doesn't replay history into the counts.
- **Snapshots carry more.** Each worker comes with its time in status, its counts, its last tools
  and its question, so a viewer that connects late shows the same office.
- **Roles come from rules.** They match on host, folder, session name, subagent type and model.
  Defaults: sessions are builders; Explore and Plan subagents are research, reviewers are
  reviewers, the rest are helpers.
- **What a log shows is redacted by default:**
  - files show only their name;
  - commands show their description or program;
  - prompts show only their first line, with paths reduced to file names.
- **`--redact` hides the rest:** titles, branches, file names, commands and questions.
- **Access is limited:**
  - The bridge listens on loopback only and refuses a Host that isn't loopback.
  - It allows CORS for localhost, `*.pascal-viewer.app` and `--allow-origin` only.
  - Posts must be JSON, so another web page can't forge events.
- **Tested against the live machine.** This session's own agent, two Codex runs and two idle
  sessions appeared in the office. A background Explore subagent walked in beside its parent,
  worked in the research seats and walked out when it handed back.
- **Lessons from that run:**
  - A background subagent's log ends on its hand-back tool call, not on an end of turn. The bridge
    ends it on that call or when its meta says `finished`.
  - The meta's model is an alias ("haiku"); the replies' model id wins once seen.
- **Antigravity** (`bridge/antigravity.ts`) reads SQLite, not logs: a database per conversation in
  `~/.gemini/antigravity-cli/conversations` (the `agy` CLI) or `~/.gemini/antigravity` (the app).
  - **Steps:** 14 is a prompt, 15 a model turn, 132 a tool call. Each step's payload is a protobuf,
    read without a schema, holding the call id, the tool name and the JSON arguments.
  - **Step status:** 3 means done, 7 means waiting for approval, 8 means generating.
  - **Model:** named in `gen_metadata`.
  - **Who is here:** the summary database's `RUNNING`/`IDLE` turned out to be unreliable. A live run
    said `IDLE` with 0 steps. So presence comes from the conversation's lock file, which the `agy`
    process holds while it is open (one `lsof` call per poll), and activity comes from the database
    changing. When the lock is let go, the run is over and the agent walks out.
  - **Tested on a live `agy -p` run:** it walked in as "agent-office · Gemini 3.5 Flash Lite", with
    its `read_file` and `run_command` calls on the desk screen.
- **Still open:** the OpenTelemetry receiver, a team relay with a token, and reaching the bridge from
  Pascal's own hosting (its CSP doesn't allow loopback).

## Interface, as built

From the designer's draft (team panel, labels, inspector) and two Antigravity review passes (one on
the interface, one on the 3D characters), applied in `src/view/agents/`:

- `ui.ts`: the view's own state (status filter, search, the agent pointed at, label detail, room
  names), the four status groups and their colours (solid, ink, tint), and the vendor logos.
- `agents.css`: the draft's tokens (with a dark variant) and the labels' three levels of detail as
  a data attribute the frame loop sets, so a zoom never re-renders React.
- `AgentsScene.tsx`, `LabelTracker`: per frame, each label's level by camera distance (card under
  7 m, pill under 17 m, face beyond), a room's agents folded into one chip from afar, overlapping
  labels stacked on longer stems (sizes from a ResizeObserver, never read from layout in a frame),
  and the off-screen pointer for anyone who needs you.
- Layout: from 1024 px (`DOCKED`), the roster and the inspector are columns beside the canvas,
  not cards over it: the canvas has a quarter fewer pixels to draw (about 1100 of 1440 px wide),
  the opening view needs no offset for a covering panel, and the Customize tab moves clear of
  the inspector (`data-inspector` on the page root). The roster folds into a 64 px strip of faces.
  The bottom caption shows only on narrow screens, where the details float.
- From the interface pass: the speech tail on "needs you", the nameplate lip, quieter idle labels,
  hover linked between panel and office, rooms as shared landmarks, the monitor-like readout of
  last steps, the warm "Needs you" chip.
- From the character pass: hands, flush eyes, ears, cheeks, glasses, five hairstyles, height
  variety, body language per status with blinking, vendor outfits, and finishes per material.
  Left out: per-step progress bars (agents report no step counts).

## Build order

1. **`office/link` + `office/nav`** (pure TS, unit-tested on 2–3 real Pascal office graphs,
   including the user's): desk/chair/monitor pairing, facing, composite assets, A* through doors.
2. **Viewer**: fork `home-assistant`'s shell (Noir look, effects, pins, floor display) with
   `useViewerSettings`; one avatar; the simulator with 25 workers; replay with controls.
3. **Bridge**: Claude Code adapter first, since we can dogfood it, then Codex and OTel; measure the
   latency end to end; redaction and compaction.
4. **Customize + Copy prompt / Paste JSON.**

## Top risks

Facing conventions and missing dimensions in real catalog items, so avatars sit backwards or
inside desks. Gaps in the walk grid. Readability with 50+ workers. Bridge reachability (CSP,
Local Network Access, Safari). Leaking task titles or branches through a shared replay.

## Decisions that belong to the user

1. **Hosting**: deploy off Pascal (Vercel or Cloudflare) with a loopback CSP, or have Pascal widen
   `*.pascal-viewer.app`'s CSP (or add a relay) so a live bridge can connect from Pascal's own
   hosting?
2. **Default look**: decided: Pascal's own full-colour render, as in the `pascal` template (the
   Noir wireframe was tried and dropped).
3. **Landing**: the simulator on the project itself (recommended: it adapts to any building) or a
   fixed demo replay?
4. **Scale target first**: 2–10 workers with rich screens (recommended for the MVP), or 30–66 with
   clustering and LOD tuned first?
5. **MVP interactivity**: watch only (recommended), or human desk actions (approve, snooze) over
   the bridge from day one?
6. **Pascal API**: is an MCP or API-key path to write viewer settings worth adding on Pascal's
   side, or does Copy prompt / Paste JSON stay the only AI setup path?
