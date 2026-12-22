# Native queued recovery qualification

## Evidence

The bounded host qualification for issue 105 passed on the trusted iMac at
[f7d7db1eb3d3b4c4b2f2039a31cc5ef21bde9e3f](https://github.com/agentic-delivery-lab/agentic-delivery/commit/f7d7db1eb3d3b4c4b2f2039a31cc5ef21bde9e3f).
The [owner's evidence](https://github.com/agentic-delivery-lab/agentic-delivery/issues/105#issuecomment-7869980616)
records one pass, zero failures and `ADL105_COMPLETE` after cleanup. The
[composed controller validation](https://github.com/agentic-delivery-lab/agentic-delivery/actions/runs/50502834259)
passed at `8cb5fb857c50f2b73ff812327449fb25fed91315`.

| Evidence | Value |
| --- | --- |
| Runtime SHA-256 | `908074062f63fb9c612b62988088a83252b04ec05f991dec05058b55a9ebc590` |
| PostgreSQL image ID | `4b444e65387d720c34e85ca9a6ae6b1c232d0d02d23f874dbaf8779a34c35359` |
| Local test log SHA-256 | `daac3dbc7e0a57d54204cbee3cbe39fa573fb6258cfeb84dbb3e409f79090cff` |

The real systemd supervisor launched two isolated units. The signed host
admission and journal settled for both attempts. PostgreSQL rejected the stale
fence, retained consumption across attempts and showed no remaining execution
owner. The supervised implementation file was written and read back. Both
transient units were inactive and unloaded, and the temporary host directory
was removed.

## Scope and reproduction

The model protocol and GitHub endpoints were fixtures. The test made no live
model turns or GitHub writes and did not activate production. This evidence does
not grant production runtime admission. The original qualification commit is
retained in the merge history so its exact source remains inspectable.

The normal test suite exercises the composed fixture test. The additional
`tests/helpers/run-native-queued-host.py` launcher is a privileged, opt-in
host qualification. It requires a signed-in non-root Linux user with a live
systemd user session, the checkout's frozen dependencies, systemd, Podman,
PostgreSQL image access, and sudo. It refuses to run over existing system-wide
runtime authority. Review the launcher and the current host state before any
separately authorized run. It requires the exact clean commit as its argument.
The original evidence applies to the recorded commit, not automatically to a
later version. Do not publish private logs, credentials or signing keys.
