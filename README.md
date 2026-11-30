# herdr-zcode-desktop

Puts the **ZCode Desktop** sessions of a folder into that folder's **Herdr**
workspace, and lets you talk to them from the terminal.

This is a third-party tool. It is not affiliated with Herdr or ZCode. Sending
into a session uses undocumented Desktop internals and can break on a ZCode
upgrade.

A session appears in Herdr **only when you ask**. Starting a session in ZCode
Desktop does not create a tab.

## Install

Requires [ZCode Desktop](https://zcode.com), [Herdr](https://herdr.dev) 0.9.2
or newer, and Node.js 22 or newer.

```bash
git clone https://github.com/rxho/herdr-zcode-desktop.git
cd herdr-zcode-desktop
node herdr-zcode-desktop.mjs install
```

That registers a hook in `~/.zcode/cli/config.json` (nothing else in that file
is changed) and puts `herdr-zcode-desktop` on PATH. The hook only updates tabs
you already showed.

```bash
herdr-zcode-desktop doctor    # node, Herdr, the session database, hooks, git
herdr-zcode-desktop uninstall
```

## Use

```bash
cd some/folder
herdr-zcode-desktop here
```

The folder's recent sessions become tabs in that folder's workspace, the first
one in front, each ready to type into.

```text
$ herdr-zcode-desktop here
Fix the login form                     w2:p3    ready
Investigate flaky tests                w2:p4    live

herdr-zcode-desktop: 2 of 2 session(s) of /path/to/folder in workspace "folder", those of the last 7 day(s); type in a tab to talk
```

`live` is open in ZCode right now. `ready` is finished — typing still sends;
ZCode resumes the session on the first message.

| Command | Does |
|---|---|
| `here` | sessions of the current folder (last 7 days, or `--all` / `--days N`) |
| `open <id>` | one session, tab in front, with an input line |
| `new "first message"` | start a session in ZCode Desktop, in this folder, and open it |
| `list [folder]` | sessions, newest first |
| `show <id>` / `hide <id>` | put one in a tab without switching to it, or take it away |
| `doctor` | check the install |
| `update` | `git fetch` and fast-forward this checkout |

The first characters of an id are enough.

## Talk

In a tab that is a terminal (Herdr's TUI, Ovis's web terminal), the last row
is an input line:

```text
  ⚙ Bash · run tests — npm test
Done, it works.
● idle › type here
```

| Key | Does |
|---|---|
| type, **Enter** | send to the Desktop session |
| **Esc** | stop the running turn |
| **Ctrl+C** | stop while a turn runs; leave when idle |
| **Ctrl+D** | leave; the tab keeps the conversation |
| **↑ / ↓** | earlier prompts |
| paste | line breaks are kept |

A tab never goes back to a shell on its own.

A permission request shows as `● blocked · needs approval to run Bash — answer
in ZCode Desktop`. The answer is given in the app.

## What you get

- One tab per session, named after its title, in the workspace of its folder.
- The conversation: user prompts, replies, each tool call as one dim line.
  Not shown: reasoning, tool output, injected system text.
- An open session is followed live and listed in Herdr as a `zcode` agent.
- `here` starts terminals for at most 12 sessions in one run; the rest are
  printed read-only. `open <id>` gives any of them a terminal.

## How it works

- **No daemon.** `here` / `open` / `show` / `new` create tabs. The hook, if
  installed, only updates a tab that is already there.
- **Reading** is ZCode's session database (`~/.zcode/cli/db/db.sqlite`),
  opened read-only. That schema is undocumented; a tab that cannot read it
  falls back to the state alone.
- **Writing** (`send`, `stop`, `new`) goes through `desktop-bridge.mjs`: it
  opens ZCode's Node inspector with `SIGUSR1`, hops into the renderer, and
  finds `sendPrompt` / `stopGeneration` by walking React's fiber tree. That
  discovery is the part most likely to break on a ZCode upgrade. After an
  upgrade: `node desktop-bridge.mjs doctor <sess_id> <folder>` (reads only).
- State lives in `~/.local/state/herdr-zcode-desktop/`.

## Update

If you installed from this git checkout:

```bash
herdr-zcode-desktop doctor    # says when this checkout is behind origin
herdr-zcode-desktop update    # git fetch and pull --ff-only
```

`update` refuses if the checkout has local changes. Tabs already open keep
the previous code until they are started again.

## Tests

```bash
bash test/run.sh
```

Nothing real is touched: a fake Herdr, a temporary session database, a fake
bridge.

Verified on macOS with ZCode Desktop 4.0.0 and Herdr 0.9.5.

## Limits

- One `here` starts at most 12 terminals (`HERDR_ZCODE_DESKTOP_MAX_TALKING`).
- A turn with nothing new for an hour, or a tool still marked running after
  six hours, reads as done (`HERDR_ZCODE_DESKTOP_STEP_FRESH_MS`,
  `HERDR_ZCODE_DESKTOP_TOOL_FRESH_MS`).
- Only text: no images, no tool output, no reasoning.
- A session whose folder is gone goes to one workspace called "ZCode Desktop".
- Move this repository and run `install` again.
- Not verified in Ovis. Answering a permission request from the tab is not
  implemented.

## License

MIT.
