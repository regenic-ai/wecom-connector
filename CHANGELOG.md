# Changelog

## [0.1.9] - 2026-12-17

`@regenic/connector-contract` and `@regenic/plugin-host` come from the kernel again. The package no longer ships its own copy.

## [0.1.8] - 2026-12-15

The package now includes `@regenic/connector-contract` and `@regenic/plugin-host`. Market install no longer leaves them as peers, so the driver can load.

## [0.1.7] - 2026-12-14

A dropped long connection cleared the signed-in flag. The next read called connect() again, and the SDK ignored that call because the session was already open, so the read waited for a sign-in event that does not fire twice. Messages stayed in the local cache and never reached the workbench. The connector now keeps reading that cache while the SDK owns the connection.

## [0.1.6] - 2026-12-14

A WeCom message is stored on the group, not on the message id. The session id is the group id, and the title is the group name from `wecom-cli`. Replies can then reach that group.

## [0.1.5] - 2026-12-14

Login no longer depends on the `script` command. The kernel already owns a terminal, so `script` dropped the Bot ID and Secret before `wecom-cli` could read them. The connector now opens its own terminal and writes the saved credentials there.

## [0.1.4] - 2026-12-14

The connector signs `wecom-cli` in with the bot id and secret already saved for the installation. `wecom-cli auth init --manual` only reads those two values from a terminal, so the connector supplies them. Conversation names then come from that login.

## [0.1.3] - 2026-12-14

Conversation names come from `wecom-cli`. The connector installs that CLI with itself and reads `chat_name` from the recent sessions the robot has already talked with. The long-connection callback still has no group name.

## [0.1.2] - 2026-12-14

The install form stores the bot secret in the keychain. A pasted secret is no longer dropped before it can be saved.

## [0.1.1] - 2026-12-14

The install form lists groups that have @mentioned the robot and direct chats that have already messaged it. The list is read from the local inbox and does not open a second long connection.

## [0.1.0] - 2026-12-14

First release. New messages are pushed over the WeCom long connection. History from before the connection opens is not backfilled.
