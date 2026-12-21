# MomoSend

A WhatsApp-style messaging app built as a learning project, with real system design under the hood — not just a CRUD demo.

## Status

Planning. Nothing implemented yet.

See [PLAN.md](PLAN.md) for the learning and building course, and [docs/system-design-primer.md](docs/system-design-primer.md) for the system design concepts it teaches.

## Shape

A 1:1 P2P messenger. Devices talk directly when they can, and a self-hosted local server holds messages while a peer is offline or unreachable.

## Goal

Explore what makes chat genuinely hard to build well: delivery and read receipts, presence, offline sync, multi-device fan-out, and message ordering.

## License

TBD
