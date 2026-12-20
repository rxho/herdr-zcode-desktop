# herdr-zcode-desktop

[![Tests](https://github.com/rxho/herdr-zcode-desktop/actions/workflows/test.yml/badge.svg)](https://github.com/rxho/herdr-zcode-desktop/actions/workflows/test.yml)

ZCode Desktop sessions in Herdr, by folder. Open a project, run one command,
and that folder's sessions are tabs you can read and type into — the turn
still runs in the Desktop app.

```bash
cd ~/code/my-app
herdr-zcode-desktop
```

```text
Fix the login form                     w2:p3    ready
Investigate flaky tests                w2:p4    live

herdr-zcode-desktop: 2 of 2 session(s) of /path/to/my-app in workspace "my-app", those of the last 7 day(s); type in a tab to talk
```

`live` is open in ZCode right now. `ready` is finished; the first message
resumes it.

Requires **macOS**, [Herdr](https://herdr.dev) **0.9.5+**, ZCode Desktop, and
Node.js 22+. Third-party; not affiliated with either. Sending into a session
uses private Desktop internals and can break when ZCode updates.

## Install

```bash
git clone https://github.com/rxho/herdr-zcode-desktop.git
cd herdr-zcode-desktop
node herdr-zcode-desktop.mjs install
```

Puts `herdr-zcode-desktop` on PATH and registers a small hook in
`~/.zcode/cli/config.json` so a tab you opened can follow live state. ZCode
hooks must be enabled for this to work. If other hooks are present while the
global switch is off, install refuses instead of enabling them for you. Set
`"hooks.enabled": true` yourself if that is acceptable, then run install again.

Uninstall removes only this tool's registrations and command. If the installer
enabled hooks, it restores the switch only when no other hooks would be
disabled.

```bash
herdr-zcode-desktop doctor      # node, Herdr, session database, hooks, command, ZCode Desktop, git
herdr-zcode-desktop uninstall
```

## Commands

Run these in the folder you care about, or pass a session id (the first
characters are enough).

| | |
|---|---|
| *(no subcommand)* | this folder's sessions as tabs (last 7 days, or `--all` / `--days N`) |
| `--resume <id>` | resume one session, with its tab in front |
| `new "first message"` | start a session in ZCode Desktop in this folder, and open it |
| `list [folder]` | sessions, newest first |
| `show <id>` / `hide <id>` | add a tab without switching to it, or take it away |
| `doctor [id]` | check the install and ZCode Desktop; with a session, its models and approval modes too |
| `update` | `git fetch` and fast-forward this checkout |
| `--help` / `--version` | command help / package version |

## Keys

The last row of the tab is an input line:

```text
  ⚙ Bash · run tests — npm test
Done, it works.
● idle › type here
```

| | |
|---|---|
| type, **Enter** | send to the Desktop session |
| **Esc** | stop the running turn |
| **Ctrl+C** | stop while a turn runs; leave when idle |
| **Ctrl+D** | leave; the conversation stays in the tab |
| **Ctrl+O** | choose a provider and model |
| **Ctrl+P** | choose the approval mode |
| **↑ / ↓** | earlier prompts |
| paste | line breaks are kept |

When ZCode asks for approval, the tab lists the same options as Desktop:

```text
● blocked High risk tools require explicit approval [1] Allow once [2] Always allow in this … [3] Deny ›
```

Press the number next to an option. Nothing is approved until you choose.

Ctrl+O lists the available providers and models. Ctrl+P lists the approval
modes; choose **Full access** (`yolo`) to run tools with fewer confirmations.
Both lists mark the current one and support ↑↓ and Enter, or a number key. Esc
closes the list without changing anything.

The tab reports what ZCode says afterwards, not only that the request was
accepted. ZCode Desktop 4.2.0 and 4.2.1 answer **Plan mode** with ok and keep
the old mode; the tab then says so:

```text
✗ ZCode did not switch to Plan mode; it is still Ask before changes
```

A turn that failed in ZCode reads `error`: nothing is running, and typing sends
again. ZCode's record of a failed turn says nothing about why; ZCode Desktop
has the task as failed.

```text
● error the last turn failed in ZCode; nothing is running ›
```

## After a ZCode upgrade

```bash
herdr-zcode-desktop update
herdr-zcode-desktop doctor
```

`update` fast-forwards this checkout (`fetch` + `pull --ff-only`) and refuses
if you have local changes. `doctor` then reaches ZCode Desktop and checks that
every method a tab types through is still there:

```text
  ok    ZCode Desktop     4.2.1, running
  ok    bridge            7 of 7 methods; 12 session(s) of ~/code/my-app listed
  note  session           not checked: herdr-zcode-desktop doctor <id> also reads one session's models and approval modes (ZCode resumes it)
```

That check reads the task list only: nothing is sent and no session is
resumed. A ZCode newer than the version this release was checked with is
pointed out. If the `bridge` line fails, reading conversations still works;
typing into a tab does not, until this tool is updated. `doctor <id>` also
reads one session's models and approval modes, as Ctrl+O and Ctrl+P do.

Tabs already open keep the previous code until you open them again.

## How it works

Each session is a Herdr tab in the workspace of its folder (the workspace
whose first pane was opened there, or whose label is the folder name). The
conversation is read from `~/.zcode/cli/db/db.sqlite` (read-only). Send, stop,
approval answers and new go through `desktop-bridge.mjs`, which reaches the
Desktop window's own `sendPrompt` / `stopGeneration` / `respondPermission` /
`setModel` / `setMode` — the step most likely to break on an upgrade.

A failed turn leaves nothing in that database, so a tab asks ZCode Desktop's
task list whether the turn failed. That read changes nothing and resumes no
session; a tab asks once shortly after a turn begins and again when a working
turn's record has stood still for two minutes.

State lives in `~/.local/state/herdr-zcode-desktop/`.

## Tests

```bash
bash test/run.sh
```

A fake Herdr, a temporary session database, a fake bridge. Nothing on the
machine is touched. Verified on macOS with ZCode Desktop 4.0.0, 4.1.2, 4.2.0
and 4.2.1, and Herdr 0.9.5.

## Limits

- The folder command opens at most 12 interactive tabs in one run
  (`HERDR_ZCODE_DESKTOP_MAX_TALKING`); `--resume <id>` still works for the rest.
- Text only: no images, tool output, or reasoning.
- A session whose folder is gone lands in a workspace named "ZCode Desktop".
- Move this checkout and run `install` again.
- Not tried in Ovis.

## Contributing

See [Contributing](CONTRIBUTING.md), [Security](SECURITY.md), and the
[Changelog](CHANGELOG.md).

## License

MIT.
