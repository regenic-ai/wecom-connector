# Changelog

## [0.1.2] - 2026-12-14

The install form stores the bot secret in the keychain. A pasted secret is no longer dropped before it can be saved.

## [0.1.1] - 2026-12-14

The install form lists groups that have @mentioned the robot and direct chats that have already messaged it. The list is read from the local inbox and does not open a second long connection.

## [0.1.0] - 2026-12-14

First release. New messages are pushed over the WeCom long connection. History from before the connection opens is not backfilled.
