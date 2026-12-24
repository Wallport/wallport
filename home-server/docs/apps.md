# Apps

An app gives pages data that persists, and that every display showing those
pages shares. The assistant defines an app as a GraphQL schema. Wallport
generates its API with `@neo4j/graphql` and stores its data in an embedded
Relate graph store.

## How the pieces fit

```
page (sandboxed, no network)
  │  wallport.query / wallport.live         postMessage
display shell
  │  { type: "app", ref, pageId, query }    display WebSocket
server ── only the page assigned to this display, only its app
  │
app host ── one worker thread per app
  │
worker: @neo4j/graphql schema + its own Relate store (data/apps/<id>)
```

- **MCP:**
  - `define_app` creates an app, or changes its schema with `app_id`. Data
    already stored stays when the schema changes.
  - `get_app` returns the generated schema, `query_app` runs a query or
    mutation, `list_apps` lists apps, and `delete_app` removes an app and its
    data.
  - `publish_page` takes `app_id`.
- **In a page:**
  - `wallport.query(source, variables)` returns a Promise of the data. It also
    carries mutations.
  - `wallport.live(source, variables, function (data, errors) {})` calls back
    now and after every change that may affect it, from any display or tool.
    It returns a function that stops it.
  - `wallport.display` is `{ id, name }` for the display the page is on.
- **The shell** takes calls only from its own page frames. It tags each call
  with the page it came from, and sends live queries again after it reconnects.
  A page's live queries stop when another page replaces it.

## Live queries without a change feed

`@neo4j/graphql`'s subscriptions need Neo4j's change data capture, an
Enterprise feature that Relate does not have. Apps don't need it. Wallport is
the only writer to each store, so after every mutation it knows something
changed:

- **Shared runs:** identical live queries on an app, such as the same page on
  several displays, share one run.
- **Narrow reruns:** each run records the node labels its generated Cypher
  touched. A mutation reruns only the live queries that read one of the labels
  it touched. Any query or mutation using a field backed by the schema's own
  `@cypher` counts as touching everything.
- **Only changes are pushed:** a rerun's result is sent only if it differs from
  the last one. Changes that arrive during a rerun fold into one more.

## Isolation and limits

| What | Limit |
| --- | --- |
| Data | Each app has its own store in its own worker. `@cypher` is allowed: it can only reach its own app's store. |
| Files and network | Relate refuses `LOAD CSV` from local files and from remote addresses. A test guards this. |
| Time | Relate cancels a statement after 5 s and rolls it back; the app carries on. |
| Runaway JavaScript | The worker is ended 2 s after the time limit (backstop below). |
| Memory | 128 MB of JavaScript heap per worker. |
| Query shape | At most 10 levels deep and 400 fields; at most 5000 tokens. |
| Rows | Each list returns at most 1000 rows unless the schema sets its own `@limit`. |
| Result | At most 512 KB is sent. |
| Per display | 30 app calls a second after a burst of 60; 8 queries in flight; 20 live queries. |
| Per app | 200 different live queries. |
| Idle | A worker with no queries and no live queries for 10 minutes stops, and starts again when needed. |

**The backstop's cost:** ending a worker in the middle of a write leaves an
on-disk store's writer lock held until Wallport restarts, because the lock
belongs to the process, not the thread. Relate's statement timeout handles slow
Cypher without that cost. The backstop is only for work Relate cannot see.

## What a schema cannot use

Relate lacks the two APOC calls `@neo4j/graphql` emits for some features, so
`define_app` refuses them and says why:

- **`@authorization` and `@authentication`:** Wallport decides who reaches an
  app instead.
- **`DateTime` and the other temporal types:** store times as an `Int` of
  milliseconds or an ISO `String`.

The library also reserves some names (`Node`, for Relay); its own refusals come
back with their text.

## Timing

M-series Mac, in-memory store, from the spike:

| Step | Time |
| --- | --- |
| Defining an app | 0.8 s |
| A worker's first query | 0.5 s |
| A write, after that | 0.7 ms |
| Reading 50 nodes | 1.0 ms |

## Tested

`npm test` and `npm run check:browser`. The browser check includes two real
displays sharing an app page. Covered:

- isolation, including `@cypher` `MATCH (n)`;
- the file and network guard;
- the statement timeout and rollback, on disk;
- the depth, field, size and row limits;
- shared and narrowed reruns;
- `delete_app`;
- idle shutdown;
- the per-display rate limit;
- `wallport.display`, including escaping;
- refusals for a page without an app, or not on the display.

## Not yet

- A JSON-document tier for apps that don't need a schema.
- A relay between the displays showing a page, and direct links between
  displays, for fast games.
- Apps on the Displays page for people. Today apps are managed through MCP
  only.
- A way to export or back up an app's data apart from the `data/` folder.
