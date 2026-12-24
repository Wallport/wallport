/**
 * The MCP tools an AI uses to pair displays and put pages on them.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { AppError, AppSchemaError, type AppHost, type App } from "./apps/apps.js";
import type { Director, Plan, Schedule } from "./director/director.js";
import { describeDays, parseDays, PRIORITIES } from "./director/rules.js";
import type { Job, JobHost, JobRun } from "./jobs/jobs.js";
import { Registry, RegistryError, type Display, type Page, type Rotation } from "./registry.js";

export interface DisplayStatus {
  online: boolean;
  /** What the display says is on its screen right now. */
  showing: { pageId: string; version: number } | null;
}

export interface McpDeps {
  registry: Registry;
  apps: AppHost;
  director: Director;
  jobs: JobHost;
  status(displayId: string): DisplayStatus;
}

const rotation = z
  .union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)])
  .describe("Degrees clockwise to rotate the picture so it reads the right way up. Use 180 for a device mounted upside down.");

const INSTRUCTIONS = `Wallport shows pages on wall-mounted displays on the local network.

To add a display: the person opens the Wallport address followed by /display in the display's browser, reads the pairing code off the screen and tells you; call pair_display with it.

To show something: call list_displays for each display's page size, write one self-contained HTML document sized for that display, then call publish_page with display_ids to store it and put it on those displays in one step. Publishing again with the same page_id updates every display showing it. show_page puts a page that is already stored on another display.

Pages run sandboxed with no network access: inline all CSS and JavaScript, embed images as data: URIs, and do not link to external files, fonts or APIs. Nobody can scroll, zoom or type on a wall display, so fit everything on one screen at a size readable from across a room.

What a display shows is decided in one place, in this order: an app's request that the display's schedule lets through, then a page shown by hand (show_page, publish_page with display_ids, clear_display), then the display's schedule (an open time window, else its rotation), else the idle screen. list_displays says for each display what it shows, why, and what comes next. A page shown by hand stays until resume_schedule unless you pass minutes, so for a short show (a timer, a reminder) pass minutes. set_schedule gives displays a rotation (pages taking turns in a fixed, weighted order, each for its dwell time), time windows (a page on chosen days between two times) and the apps allowed to interrupt them, up to a priority (ambient, nudge, urgent), with optional quiet hours. Schedules can name displays or tags; configure_display sets a display's tags, such as "kitchen".

An app can have background jobs (set_job): JavaScript run on a five-field cron schedule in the server's local time, or by hand with run_job, inside a sandbox with no network, files or timers, a small CPU and memory budget and at most 30 s per run. A job is a module that does export default async function (wallport) { ... }. wallport has now (ms), today ("YYYY-MM-DD"), job, app, query(source, variables), which runs GraphQL against the job's own app and resolves to { data, errors }, request({ tags, displays, page_id, priority, minutes, reason }), which asks displays to show one of the app's pages and resolves to which displays granted it and which refused and why, and log(...) (console.log also works). A job never takes a screen: displays without a schedule allowing the app refuse. run_job returns the result, the logs and any error; try a job with run_job before relying on its schedule.

A page that needs to keep data, or share it with other displays, uses an app. define_app takes a GraphQL schema for @neo4j/graphql (types marked @node; @relationship, @id, @default and @cypher work; DateTime and other temporal types, @authorization and @authentication do not) and returns the generated queries and mutations; get_app returns the full generated schema. Publish the page with app_id. In the page, call wallport.query(source, variables), which returns a Promise of the data and is also used for mutations, and wallport.live(source, variables, function (data, errors) {...}), which calls back now and after every change any display or tool makes to the app, and returns a function that stops it. Every display showing a page of the app sees the same data, and it survives restarts. query_app runs a query or mutation from here, for example to add starting data. A query may nest at most 10 levels and select at most 400 fields, and its result is capped at 512 KB, so use limit and ask only for the fields the page draws. wallport.display gives the page { id, name } of the display it is on, for example to tell players apart.`;

