import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startWallport, type Wallport } from "../src/server.js";

let wallport: Wallport | null = null;
let folder: string | null = null;

afterEach(async () => {
  await wallport?.close();
  wallport = null;
  if (folder) rmSync(folder, { recursive: true, force: true });
  folder = null;
});

describe("the Android app download", () => {
  it("is served as an installable file when the build includes it", async () => {
    folder = mkdtempSync(join(tmpdir(), "wallport-downloads-"));
    writeFileSync(join(folder, "wallport-display.apk"), "not really an apk");
    wallport = await startWallport({ dataDir: null, host: "127.0.0.1", port: 0, adminToken: "t", downloadsDir: folder });

    const response = await fetch(`http://127.0.0.1:${wallport.port}/downloads/wallport-display.apk`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/vnd.android.package-archive");
    expect(response.headers.get("content-disposition")).toContain("wallport-display.apk");
    expect(await response.text()).toBe("not really an apk");

    // The home page offers the app only when this is true.
    const me = await (await fetch(`http://127.0.0.1:${wallport.port}/api/me`)).json();
    expect(me.androidApp).toBe(true);
  });

  it("is a plain 404 when the build does not include it, and serves nothing else from the folder", async () => {
    folder = mkdtempSync(join(tmpdir(), "wallport-downloads-"));
    writeFileSync(join(folder, "other.txt"), "x");
    wallport = await startWallport({ dataDir: null, host: "127.0.0.1", port: 0, adminToken: "t", downloadsDir: folder });
    const base = `http://127.0.0.1:${wallport.port}`;

    expect((await fetch(`${base}/downloads/wallport-display.apk`)).status).toBe(404);
    expect((await fetch(`${base}/downloads/other.txt`)).status).toBe(404);
    expect((await fetch(`${base}/downloads/..%2Fpackage.json`)).status).toBe(404);
  });

  it("answers 404 and keeps running when the file cannot be read", async () => {
    folder = mkdtempSync(join(tmpdir(), "wallport-downloads-"));
    // A folder where the file should be: reading it fails with something other than "not found".
    mkdirSync(join(folder, "wallport-display.apk"));
    wallport = await startWallport({ dataDir: null, host: "127.0.0.1", port: 0, adminToken: "t", downloadsDir: folder });
    const base = `http://127.0.0.1:${wallport.port}`;

    expect((await fetch(`${base}/downloads/wallport-display.apk`)).status).toBe(404);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });
});
