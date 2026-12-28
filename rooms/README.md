# Rooms

Screens and phones joined by a scan, linked directly to each other, sharing one
app. A phone decides which screens are in and what they run. Once they are
linked, the phone can lock or leave and the rest carry on.

This is a first version. [What doesn't work yet](#what-doesnt-work-yet) is below.

## Try it

Rooms is a folder of plain files, `public/`. Put it on any web host that serves
`https` and open its address on each screen. There is no server of ours to run.
This repository publishes it at <https://wallport.github.io/wallport/> from `main`.

To try it from your own computer, with Node 22 or later:

```bash
cd rooms
npm install
npm start
```

1. Open the address it prints on a TV, tablet or laptop. It shows a code.
2. Scan the code with your phone's camera, and choose **Add screen**. Do the
   same for each screen.
3. On the phone, choose **Start buzzer quiz**. The first screen shows the
   questions and the others are buzzers. You can swap them on the phone.
4. Choose **Let people join with their phones** to show a second code on the
   first screen. Anyone who scans it gets a buzzer.
5. Lock your phone, or turn on flight mode. The quiz carries on.

With no camera, open the link the code holds: each code is also a link.
The strip along the bottom of each screen names the devices it is linked to.

### Let a coding agent in

Claude Code, GitHub Copilot and Codex can join a room and put apps on its
screens. [Set one up](docs/agents.md).

### Settings

`public/config.json` lists the relays that introduce devices and the STUN
servers that tell a device its public address. Change either to your own.

`npm start` also takes these. It adds a small relay of its own to the list, so
rooms work on a network with no internet.

| Setting | For |
| --- | --- |
| `WALLPORT_ROOMS_PORT`, `WALLPORT_ROOMS_HOST` | Where it listens. Port 7412 on every address by default. |
| `WALLPORT_ROOMS_URL` | The address to put in the codes, such as `https://rooms.wallport.example`, when it is behind a proxy. |
| `WALLPORT_ROOMS_RELAYS`, `WALLPORT_ROOMS_STUN` | Lists separated by commas, in place of those in `config.json`. Set them empty to use no outside service. |

## How it works

- **Joining.** A screen makes its own key and shows it in the code with a
  one-time secret. The phone reads the key off the screen itself, so nothing in
  between has to vouch for it.
- **The room's record.** The phone signs one small record: who is in, which app
  is running (by its hash) and the join code. Every device holds a copy, checks
  the signature and passes on the newest. That is how they recognise each other
  while the phone is away.
- **Agents.** A coding agent joins the same way, and the record also names a key
  it signs with. With that it can choose which app runs, and nothing else.
- **Introductions.** Devices find each other through public
  [Nostr](https://nostr.com) relays, which pass short notes to whoever is
  listening. Each note goes to every relay in the list, and one working relay is
  enough. A relay sees a tag, a throwaway key, sealed bytes and the sender's
  internet address. It can't read a note, forge one, or tell which room it is
  for, and it is asked not to store any.
- **Links.** Every device opens a WebRTC data channel to every other. No relay
  carries app data: if two devices can't link, a device linked to both hands their messages
  on.
- **Lead.** The earliest display that is still linked keeps the app's time and
  settles who was first. When it goes, the next takes over.

## Writing an app

An app is one HTML file of up to 1 MB, with its CSS and JavaScript inside. Every
display and player runs its own copy. Choose the file on the phone to run it.

```html
<meta name="wallport-parts" content="Scoreboard, Controller">
<title>Counter</title>
<button id="add">Add one</button> <b id="n"></b>
<script>
  function draw() { document.getElementById("n").textContent = wallport.get("n") || 0; }
  document.getElementById("add").onclick = function () {
    wallport.set("n", (wallport.get("n") || 0) + 1);
    draw();
  };
  wallport.onChange(draw);
  draw();
</script>
```

| | |
| --- | --- |
| `wallport.get(key)`, `set(key, value)`, `all()` | Saved data, the same on every device. A late joiner gets all of it. The last write wins. Up to 500 keys, 16 KB each. |
| `wallport.onChange(fn)` | Calls `fn(key, value)` when saved data changes, here or elsewhere. |
| `wallport.send(name, data)` | A live message to every device, this one included. Never stored. |
| `wallport.onMessage(fn)` | Calls `fn(name, data, from)` for each live message. |
| `wallport.me`, `people()`, `onPeople(fn)` | Who is here: `id`, `name`, `role` (`display` or `player`), `part` and `here`. |
| `wallport.lead` | `true` on the one device that should run timers and settle ties. |

`wallport-parts` is optional. The first part goes to one display and everyone
else gets the last. The phone can change it for any display.

## How an app is sealed

An app runs in a sandboxed frame inside another sandboxed frame. The outer one
holds a policy that blocks every network request, and stops the app sending data
away by navigating itself. Neither frame can read the page around it or anything
saved in the browser.

One gap remains. Browsers have no policy that blocks WebRTC, so Wallport removes
it before the app starts, and stops any app that opens a frame of its own to get
it back. That check runs ten times a second, so a hostile app could still get a
little data out first. Run apps you trust with data you care about.

## What doesn't work yet

- **Different networks.** Links across the internet have not been tested, and
  some networks block direct links altogether. Nothing carries the data in that
  case.
- **Guest Wi-Fi** that keeps devices apart. A phone hotspot gets round it.
- **Real devices.** It is tested in Chromium. Safari, Firefox and TV browsers
  have not been tried.
- **More than 16 devices** besides the phone.
- **Staying awake** needs `https`, because browsers offer the wake lock only
  there. Over plain `http`, turn off sleep on each device.
- **Plain `http`.** Someone who controls the network could change the page before
  it loads. Use `https` anywhere you don't trust.
- **New arrivals need a relay.** Linked devices carry on without one, but a
  device can't join, or come back after a drop, while every relay in the list is
  out of reach. Public relays are run by volunteers, with no promise of uptime.
- **Losing the phone's browser data** loses control of the room. Each screen can
  still leave from its own strip.
- **A screen that is off when you end the room** doesn't hear. It forgets the room
  when its tab is closed or someone taps **Leave**.

## Checks

```bash
npm run typecheck
npm test
npm run check:browser
```

`check:browser` runs three screens, a phone and a player in headless Chrome,
with the pages on a plain file host, then takes away the phone, the relays, the
host and the lead screen. It then has an agent join a room and run apps with the
phone away. `CHROME=` picks the
browser.
