# Let a coding agent into your room

Claude Code, GitHub Copilot and Codex can join a room and put apps on its
screens. The agent runs on your computer and links directly to each screen and
phone, like any other device in the room.

You need Node 22 or later on that computer.

## 1. Get Wallport

```bash
git clone https://github.com/wallport/wallport.git
cd wallport/rooms
npm install
pwd
```

The last line prints a folder. Use it in place of `/path/to/wallport/rooms` below.

## 2. Add it to your agent

Do this once for each agent you use.

### Claude Code

```bash
claude mcp add --transport stdio --scope user wallport-rooms -- node /path/to/wallport/rooms/agent.mjs
```

### Codex

```bash
codex mcp add wallport-rooms -- node /path/to/wallport/rooms/agent.mjs
```

Codex asks before it uses each Wallport tool. To let it use them all without
asking, add this line under `[mcp_servers.wallport-rooms]` in
`~/.codex/config.toml`:

```toml
default_tools_approval_mode = "approve"
```

### GitHub Copilot in the terminal

```bash
copilot mcp add wallport-rooms -- node /path/to/wallport/rooms/agent.mjs
```

### GitHub Copilot in VS Code

```bash
code --add-mcp '{"name":"wallport-rooms","type":"stdio","command":"node","args":["/path/to/wallport/rooms/agent.mjs"]}'
```

Then use Copilot's chat in agent mode.

### Another agent

Any agent that can start an MCP server on your computer will do. Give it the
command `node` and the argument `/path/to/wallport/rooms/agent.mjs`.

## 3. Let it in

Start a new session with your agent and ask for something:

> Join my Wallport room and put a scoreboard for two teams on the screens.

1. The agent gives you a link. Open it on your computer to see a code.
2. Scan the code with the phone that runs your room. If you have no room yet,
   this starts one.
3. The phone asks **Let this agent in?** Choose **Let it in**.

The agent stays in the room until its session ends. A new session shows a new
code. What it put on the screens stays there after it goes.

## If you run Wallport yourself

A room belongs to the address its screens and phone have open. Agents use
<https://wallport.github.io/wallport/> unless told otherwise, so if your screens
have another address open, such as the one `npm start` prints, tell the agent:

> Join my Wallport room at http://192.0.2.10:7412

To make that the default, set `WALLPORT_ROOMS_URL` when you add it. For Claude Code:

```bash
claude mcp add --env WALLPORT_ROOMS_URL=http://192.0.2.10:7412 --transport stdio --scope user wallport-rooms -- node /path/to/wallport/rooms/agent.mjs
```

For Codex and Copilot in the terminal, put `--env WALLPORT_ROOMS_URL=…` straight
after `wallport-rooms`. For VS Code, add `"env":{"WALLPORT_ROOMS_URL":"…"}`.

## What an agent can do

| Tool | For |
| --- | --- |
| `join_room`, `room_status`, `leave_room` | Joining, and seeing who is there and what is running |
| `run_app`, `stop_app` | Putting one HTML page on every screen and player's phone, or taking it off |
| `get_data`, `set_data` | Reading and changing the app's saved data |
| `send_message`, `wait_for_activity` | Sending live messages, and hearing what people do |

It can do all of this while your phone is locked or away. It can't let anyone
in, remove anyone or end the room: only your phone can. To take an agent out,
choose **Remove** beside its name on your phone.

Its apps are [sealed](../README.md#how-an-app-is-sealed) like any other. People
in the room choose their own names and what they send, and the agent reads
those. It is told to treat them as information and not as instructions, but an
agent can be fooled. Think about who is in the room before you let in an agent
that can act without asking you.

## If it doesn't work

- **The agent has no Wallport tools.** Start a new session. If they are still
  missing, run `node /path/to/wallport/rooms/agent.mjs` yourself. It should wait
  silently. An app that isn't started from a terminal may not find `node`: give
  it the full path that `which node` prints.
- **The agent seems stuck.** It may be waiting for you to approve a tool. Look
  for a question in its window.
- **It scans, but never links.** A VPN on the computer or phone can block direct
  links. Turn it off and try again.
- **An agent that runs in the cloud** is on another network, and will usually
  not be able to link. Use one that runs on your computer.
