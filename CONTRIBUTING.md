# Contributing

## Run the tests

Use Node.js 22 or newer. The suite needs macOS, but not ZCode Desktop, Herdr, or
access to your sessions:

```bash
npm test
```

It uses a temporary session database, fake Herdr and fake bridge. All state,
settings and command directories are temporary. Do not run the suite against
your real ZCode database, `~/.zcode/cli/config.json`, or live Herdr workspaces.

## Change the code

Keep `desktop-bridge.mjs` as the only file that talks to ZCode Desktop. Its
private renderer API is the part most likely to break on a ZCode upgrade.
Conversation reads use the session database read-only.

A failed turn leaves nothing in that database, so a viewer asks ZCode
Desktop's task list whether the turn failed: through the passive `status` op,
shortly after a turn begins and again when a working turn's record has stood
still. `getTaskSnapshot` and `getTaskConfigOptions` make ZCode resume the
session, so nothing may poll them.

Add a regression check for behavior changes. User-facing commands, errors and
README examples should describe the resulting behavior, not the implementation
history. The README says what the tool does and what it touches; how it is
built — file names, private method names, polling intervals — belongs here or
in code comments.

For cleanup in tests, terminate only processes started by the suite, by PID or
process tree. Never use command-line pattern kills: real viewers can have the
same script name and similar session prefixes.

## Verify a ZCode upgrade

Check `schema_migration` and the columns used from the session database, run the
suite, run `herdr-zcode-desktop doctor`, then verify bridge operations on a
throwaway Desktop task. Do not send prompts, approvals, model changes or mode
changes to a user's existing session. The runtime log at
`~/.zcode/cli/log/zcode-<date>.jsonl` contains detailed turn failures. When all
of it holds, set `VERIFIED_WITH` in `herdr-zcode-desktop.mjs` and the verified
list in the README to the new version.

## Release policy

Releases follow this tool's changes, not ZCode Desktop's version numbers. A
release names the ZCode Desktop versions it was verified with; it does not
reuse those versions as its own.

- A ZCode upgrade that needs no compatibility change does not cause a release.
  Update the verified version on `main` and, when useful, the latest release's
  compatibility notes.
- A compatibility fix or another bug fix is a patch release.
- A new backward-compatible user capability is a minor release.
- Documentation, tests and verification-only changes do not cause a release by
  themselves.
- Call out breaking user-facing changes prominently; after 1.0, they require a
  major release.

GitHub Releases are the versioned distribution. Do not publish to npm unless
the project owner explicitly asks for that.

## Commits

Keep commits focused, with short imperative subjects. Do not include tokens,
session contents, personal paths, machine names or throwaway task IDs in the
repository.
