# Wallport

An open source project to turn any screen with a browser into a display people
run from their own device. `docs/mission.md` says where it is going. The
maker (AI-written apps) is not built yet. `rooms/` links screens and phones
directly to each other (`rooms/README.md`). `home-server/` is a separate MCP
server that pairs displays on the local network and shows pages on them.
`android/` wraps its display page.

Nothing here may depend on one hosted service. Rooms meet through a list of
public relays that anyone can change, and any one of them is enough. This repository is public: never
commit tokens, signing keys, or the hostnames and addresses of a real network.
Credit any code copied from another project.

## Run and check

- From `home-server/`: `npm start` runs the server on port 7411 (`WALLPORT_PORT`, `WALLPORT_HOST`,
  `WALLPORT_DATA`). State lives in `data/`; the MCP bearer token is in
  `data/admin-token` (or `WALLPORT_TOKEN`). Never print or commit it.
- `npm run typecheck` and `npm test` (unit and end-to-end over real HTTP,
  WebSocket and MCP) must pass before any change is called done.
- `npm run check:browser` drives the display shell in headless Chrome
  (`CHROME=` picks another browser). Run it for any change to `public/`, the
  page sandbox or the display protocol. The Claude app's preview pane blocks
  requests from sandboxed frames, so pages never load there; use this instead.
- From `rooms/`: `npm start` (port 7412), and the same three checks. Its
  `check:browser` runs a whole room over real WebRTC.
- `npx tsx scripts/mcp-call.ts <tool> '<json>'` calls one MCP tool by hand.

## Layout

- `rooms/public/`: rooms, as plain scripts with no build step. `mesh.js` is one
  device's part in a room, `relays.js` finds other devices through Nostr relays,
  `net.js` makes the direct links, `stage.js` and `frame.html` are the app
  sandbox, `phone.js` the owner's phone. It must keep working from a plain file
  host, in any folder: relative links, and no server code.
- `rooms/src/server.ts`: serves those pages, with a small relay for offline use and tests.
- `rooms/src/agent.ts`: a coding agent as a member of a room, running the pages' own scripts in
  Node. `rooms/src/agent-mcp.ts` is its MCP tools, started by `rooms/agent.mjs`. Nothing may
  print to stdout there but MCP.
- `home-server/src/server.ts`: HTTP, display WebSocket, page rendering, security headers.
- `home-server/src/registry.ts`: displays, pairing codes and pages (one JSON file).
- `home-server/src/mcp.ts`: the MCP tools and the instructions an AI client is given.
- `home-server/public/`: the display shell. Plain ES5-style JavaScript with no build
  step, because wall-mounted devices often run old browsers.
- `home-server/src/data/`: `@neo4j/graphql` on Relate (`@relate/relate`): the adapter
  that lets the library run on an embedded store.
- `home-server/src/apps/`: apps (home-server/docs/apps.md). Each app runs in its own worker thread
  with its own Relate store; pages reach it through the shell.
- `home-server/src/director/`: the director, which alone decides what each display shows:
  app requests, pages shown by hand, schedules (home-server/docs/director.md).
- `home-server/src/jobs/`: apps' background jobs: cron, and the QuickJS sandbox they run in.

## Rules that are easy to break

- In rooms, relays only introduce devices. Never send app data or anything
  unsealed through them, never let them vouch for a key, and make tries at an
  absent device rarer over time, because the relays are other people's.
- In rooms, only a record signed by the owner's phone changes who is in. What
  runs changes only by that record, or by a choice signed with an agent's key
  that the record names. App code runs only in the inner frame of `rooms/public/frame.html`.
- A page is untrusted code. It is served only through a single-use
  `/render/<ticket>` address with the `PAGE_CSP` header (opaque origin, no
  network). Do not loosen that policy or add another way to reach page HTML.
- The shell must never show a blank or half-loaded screen, and a display must
  keep its last page when the server is unreachable.
- Execute GraphQL schemas with `graphql` from `src/data/graphql-cjs.ts`, never
  from the `graphql` package directly: the ESM copy rejects schemas built by
  `@neo4j/graphql`.
- On Relate, `@authorization` rules and `DateTime` fields do not work (they
  need APOC). Enforce access in Wallport and store times as text or numbers.
- A page reaches its app only through the shell and the display socket, and
  only while it is the page assigned to that display. Never give pages another
  way to an app, and never run an app's GraphQL on the main thread.
- Bound app work with Relate's statement timeout. Ending a worker thread is a
  last resort: it leaves an on-disk store's writer lock held until the
  process restarts.
- Only the director changes what a display shows (`registry.assign`). Show,
  clear and publish-to-display paths call the director; never set a
  display's page anywhere else.
- A job's code is untrusted. Run it only in the QuickJS sandbox
  (`src/jobs/sandbox.ts`), never with `vm`, `eval` or a worker thread, and
  never hand it more than JSON in and out. Free every QuickJS handle on every
  path: a leaked one aborts the WebAssembly module.
- The Docker image needs a glibc 2.39+ base (Debian 13) for
  Relate's Linux library.
