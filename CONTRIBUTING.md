# Contributing

Wallport is early, so open an issue before you start anything large.

## Checks

From `home-server/` and from `rooms/`, all of these must pass:

```bash
npm ci
npm run typecheck
npm test
npm run check:browser
```

`check:browser` drives the display page in headless Chrome. `CHROME=` picks
another Chromium-based browser. The Android app builds with
`cd android && gradle assembleRelease`; see [android/README.md](android/README.md).

## Before you commit

Never commit a token, a signing key or the `data/` folder, or the addresses and
names of a real home network. Use `wallport.example` in examples.

Contributions are accepted under the [Apache-2.0](LICENSE) licence. If you copy
code from another project, say where it came from and keep its licence notice.
