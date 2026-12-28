# Mission

**Say what you want, and it appears on the screens around you.**

Open a page on any browser, scan the code it shows, and that screen is yours to
use. Describe an app, a game or an advert, and an AI model on your own device,
or one you connect, makes it and sends it over. Add more screens and they stay
in step with each other, with no Wallport account and no server to set up.

It is for people who are together and want something on the screens now. It
should work across the internet too, but the room comes first.

None of the promises below is fully met yet. They are what the project is built
towards. [Rooms](../rooms/) has a first version of the base.

## Five promises

1. **Scan to join.** A screen needs a browser and nothing else.
2. **Your device holds the keys.** Your phone decides which screens are in and
   what they run. No company's server does.
3. **The show survives you.** If your phone locks or leaves, the screens carry
   on together.
4. **Describe it and it's made.** An app is one file of HTML, CSS and
   JavaScript, so a built-in model, a model you bring, or a person can write it.
5. **Borrowed screens forget.** When you finish, nothing of yours stays behind.

## The two layers

**Rooms are the base.** Any screens, joined by a scan, in step with each other.
The phone is the key and not the hub: it admits screens, and they then link
directly to each other, because phones lock and browsers pause background pages.

**AI is the maker on top.** A room must work without it, so a slow or missing
model never stops the show. The intended order is a model in the browser where
the device is capable, then a sign-in or API key for a hosted model, with
templates that need no model at all. Keys and sign-ins stay on the device that
makes things. They are never sent to a screen.

The [home server](../home-server/) becomes an optional, always-on member of a
room. Nothing in the project may depend on a hosted service.

## Joining

1. The screen opens a static page, makes its own key, and shows a QR code with
   that key and a one-time secret.
2. Your phone scans it. The camera read the key off the screen itself,
   so no server has to vouch for it.
3. Your phone signs the screen into the room as a **display**: it can run apps
   and change their data, but not admit others.
4. The screen links to the others, copies the room, and starts the app.

Rooms need something small and fast, not a graph database. They use a
simple shared key and value store plus a fast stream of live events:

| | Saved | Live |
| --- | --- | --- |
| For | Scores, settings, votes | Taps, cursors, timers, positions |
| How it travels | A shared key and value store | Direct messages, never stored |
| A screen that joins late | Gets all of it | Gets only what happens next |

## What is hard

- **Guest networks.** Some venue Wi-Fi blocks direct links between devices.
  Rooms need a fallback that takes no setup and can't read the traffic.
- **"No server" has small print.** The page has to be hosted somewhere, and
  screens need a way to find each other. Any web host will do for the page, and
  public relays pass the sealed introductions. The honest claim is that none of
  them can see or control your room.
- **Old and odd browsers.** The display page has to stay small and run on ageing
  devices.
- **Small models and phones.** The phone is the natural maker and the worst
  place to run a model.
- **Other people's code on other people's screens.** In rooms, every app runs
  inside a double iframe sandbox that blocks network requests, and shared data
  goes only through the room. The display says so before anything is shown on
  it. Browsers have no policy that blocks WebRTC, so
  [one gap remains](../rooms/README.md#how-an-app-is-sealed). (The home server today uses one sandboxed iframe with a strict
  content policy, and shows no such notice.)

## First demo

"Make a buzzer quiz about space", on three borrowed screens. The TV shows the
question and two tablets are team buzzers. Halfway through, the phone goes into
flight mode and the quiz carries on.
