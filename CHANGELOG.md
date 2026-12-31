# Changelog

## 0.2.0 — 2026-12-31

- Verified with ZCode Desktop 4.2.4: conversation rendering, hooks, new/send,
  Write approval, model and approval-mode switching, and stopping a running
  turn. Plan mode is still accepted but not applied; the tab reports that.
- `doctor` now reaches ZCode Desktop and checks that it still offers every
  call a tab makes, and points out a ZCode newer than the version this tool
  was checked with. `doctor <id>` also reads one session's models and approval
  modes.
- The README describes what the tool does and what it touches, not how it is
  built, and no longer asks for an internal file to be run by hand.

## 0.1.0 — 2026-12-20

Initial public release.

- Project ZCode Desktop sessions into interactive Herdr tabs, grouped by folder.
- Read conversation history, send prompts, interrupt turns, answer permission
  requests, switch provider/model and change approval mode.
- Resume a specific session with `--resume`, create a session with `new`, and
  manage projections with `show` and `hide`.
- Detect failed turns through Desktop's task list and report them as errors.
- Provide `doctor`, `update`, and a macOS test suite with fake Herdr, database
  and bridge.
- Preserve other ZCode hooks during install and uninstall; never clean up test
  processes by command-line pattern.

Verified with ZCode Desktop 4.0.0, 4.1.2, 4.2.0 and 4.2.1, and Herdr 0.9.5.
Desktop control uses private internals and may need changes after an upgrade.
