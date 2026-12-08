# Agent office

A Pascal viewer that shows your AI agents at work inside a Pascal building. Agents sit at desks
while they work, show their tool calls on their monitors, raise a hand when they need you, rest
on the sofa or at the ping-pong table when idle, and walk out the front door when their session
ends. It works on any office project with no setup: the viewer reads the rooms, desks, chairs and
sofas from the scene graph and works out where agents sit and how they walk between rooms.

Status: prototype. The building mapping, the simulator, replay, the live bridge to Claude Code,
Codex and Antigravity, Customize, the 3D view, stairs and night mode work. See
[the design](../docs/agent-office-design.md).

```bash
npm install
npm run dev
# open http://localhost:5173/?project=<published project id>
```

## What you see

- **Layout**: from 1024 px wide, the team panel is docked on the left and the picked agent's
  details on the right, and the office draws only between them (fewer pixels each frame, and
  nothing hides behind a panel). Click the logo at the panel's top to fold it into a column of
  faces. Narrower screens float both panels over the office.
- **The team panel** (left): who is here, grouped by what they are doing (needs you, working,
  stuck, idle), with each agent's model, room, time and current step. Filter by status, search by
  name, model or task. Pointing at a row lights its agent in the office, and the other way round.
  Tasks done and the clock (or the live link) sit in the header.
- **A label over each agent**, as much as the distance allows: a face from afar, a pill (name,
  status, time, logo) nearer, a card up close or when picked (its question or task, its last
  steps, its branch). From afar, a room's agents fold into one chip ("Lounge · 3 idle") that flies
  the camera in. Labels that would overlap stack upward on longer stems. Someone who needs you
  talks (a speech tail) and, out of view, gets a pointer at the screen's edge. Settings, Agent
  labels: by zoom, always faces, or always names.
- **Click an agent** (or its row): the camera comes in over its shoulder and follows it; the
  details panel shows its question or task, branch and last steps. Escape lets it go.
- **Faces and logos**: each agent's face matches its avatar (skin, hair, hairstyle, glasses,
  cheeks), ringed in its status colour with the status as a badge; its eyes close when it rests
  and widen when it needs you. The vendor's logo sits next to the model's name and on the
  avatar's chest and back. Logo files and their credits: `src/view/agents/logos/` (replace them
  with the owners' brand-kit files before you ship).
- **The avatars**: five hairstyles, glasses for some, hands, a little height variety; they lean in
  to type and look over their screens, sit back with hands on the lap when idle, wave when they
  need you, slump when stuck, and blink. A vendor's agents dress alike: Claude's in a cream knit
  collar and cuffs, OpenAI's in headphones, Gemini's in light sleeves with four coloured dots at
  the collar. Each seat is measured from its own model (`src/view/agents/seatFit.ts`): rays
  dropped along the way the agent faces find the cushion, and rays thrown back from in front find
  the backrest and its slope. Agents sit on the cushion with their back against the backrest, and
  lie back on a lounger with their legs stretched out. Desk monitors light up on their real,
  toed-in faces.
- **Show rooms** names every room on every floor; click a name to fly there.

## Where the agents come from

| Source | How | Notes |
| --- | --- | --- |
| Simulator | The default | A made-up team (conductor, builders, deep work, reviewers, QA, ops). `?seed=<n>` plays another day. |
| Replay | **Replay a trace** in the panel | An NDJSON file, one event per line (`src/agents/events.ts`). Comes with a scrubber. |
| Bridge | `npm run bridge`, then **Connect** in the panel | Your real Claude Code, Codex and Antigravity agents, live. See below. |

The event format is in [`src/agents/events.ts`](src/agents/events.ts). A **worker** is one running
session (what takes a seat), its **profile** says who it is (model, vendor, role), and **tasks**
have a lifecycle (what gets counted).

## The live bridge

The bridge is a small program you run on the computer your agents run on. It reads what Claude
Code, Codex and Antigravity already record about their sessions, turns it into the office's events,
and serves them to the viewer. Nothing is installed in the agents and nothing leaves your computer.

```bash
npm run bridge
# then press Connect in the viewer's panel, or open it with ?bridge=http://127.0.0.1:4747
```

- **What it reads:** Claude Code sessions in `~/.claude/projects` (subagents too), Codex sessions
  in `~/.codex/sessions`, and Antigravity conversations in `~/.gemini/antigravity-cli` (the `agy`
  CLI) and `~/.gemini/antigravity` (the app). Sessions active in the last 20 minutes are shown
  (`--since`); a session silent for 20 minutes walks out (`--idle-end`), and comes back when it
  works again. One-shot runs (`codex exec`, `agy -p`) walk out as soon as they finish.
- **Antigravity** stores conversations in SQLite, which the bridge opens read-only with Node's
  built-in `node:sqlite` (Node 22.5 or later). A conversation is here while its `agy` process holds
  its presence lock (checked with `lsof`); it waits for you while a tool waits for approval.
- **What each agent shows:** the session's name and model; its task (the first line of your
  prompt) and branch; its tool calls on the desk screen (a file's name, a command's description or
  program, never its arguments); a raised hand when it asks you a question or has a plan for you.
  A subagent spawns beside the session that started it, sits by its type (Explore → research,
  reviewers → the meeting room, others → helper), and walks out when it hands its result back.
  A session whose name or prompt says "review" sits with the reviewers.
