# The director, schedules and jobs

## One place decides what each display shows

`src/director/director.ts` is the only code that changes which page a display
shows. Every way of putting something on a wall goes through it:

| Source | Set by | Lasts |
| --- | --- | --- |
| **Request** | an app's background job asks for displays | 1 to 60 minutes, if the display's schedule allows it |
| **Shown by hand** | `show_page`, `publish_page` with `display_ids`, `clear_display`, or the Displays page | until `resume_schedule` (or "Back to the schedule"), or for `minutes` |
| **Window** | a schedule: a page on chosen days between two times | while the window is open |
| **Rotation** | a schedule: pages taking turns | always, when nothing above applies |
| **None** | | the idle screen |

The director works down this list and the first source that applies wins. If
several requests are open, the higher priority wins, then the newest. When a
request or a timed show ends, whatever is next on the list takes over. A page
shown by hand comes back after an app's interruption.

Each decision depends only on the clock and the stored state, so a restart
changes nothing on the walls. The director looks again every second, and also
whenever something changes. It changes a display only when its page actually
differs. The shell loads the new page behind the old one and swaps only once
it has loaded, so a turn never shows a blank screen (`npm run check:browser`
checks this).

`list_displays` (MCP) and the Displays page show, for each display, what is
on, why, until when, and what comes next.

The first time Wallport starts with a director, every display keeps the page
it already showed, as a page shown by hand.

## Schedules

A schedule applies to display ids and to tags. Tags are groups such as
`kitchen`, set with `configure_display`. A display named by id follows that
schedule rather than one that matches its tag. Among several matches, the
most recently saved schedule wins.

- **Rotation:** pages take turns, each for its dwell time (300 s by default;
  10 s to 24 h; a page can have its own). Weights from 1 to 10 make a page come
  up more often, spread out rather than bunched: weights 2, 1 and 1 give a, b,
  a, c, and the same page shows twice running only when the weights force it.
  `shuffle` gives a new order each cycle. Displays sharing a schedule show the
  same page at the same time (`in-step`), or are spread across the cycle
  (`staggered`). Saving a schedule starts its rotation again from the first
  page.
- **Windows:** a page on chosen days between two times, ahead of the
  rotation. A window that crosses midnight belongs to the day it starts.
- **Interrupts:** the apps whose requests may take these displays, each up
  to a priority (`ambient` < `nudge` < `urgent`). During quiet hours, only
  requests of at least `allow_only` get through.

Times are in the server's local time zone (set `TZ`).

## Requests

An app asks for screen time with `request({ tags, displays, page_id,
priority, minutes, reason })` from a job. Each display decides for itself:

- it refuses if it has no schedule, if its schedule doesn't allow the app,
  or allows it only below this priority, or during quiet hours;
- an app can show only its own pages. Without `page_id` it gets the app's
  most recently published page.

The job gets back the displays that granted the request and those that
refused it, each with the reason. An app may have at most 20 requests open at
once.

## Jobs

A job is JavaScript belonging to an app. It runs on a five-field cron
schedule (`0 19 * * *` is 7pm daily; `*/15 8-18 * * mon-fri` works too), or
by hand with `run_job`:

```js
export default async function (wallport) {
  const left = await wallport.query(`{ chores(where: { done: { eq: false } }) { title } }`);
  if (!left.data.chores.length) return "all done";
  return wallport.request({ tags: ["kitchen"], priority: "nudge", minutes: 15, reason: `${left.data.chores.length} chores left` });
}
```

`wallport` gives the job:

- `now` (in ms), `today` (as `YYYY-MM-DD`), `job` and `app`;
- `query(source, variables)`, which runs against the job's own app only;
- `request(...)`, described above;
- `log(...)`; `console.log` also works.

`run_job` and `get_job` show what a run returned, its logs and any error.
Wallport keeps each job's last 10 runs.

Runs missed while Wallport was stopped are skipped, not caught up. A job
never runs twice at once, and at most four jobs run together. Deleting an app
deletes its jobs and ends its requests.

### The sandbox

A job's code is untrusted. A Node worker thread or the `vm` module would
**not** contain it: code there can reach the file system, the network and the
admin token. So jobs run in QuickJS compiled to WebAssembly
(`quickjs-emscripten`), in `src/jobs/sandbox.ts`:

- **Nothing outside exists:** a job has no `require`, `import`, `process`,
  `fetch`, timers, file system or network. All it can reach is what Wallport
  hands it, over a bridge that carries only JSON.
- **A fresh runtime for every run.** Each run is capped at 250 ms of the
  job's own CPU time (a loop is interrupted mid-run), 32 MB of memory, 30 s
  in all including waiting on queries, and 50 `query`/`request` calls.
- **Cleanup that can't fail:** every QuickJS handle is tracked and freed on
  every path, including timeouts and calls still waiting for an answer. If
  the WebAssembly module ever fails to tear down, it is thrown away and a new
  one is loaded.
- **The code is checked before it is saved:** it must compile as a module
  and `export default` a function.

The job's own code runs on the main thread, which is why its CPU allowance is
small. Its queries run in the app's own worker, with the app's usual limits
([apps.md](apps.md)).

## Files

`data/director.json` holds schedules, pages shown by hand and open requests.
`data/jobs.json` holds jobs and their last runs. Both are written whole and
then renamed into place, like `registry.json`.
