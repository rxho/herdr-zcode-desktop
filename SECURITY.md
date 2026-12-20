# Security

## Report a vulnerability

Report security issues privately through the repository's
[Security page](https://github.com/rxho/herdr-zcode-desktop/security). Do not
include session conversations, credentials, tokens, or other private data in a
public issue.

## Security model

- The session database is opened read-only.
- Sending, stopping, approval answers, new sessions and setting changes happen
  only through explicit user actions in a tab or command.
- Desktop control uses private renderer APIs through a loopback Node inspector.
  The bridge closes the inspector afterwards when it opened it.
- ZCode hooks are required for live state. Install refuses to enable the global
  switch over other disabled hooks; uninstall restores it only when safe.
- The tool has no telemetry. Session conversations stay on the machine; model
  requests are made by ZCode Desktop under its own account and settings.

Treat session IDs, transcripts and configuration backups as private when
reporting bugs. The test suite uses fake data and must never be pointed at real
session state.
