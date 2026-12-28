<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/wallport-logo-white.svg">
    <img src="brand/wallport-logo.svg" alt="Wallport.io" width="360">
  </picture>
</p>

**Say what you want, and it appears on the screens around you.**

Wallport is an open source project to turn any screen with a browser into a
secure display that you run from your own device. Open a page on a TV, a tablet
or a spare laptop, scan the code it shows, and that screen is yours to use: for
a quiz at a party, a scoreboard at a school event, a sign on a market stall.

## Where it's up to

Wallport is early. This is what exists and what doesn't:

| Part | State |
| --- | --- |
| **[Home server](home-server/)**: pair displays on your own network, and let an AI assistant put live pages on them over MCP | Works today |
| **[Android display app](android/)**: a full-screen, stay-awake wrapper for the display page | Works today with the home server |
| **[Rooms](rooms/)**: screens and phones joined by a scan and linked directly to each other, sharing one app | First version, tested on one network |
| **The maker**: describe an app and a model on your device, or one you connect, writes it | Planned, not built |

[docs/mission.md](docs/mission.md) says where this is going and what is hard
about it.

## Try a room

Rooms are plain files that any web host can serve. To try them from your own
computer, with Node 22 or later:

```bash
cd rooms
npm install
npm start
```

Open the address it prints on two or three screens, scan each code with your
phone, and start the buzzer quiz. You can also
[let a coding agent in](rooms/docs/agents.md), such as Claude Code, Copilot or
Codex, to put apps on the screens. The [rooms guide](rooms/README.md) has the
rest, including what doesn't work yet.

## Try the home server

You need Node 22 or later. On Linux, you also need glibc 2.39 or later (Debian
13, Ubuntu 24.04).

```bash
cd home-server
npm install
npm start
```

Open the address it prints on the screen you want to use, then follow the
[home server guide](home-server/README.md) to pair it and connect an assistant.

The home server uses plain HTTP, so run it only on a network you trust.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately, as
[SECURITY.md](SECURITY.md) describes.

## Licence

[Apache-2.0](LICENSE). The bundled Libre Franklin font is under the
[SIL Open Font License](home-server/public/fonts/OFL.txt).