export function describeDisplay(display: Display, status: DisplayStatus, registry: Registry) {
  const turned = display.rotation === 90 || display.rotation === 270;
  const page = display.pageId ? registry.getPage(display.pageId) : undefined;
  return {
    id: display.id,
    name: display.name,
    paired: display.paired,
    online: status.online,
    rotation: display.rotation,
    // The size a page gets, after rotation, in CSS pixels.
    page_size: display.viewport
      ? {
          width: turned ? display.viewport.height : display.viewport.width,
          height: turned ? display.viewport.width : display.viewport.height,
          pixel_ratio: display.viewport.dpr,
        }
      : null,
    assigned_page: page ? { id: page.id, name: page.name, version: page.version } : null,
    showing: status.showing,
    user_agent: display.userAgent,
    last_seen: new Date(display.lastSeen).toISOString(),
  };
}

function describePlan(plan: Plan, registry: Registry) {
  const name = (pageId: string | null) => (pageId ? (registry.getPage(pageId)?.name ?? null) : null);
  return {
    page: plan.pageId ? { id: plan.pageId, name: name(plan.pageId) } : null,
    because: plan.source,
    reason: plan.reason,
    until: plan.until ? new Date(plan.until).toISOString() : null,
    next: plan.next
      ? { page: plan.next.pageId ? { id: plan.next.pageId, name: name(plan.next.pageId) } : null, because: plan.next.source, at: new Date(plan.next.at).toISOString() }
      : null,
  };
}

function describeSchedule(schedule: Schedule, director: Director, registry: Registry) {
  const name = (pageId: string) => registry.getPage(pageId)?.name ?? null;
  return {
    id: schedule.id,
    name: schedule.name,
    display_ids: schedule.displayIds,
    tags: schedule.tags,
    applies_to: director.displaysOf(schedule).map((display) => ({ id: display.id, name: display.name })),
    rotation: schedule.rotation
      ? {
          pages: schedule.rotation.items.map((item) => ({ page_id: item.pageId, name: name(item.pageId), weight: item.weight, dwell_seconds: item.dwellSec })),
          dwell_seconds: schedule.rotation.dwellSec,
          order: schedule.rotation.order,
          group: schedule.rotation.group,
        }
      : null,
    windows: schedule.windows.map((window) => ({ days: describeDays(window.days), from: window.from, to: window.to, page_id: window.pageId, name: name(window.pageId) })),
    interrupts: {
      allow: schedule.interrupts.allow.map((entry) => ({ app_id: entry.appId, up_to: entry.upTo })),
      quiet: schedule.interrupts.quiet ? { from: schedule.interrupts.quiet.from, to: schedule.interrupts.quiet.to, allow_only: schedule.interrupts.quiet.allowOnly } : null,
    },
    updated: new Date(schedule.updatedAt).toISOString(),
  };
}

function describeRun(run: JobRun) {
  return {
    at: new Date(run.at).toISOString(),
    trigger: run.trigger,
    ok: run.ok,
    result: run.result,
    error: run.error,
    logs: run.logs,
    ms: run.ms,
    cpu_ms: run.cpuMs,
  };
}

function describeJob(job: Job, jobs: JobHost) {
  const last = jobs.lastRuns(job.id)[0];
  const next = jobs.nextRunAt(job.id);
  return {
    id: job.id,
    app_id: job.appId,
    name: job.name,
    when: job.when,
    enabled: job.enabled,
    next_run: next ? new Date(next).toISOString() : null,
    last_run: last ? { at: new Date(last.at).toISOString(), ok: last.ok, error: last.error } : null,
    updated: new Date(job.updatedAt).toISOString(),
  };
}

function describePage(page: Page) {
  return {
    id: page.id,
    name: page.name,
    app_id: page.appId ?? null,
    version: page.version,
    bytes: Buffer.byteLength(page.html, "utf8"),
    updated: new Date(page.updatedAt).toISOString(),
  };
}

function describeApp(app: App) {
  return { id: app.id, name: app.name, version: app.version, updated: new Date(app.updatedAt).toISOString() };
}

