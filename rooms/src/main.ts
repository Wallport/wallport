import { lanAddress, startRooms } from "./server.js";

/** Left unset, the default applies. Set but empty means none. */
const list = (value?: string) => value?.split(",").map((item) => item.trim()).filter(Boolean);
const rooms = await startRooms({
  host: process.env.WALLPORT_ROOMS_HOST,
  port: Number(process.env.WALLPORT_ROOMS_PORT ?? 7412),
  publicUrl: process.env.WALLPORT_ROOMS_URL?.replace(/\/+$/, ""),
  relays: list(process.env.WALLPORT_ROOMS_RELAYS),
  stun: list(process.env.WALLPORT_ROOMS_STUN),
});
const address = process.env.WALLPORT_ROOMS_URL ?? `http://${lanAddress() ?? "localhost"}:${rooms.port}`;
console.log(`Open ${address} on each screen, then scan the code it shows with your phone.`);
