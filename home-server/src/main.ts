import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import type { OidcConfig } from "./oidc.js";
import { startWallport } from "./server.js";

const dataDir = resolve(process.env.WALLPORT_DATA ?? "data");
const host = process.env.WALLPORT_HOST ?? "0.0.0.0";
const port = Number(process.env.WALLPORT_PORT ?? 7411);

mkdirSync(dataDir, { recursive: true });

/**
 * The token an MCP client presents. Taken from WALLPORT_TOKEN, or created once
 * and kept in the data folder, readable only by this user. It is never printed.
 */
function adminToken(): { token: string; source: string } {
  if (process.env.WALLPORT_TOKEN) return { token: process.env.WALLPORT_TOKEN, source: "the WALLPORT_TOKEN environment variable" };
  const file = join(dataDir, "admin-token");
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString("base64url") + "\n", { mode: 0o600 });
  return { token: readFileSync(file, "utf8").trim(), source: file };
}

/**
 * Optional sign-in through an OpenID Connect provider, so a person can add a
 * display by scanning the code on it. All three settings are needed.
 */
function oidcConfig(): OidcConfig | null {
  const issuer = process.env.WALLPORT_OIDC_ISSUER;
  const clientId = process.env.WALLPORT_OIDC_CLIENT_ID;
  const publicUrl = process.env.WALLPORT_PUBLIC_URL;
  if (!issuer && !clientId) return null;
  if (!issuer || !clientId || !publicUrl) {
    throw new Error("Sign-in needs WALLPORT_OIDC_ISSUER, WALLPORT_OIDC_CLIENT_ID and WALLPORT_PUBLIC_URL to be set together.");
  }
  const groups = (process.env.WALLPORT_OIDC_GROUPS ?? "").split(",").map((group) => group.trim()).filter(Boolean);
  return { issuer, clientId, clientSecret: process.env.WALLPORT_OIDC_CLIENT_SECRET || undefined, publicUrl, allowedGroups: groups };
}

const { token, source } = adminToken();
const oidc = oidcConfig();
const wallport = await startWallport({ dataDir, host, port, adminToken: token, oidc });

const addresses = Object.values(networkInterfaces())
  .flat()
  .filter((address) => address && address.family === "IPv4" && !address.internal)
  .map((address) => `http://${address!.address}:${wallport.port}/display`);

console.log(`Wallport is running.`);
console.log(`  Open on a display:  ${addresses.join("  or  ") || `http://localhost:${wallport.port}/display`}`);
console.log(`  MCP endpoint:       http://localhost:${wallport.port}/mcp`);
console.log(`  MCP bearer token:   stored in ${source}`);
console.log(`  Sign-in to add displays by scanning: ${oidc ? `on, through ${oidc.issuer}` : "off (WALLPORT_OIDC_ISSUER is not set)"}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void wallport.close().then(() => process.exit(0));
  });
}
