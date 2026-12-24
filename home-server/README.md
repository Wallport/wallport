# Wallport home server

The Wallport home server lets an AI assistant put live pages on the screens on your walls. It
is an MCP server that runs on your local network: displays connect to it with
a browser, you pair each one with a code read off its screen, and your
assistant publishes HTML pages to them.

Nothing leaves your network, and no cloud account is involved.

## Start the server

Requires Node 22 or later and, on Linux, glibc 2.39 or later (Debian 13, Ubuntu
24.04).

```bash
npm install
npm start
```

The server prints the address to open on a display and where the MCP bearer
token is stored.

## Add a display

1. On the display, open the address the server printed (it ends in
   `/display`), in a full-screen or kiosk browser. The server's plain address
   is a page for people: it says how to set a display up and add it. A display
   that still opens the plain address shows that page with a link to its
   display page; point it at `/display` instead.
2. The display shows a six-character pairing code.
3. Give your assistant the code, a name for the display, and how it is mounted
   (a rotation of 0, 90, 180 or 270 degrees).

### Add a display from your phone (optional)

With sign-in configured, an unpaired display also shows a code to scan. Scan it
with a phone, sign in, name the display and it is added; the same page lets you
turn the picture if the display is mounted sideways or upside down. The display
itself never signs in.

Sign-in works with any OpenID Connect provider. Register Wallport there as a
client with the redirect address `<public URL>/auth/callback`, then set:

| Variable | Meaning |
| --- | --- |
| `WALLPORT_PUBLIC_URL` | Where people reach Wallport, for example `https://wallport.example` |
| `WALLPORT_OIDC_ISSUER` | The provider's issuer, exactly as in its discovery document |
| `WALLPORT_OIDC_CLIENT_ID` | The client id |
| `WALLPORT_OIDC_CLIENT_SECRET` | The client secret; leave unset for a public client (PKCE is always used) |
| `WALLPORT_OIDC_GROUPS` | Optional. Comma-separated groups; only their members (the `groups` claim) may sign in |

Anyone who can sign in (and is in one of those groups, if set) can add displays
and, on the Displays page, see which are online, rename and turn them, choose
the page each shows and remove them, so limit who the provider lets in. Without these settings
Wallport behaves as before and displays are added through the assistant only.

## Connect an assistant

Wallport speaks MCP over HTTP at `http://<server>:7411/mcp` and requires the
bearer token in an `Authorization` header. Tools: `list_displays`,
`pair_display`, `configure_display`, `unpair_display`, `publish_page`,
`list_pages`, `get_page`, `delete_page`, `show_page`, `clear_display`,
`resume_schedule`; for schedules `set_schedule`, `list_schedules`,
`delete_schedule`, `cancel_request`; for apps `define_app`, `list_apps`,
`get_app`, `query_app`, `delete_app`; and for apps' background jobs `set_job`,
`list_jobs`, `get_job`, `run_job`, `delete_job`.

## What shows where

One place, the director, decides what every display shows. A page can be
shown by hand, for a while or until the display goes back to its schedule.
Schedules rotate pages (weighted, each for its dwell time) and open time
windows on chosen days, on displays named by id or by tag. Apps' background
jobs, JavaScript run on a cron schedule in a QuickJS sandbox, can ask for
displays; each display's schedule says which apps may interrupt it and how
urgently. See [docs/director.md](docs/director.md).

## What a page can do

A page is one self-contained HTML document. It runs in a sandbox with no
network access and cannot navigate away, open windows or read anything
belonging to the display.

A page can keep data and share it with other displays through an app. An app is
a GraphQL schema for `@neo4j/graphql` that the assistant defines with
`define_app`; Wallport generates the API and stores the app's data in its own
embedded Relate graph store, under `data/apps/`. A page published with
`app_id` calls `wallport.query(source, variables)` for queries and mutations
and `wallport.live(source, variables, callback)` for results that update
whenever the data changes, on any display. `wallport.display` is the `{ id,
name }` of the display the page is on. Calls travel through the display shell
and the server, so the page itself still has no network. See
[docs/apps.md](docs/apps.md) for how apps work and their limits.

## Page size at start-up

A page can start running before the browser has given its frame a size, so
`innerWidth` and `innerHeight` may read 0 at first (seen in Chrome 159). Lay
pages out with CSS, or measure again on the `resize` event.

## Status

Early. The server uses plain HTTP, which is why it is meant for a network you
trust. Keeping a screen awake and blocking system gestures is left to the
device's kiosk mode, or to the [Android app](../android/README.md).
