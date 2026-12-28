# Security

Wallport runs code that other people or AI models wrote, on screens in shared
places, so a weakness in its sandbox or pairing matters. Thank you for reporting
one.

## Reporting a vulnerability

Report it privately through GitHub: open the repository's **Security** tab and
choose **Report a vulnerability**. Please don't open a public issue for it.

Include what you found, how to reproduce it, and the commit you used.

## What to know before you run it

- Rooms run other people's apps. [How an app is sealed](rooms/README.md#how-an-app-is-sealed)
  says what is blocked and the one gap that remains.
- Anyone who has a room's join code can join it until the owner turns it off.
- The home server uses plain HTTP. Run it on a network you trust, or put it
  behind a proxy that adds TLS.
- Anyone with its MCP bearer token controls every paired display. The token is
  kept in `home-server/data/admin-token`, readable only by your user.