- **Permission prompts:** transcripts don't record them. `npm run bridge -- --hooks` prints a few
  Claude Code hooks to add to `~/.claude/settings.json`; with them, an agent waiting for your
  permission raises its hand too, and a closed session leaves at once.
- **Private:** `--redact` leaves out task titles, branches, file names, commands and questions.
  The bridge listens on 127.0.0.1 only; only pages from localhost, `*.pascal-viewer.app` or an
  `--allow-origin` can read it, and only JSON posts are accepted.
- **Roles:** by default every session is a builder. An `agent-bridge.json` beside where you run it
  (or `--config`) can say otherwise; the first rule that matches wins:

  ```json
  { "roles": [
      { "match": { "folder": "infra-*" }, "role": "infra" },
      { "match": { "host": "codex" }, "role": "reviewer" },
      { "match": { "title": "*plan*" }, "role": "orchestrator" }
  ] }
  ```

  A rule can match `host` (`claude-code`, `codex`, `antigravity`), `folder` (the project folder's name), `title`
  (the session's name), `agentType` (a subagent's type), `model` and `subagent` (true or false).
- **Other agents:** anything can `POST` events to `http://127.0.0.1:4747/events` as JSON (one
  event or an array, in the format of `src/agents/events.ts`, without `v` and `seq`).
- **Record a day:** `--record day.ndjson` also writes every event to a file you can replay.
- **Where it connects from:** the viewer running locally (`npm run dev`) or hosted anywhere whose
  Content-Security-Policy allows `http://127.0.0.1:*` (this template's build does). Pascal's own
  hosting (`*.pascal-viewer.app`) doesn't allow loopback yet, so the bridge can't be reached from
  there. Chrome asks once for permission to reach your computer.

## Customize

A project's managers correct what the office got wrong, for every visitor, in the **Customize**
tab on the right edge (Pascal shows it to managers only; see the repo README's Viewer settings).
Changes show in the office at once as a draft; Save makes them what visitors get.

- **Layout issues**: what the office reader found wrong in the building, each with a fix. A seat
  behind its desk: use the desk from the chair's side (the keyboard was modelled on the far side),
  or turn the seat off. A spot no walk reaches: turn it off.
- **Rooms**: what each room is for (the guess is shown as "Auto"), and which worker roles sit there
  first (say, Reviewers in the War Room).
- **Furniture**: what each item is (a desk, a sofa…), or off: nobody sits or stands there, but
  agents still walk around it.
- **Set up with an agent**: **Copy setup prompt** gives any coding agent the building (rooms,
  furniture, issues, ids) and the settings' shape; paste its JSON answer back and it loads as a
  draft to check and save.

The settings are `{ v: 1, rooms: { [roomId]: { role?, seats? } }, items: { [itemId]: { kind?, flip? } } }`
(`src/settings.ts`). They are public with the project: never put anything secret in them.

To work on the panel without a Pascal manager sign-in, open the dev server with `?customize`: the
same panel, saved in this browser only. A built viewer never has this preview.

## Where agents sit

`src/office/` reads the scene graph (no three.js): rooms and what they are for (from their names,
then their contents), furniture (from a procedural item's recipe tags, else its names), and
**spots**: a seat at every chair that faces a desk or table, sofa and armchair seats, standing
places at the coffee machine, server racks and gym equipment, and the front door. It builds a
walk grid per level from the floor, walls (open at doors) and furniture footprints, and lists the
doors. Doors swing open as agents come to them and shut behind them; one stays open while anyone
is about to pass or has just passed, so several agents close together go through it in one opening.
Walks keep clear of where each door's leaf stands open, even while it is shut, so a door opening
for someone never swings into an agent walking along its wall (nor into the one going through).
Stairs (`src/office/stairs.ts`) join the floors: agents climb Pascal's own walking line of each
stair, and a walk to another floor goes by the fewest stairs. A stair that starts outdoors (up to
a roof terrace) makes the ground round the building walkable, so agents leave by a door to reach it. Agents keep out of each other's way:
one behind another queues, two meeting keep to their right, and anyone too close steps aside.

The building draws as Pascal's own viewer draws it (the `pascal` template's render: materials,
daylight, shadows and post-processing), with the roof hidden so the rooms show from above.
**Floors**: a picker over the bottom right (`src/view/FloorPicker.tsx`) shows the office on one
floor, with the floors above it cut away as Pascal's own viewer does (the selected level, and
`hideLevelsAboveSelection`); the roof view puts the roof back on. Each floor says how many agents
are on it, agents on a floor cut away hide with it, and a picked agent on one brings its floor into
view. It opens on the top floor under the roof, and shows only when there are two floors to pick.

**Night**: after 30 seconds with no event (or from Settings, "Office lights"), Pascal's own night
falls (its night sky, the rooms' warm light), the racks' LEDs blink, desks' status lights glow, and
an agent still at work keeps a desk lamp.

`src/agents/choreo.ts` seats workers by role (`DEFAULT_RULES`): the orchestrator in the lead's
office, builders in work rooms, research in the lab, reviewers in the meeting room, infra in the
server room. A worker keeps its desk while it is here. After 15 seconds with nothing to do it goes
to rest.

```bash
npm run test:office   # the office reader, the simulator, the choreography and the bridge (no browser)
npm run plan          # draws what the reader found as office-plan.svg
```

## Scripts

`dev`, `build`, `typecheck`, `check` (hosting limits and package boundary) and `deploy:dry` work as
in the other templates; see [home-assistant's README](../home-assistant/README.md), which this
viewer's shell comes from.
