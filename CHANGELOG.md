# Changelog

## Unreleased

- `doctor` now reaches ZCode Desktop and checks that every method a tab types
  through is still there, and points out a ZCode newer than the version this
  tool was checked with. `doctor <id>` also reads one session's models and
  approval modes.
- `desktop-bridge.mjs` is what the command runs, not something to run by hand:
  the README no longer asks for it.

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