function buildServer({ registry, apps, director, jobs, status }: McpDeps): McpServer {
  const server = new McpServer({ name: "wallport", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  const reply = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
  const guarded = async (work: () => unknown) => {
    try {
      return reply(work());
    } catch (error) {
      if (error instanceof RegistryError || error instanceof AppError) return { ...reply({ error: error.message }), isError: true };
      throw error;
    }
  };
  const guardedAsync = async (work: () => Promise<unknown>) => {
    try {
      return reply(await work());
    } catch (error) {
      if (error instanceof RegistryError || error instanceof AppError || error instanceof AppSchemaError) {
        return { ...reply({ error: error.message }), isError: true };
      }
      throw error;
    }
  };
  const requireApp = (id: string) => {
    const app = apps.get(id);
    if (!app) throw new AppError(`No app with id ${id}`);
    return app;
  };
  const show = (display: Display) => ({
    ...describeDisplay(display, status(display.id), registry),
    tags: display.tags,
    now: describePlan(director.plan(display.id), registry),
  });

  server.registerTool(
    "list_displays",
    {
      description: "List paired displays with their page size, whether they are online, and what each one is showing. Displays still waiting to be paired are counted but not listed.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(() => {
        const all = registry.listDisplays();
        return {
          displays: all.filter((display) => display.paired).map(show),
          waiting_to_pair: all.filter((display) => !display.paired && status(display.id).online).length,
        };
      }),
  );

  server.registerTool(
    "pair_display",
    {
      description: "Pair a display using the code shown on its screen. Someone must read the code off the display itself.",
      inputSchema: {
        code: z.string().min(4).max(16).describe("The pairing code on the display's screen."),
        name: z.string().min(1).max(60).describe("A name people will recognise, such as 'Kitchen' or 'Hallway left'."),
        rotation: rotation.optional(),
      },
    },
    ({ code, name, rotation }) => guarded(() => show(registry.pair(code, { name, rotation: rotation as Rotation | undefined }))),
  );

  server.registerTool(
    "configure_display",
    {
      description: "Rename a paired display, change its rotation, or set its tags (groups such as 'kitchen' that schedules and app requests can name).",
      inputSchema: {
        display_id: z.string(),
        name: z.string().min(1).max(60).optional(),
        rotation: rotation.optional(),
        tags: z.array(z.string()).max(10).optional().describe("Replaces the display's tags. Lower-case letters, digits and hyphens."),
      },
    },
    ({ display_id, name, rotation, tags }) => guarded(() => show(registry.configure(display_id, { name, rotation: rotation as Rotation | undefined, tags }))),
  );

  server.registerTool(
    "unpair_display",
    {
      description: "Forget a display. It stops receiving pages at once and goes back to showing a pairing code.",
      inputSchema: { display_id: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ display_id }) =>
      guarded(() => {
        registry.unpair(display_id);
        return { unpaired: display_id };
      }),
  );

  server.registerTool(
    "publish_page",
    {
      description:
        "Store a page: one complete, self-contained HTML document. Pass display_ids to also show it on those displays by hand (as show_page does). Pass page_id to replace an existing page; every display showing it updates. If any display id is wrong, nothing is stored.",
      inputSchema: {
        name: z.string().min(1).max(80).describe("A short name for the page."),
        html: z.string().min(1).describe("The full HTML document, with CSS and JavaScript inline."),
        page_id: z.string().optional().describe("Replace this existing page instead of creating a new one."),
        display_ids: z.array(z.string()).max(50).optional().describe("Paired displays to put the page on. Leave out to store the page without showing it."),
        app_id: z.string().nullable().optional().describe("The app whose data this page reads and writes with wallport.query and wallport.live. null detaches it."),
      },
    },
    ({ name, html, page_id, display_ids, app_id }) =>
      guarded(() => {
        if (app_id) requireApp(app_id);
        const targets = [...new Set(display_ids ?? [])];
        for (const id of targets) registry.requirePairedDisplay(id);
        const page = registry.publishPage({ name, html, pageId: page_id, appId: app_id });
        for (const id of targets) director.pin(id, page.id, { by: "assistant" });
        const shownOn = targets.map((id) => show(registry.getDisplay(id)!));
        return display_ids ? { ...describePage(page), shown_on: shownOn } : describePage(page);
      }),
  );

  server.registerTool(
    "list_pages",
    { description: "List stored pages.", inputSchema: {}, annotations: { readOnlyHint: true } },
    () => guarded(() => ({ pages: registry.listPages().map(describePage) })),
  );

  server.registerTool(
    "get_page",
    { description: "Return a stored page's HTML.", inputSchema: { page_id: z.string() }, annotations: { readOnlyHint: true } },
    ({ page_id }) =>
      guarded(() => {
        const page = registry.getPage(page_id);
        if (!page) throw new RegistryError(`No page with id ${page_id}`);
        return { ...describePage(page), html: page.html };
      }),
  );

  server.registerTool(
    "delete_page",
    {
      description: "Delete a stored page. Displays showing it go back to their idle screen.",
      inputSchema: { page_id: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ page_id }) =>
      guarded(() => {
        registry.deletePage(page_id);
        return { deleted: page_id };
      }),
  );

  server.registerTool(
    "show_page",
    {
      description:
        "Show a stored page on a paired display by hand. It stays until resume_schedule, or for `minutes` if given; an app request the display's schedule allows can still interrupt it. The display swaps once the page has loaded; 'showing' in list_displays is what the display reports is on screen.",
      inputSchema: {
        display_id: z.string(),
        page_id: z.string(),
        minutes: z.number().min(1).max(10080).optional().describe("Show it for this long, then hand the display back to its schedule."),
      },
    },
    ({ display_id, page_id, minutes }) =>
      guarded(() => {
        director.pin(display_id, page_id, { minutes, by: "assistant" });
        return show(registry.getDisplay(display_id)!);
      }),
  );

  server.registerTool(
    "clear_display",
    {
      description: "Show the idle screen on a display by hand, overriding its schedule until resume_schedule (or for `minutes`).",
      inputSchema: { display_id: z.string(), minutes: z.number().min(1).max(10080).optional() },
    },
    ({ display_id, minutes }) =>
      guarded(() => {
        director.pin(display_id, null, { minutes, by: "assistant" });
        return show(registry.getDisplay(display_id)!);
      }),
  );

  server.registerTool(
    "resume_schedule",
    {
      description: "Drop what was shown on a display by hand, so its schedule decides again (or the idle screen, if it has none).",
      inputSchema: { display_id: z.string() },
    },
    ({ display_id }) =>
      guarded(() => {
        director.release(display_id);
        return show(registry.getDisplay(display_id)!);
      }),
  );

  const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).describe("HH:MM, 24-hour, server local time");
  const priority = z.enum(PRIORITIES);

  server.registerTool(
    "set_schedule",
    {
      description:
        "Create a schedule, or replace one with schedule_id (send the whole schedule; list_schedules shows the current one). It applies to display_ids and to displays with any of tags; a display named by id follows that schedule over one matching its tag, then the newest. Rotation: pages take turns in a fixed order, a page with weight 2 coming up twice as often, spread out, each for dwell_seconds (shuffle: a new order each cycle; staggered: displays spread across the cycle instead of in step). Windows: a page on the given days between two times, ahead of the rotation; a window past midnight belongs to the day it starts. interrupts.allow: apps whose requests may take these displays, up to a priority; quiet hours let only allow_only and above through. Saving restarts the rotation from its first page.",
      inputSchema: {
        schedule_id: z.string().optional(),
        name: z.string().min(1).max(60),
        display_ids: z.array(z.string()).max(50).optional(),
        tags: z.array(z.string()).max(10).optional(),
        rotation: z
          .object({
            pages: z.array(z.object({ page_id: z.string(), weight: z.number().int().min(1).max(10).optional(), dwell_seconds: z.number().int().optional() })).min(1).max(30),
            dwell_seconds: z.number().int().optional().describe("Default 300."),
            order: z.enum(["weighted", "shuffle"]).optional(),
            group: z.enum(["in-step", "staggered"]).optional(),
          })
          .nullable()
          .optional(),
        windows: z
          .array(z.object({ days: z.array(z.string()).min(1).describe('Day names (mon ... sun), "weekdays", "weekends" or "every".'), from: clock, to: clock, page_id: z.string() }))
          .max(20)
          .optional(),
        interrupts: z
          .object({
            allow: z.array(z.object({ app_id: z.string(), up_to: priority })).max(50).optional(),
            quiet: z.object({ from: clock, to: clock, allow_only: priority }).nullable().optional(),
          })
          .optional(),
      },
    },
    ({ schedule_id, name, display_ids, tags, rotation, windows, interrupts }) =>
      guarded(() => {
        let parsedWindows;
        try {
          parsedWindows = (windows ?? []).map((window) => ({ days: parseDays(window.days), from: window.from, to: window.to, pageId: window.page_id }));
        } catch (error) {
          throw new RegistryError((error as Error).message);
        }
        const schedule = director.setSchedule(
          {
            name,
            displayIds: display_ids,
            tags,
            rotation: rotation
              ? {
                  items: rotation.pages.map((item) => ({ pageId: item.page_id, weight: item.weight, dwellSec: item.dwell_seconds })),
                  dwellSec: rotation.dwell_seconds,
                  order: rotation.order,
                  group: rotation.group,
                }
              : null,
            windows: parsedWindows,
            interrupts: {
              allow: (interrupts?.allow ?? []).map((entry) => ({ appId: entry.app_id, upTo: entry.up_to })),
              quiet: interrupts?.quiet ? { from: interrupts.quiet.from, to: interrupts.quiet.to, allowOnly: interrupts.quiet.allow_only } : null,
            },
          },
          schedule_id,
        );
        return describeSchedule(schedule, director, registry);
      }),
  );

  server.registerTool(
    "list_schedules",
    { description: "List schedules, the displays each applies to, and app requests open now.", inputSchema: {}, annotations: { readOnlyHint: true } },
    () =>
      guarded(() => ({
        schedules: director.listSchedules().map((schedule) => describeSchedule(schedule, director, registry)),
        open_requests: director.listRequests().map((request) => ({
          id: request.id,
          app_id: request.appId,
          job_id: request.jobId,
          page_id: request.pageId,
          display_ids: request.displayIds,
          priority: request.priority,
          reason: request.reason,
          until: new Date(request.until).toISOString(),
        })),
      })),
  );

  server.registerTool(
    "delete_schedule",
    { description: "Delete a schedule. Its displays fall back to another schedule that matches their tags, or the idle screen.", inputSchema: { schedule_id: z.string() }, annotations: { destructiveHint: true } },
    ({ schedule_id }) =>
      guarded(() => {
        director.deleteSchedule(schedule_id);
        return { deleted: schedule_id };
      }),
  );

  server.registerTool(
    "cancel_request",
    { description: "End an app's open request for screen time early (list_schedules lists them).", inputSchema: { request_id: z.string() } },
    ({ request_id }) =>
      guarded(() => {
        director.cancelRequest(request_id);
        return { cancelled: request_id };
      }),
  );

  server.registerTool(
    "set_job",
    {
      description:
        "Create a background job for an app, or replace one with job_id. `code` is a JavaScript module: export default async function (wallport) { ... } (see the server instructions for what wallport offers). `when` is five-field cron in server local time, e.g. '0 19 * * *' for 7pm daily or '*/15 8-18 * * mon-fri'; null runs it only by hand. The code is checked to compile; run it with run_job to test it.",
      inputSchema: {
        job_id: z.string().optional(),
        app_id: z.string(),
        name: z.string().min(1).max(60),
        when: z.string().max(100).nullable(),
        code: z.string().min(1),
        enabled: z.boolean().optional(),
      },
    },
    ({ job_id, app_id, name, when, code, enabled }) => guardedAsync(async () => describeJob(await jobs.set({ appId: app_id, name, when, code, enabled }, job_id), jobs)),
  );

  server.registerTool(
    "list_jobs",
    { description: "List background jobs, with when each runs next and how its last run went.", inputSchema: { app_id: z.string().optional() }, annotations: { readOnlyHint: true } },
    ({ app_id }) => guarded(() => ({ jobs: jobs.list(app_id).map((job) => describeJob(job, jobs)) })),
  );

  server.registerTool(
    "get_job",
    { description: "Return a job's code and its last ten runs, with their logs.", inputSchema: { job_id: z.string() }, annotations: { readOnlyHint: true } },
    ({ job_id }) =>
      guarded(() => {
        const job = jobs.get(job_id);
        if (!job) throw new RegistryError(`No job with id ${job_id}`);
        return { ...describeJob(job, jobs), code: job.code, runs: jobs.lastRuns(job_id).map(describeRun) };
      }),
  );

  server.registerTool(
    "run_job",
    { description: "Run a job now and return what it returned, its logs and any error.", inputSchema: { job_id: z.string() } },
    ({ job_id }) => guardedAsync(async () => describeRun(await jobs.run(job_id, "hand"))),
  );

  server.registerTool(
    "delete_job",
    { description: "Delete a background job.", inputSchema: { job_id: z.string() }, annotations: { destructiveHint: true } },
    ({ job_id }) =>
      guarded(() => {
        jobs.delete(job_id);
        return { deleted: job_id };
      }),
  );

  server.registerTool(
    "define_app",
    {
      description:
        "Create an app, or change an app's schema with app_id. An app is a GraphQL API generated by @neo4j/graphql from the schema, with its own graph store. Changing the schema keeps the data already stored. Returns the generated queries and mutations.",
      inputSchema: {
        name: z.string().min(1).max(80).describe("A short name for the app."),
        type_defs: z.string().min(1).describe("GraphQL type definitions for @neo4j/graphql, e.g. type Note @node { id: ID! @id text: String! }"),
        app_id: z.string().optional().describe("Change this existing app instead of creating a new one."),
      },
    },
    ({ name, type_defs, app_id }) =>
      guardedAsync(async () => {
        const app = await apps.define({ name, typeDefs: type_defs, appId: app_id });
        return { ...describeApp(app), queries: app.queries, mutations: app.mutations };
      }),
  );

  server.registerTool(
    "list_apps",
    { description: "List apps and the pages that use each.", inputSchema: {}, annotations: { readOnlyHint: true } },
    () =>
      guarded(() => ({
        apps: apps.list().map((app) => ({
          ...describeApp(app),
          pages: registry.listPages().filter((page) => page.appId === app.id).map((page) => ({ id: page.id, name: page.name })),
        })),
      })),
  );

  server.registerTool(
    "get_app",
    {
      description: "Return an app's schema as written and the full GraphQL schema generated from it, to write a page or query against.",
      inputSchema: { app_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    ({ app_id }) =>
      guardedAsync(async () => {
        const app = requireApp(app_id);
        const described = await apps.describe(app_id);
        return { ...describeApp(app), type_defs: app.typeDefs, generated_schema: described.sdl };
      }),
  );

  server.registerTool(
    "delete_app",
    {
      description:
        "Delete an app, all of its data and its background jobs. This cannot be undone. Pages that used it stay, without an app: their wallport.query and wallport.live calls fail until they are published with another app_id.",
      inputSchema: { app_id: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ app_id }) =>
      guardedAsync(async () => {
        requireApp(app_id);
        await apps.delete(app_id);
        jobs.deleteForApp(app_id);
        director.forgetApp(app_id);
        const detached = registry.detachApp(app_id);
        return { deleted: app_id, pages_detached: detached.map((page) => ({ id: page.id, name: page.name })) };
      }),
  );

  server.registerTool(
    "query_app",
    {
      description: "Run a GraphQL query or mutation against an app's data. Displays with live queries on the app update after a mutation.",
      inputSchema: {
        app_id: z.string(),
        query: z.string().min(1).max(20000),
        variables: z.record(z.string(), z.unknown()).optional(),
      },
    },
    ({ app_id, query, variables }) =>
      guardedAsync(async () => {
        requireApp(app_id);
        return apps.execute(app_id, query, variables ?? {});
      }),
  );

  return server;
}

/** Handles one MCP request. Stateless: each request gets its own server. */
export async function handleMcp(deps: McpDeps, req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
  const server = buildServer(deps);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
