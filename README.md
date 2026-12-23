# MomoSend

A WhatsApp-style messaging app built as a learning project, with real system design behind it.

## Status

Planning. Nothing implemented yet.

## Read the course

Open these in a browser. They work offline and remember your progress and theme.

- [Course: learning and building plan](index.html)
- [Lessons M0 to M9](lessons/m0.html), linked from the Lessons section of the course. Each lesson is visual-first: diagrams, step flows, cards, short explanations, common mistakes, and check-yourself questions.
- [System design primer](primer.html)

The Markdown files ([PLAN.md](PLAN.md), [docs/system-design-primer.md](docs/system-design-primer.md), and [docs/lessons/](docs/lessons/)) are the source for these pages. After editing them, rebuild the HTML with `node scripts/build-reading.mjs` (requires pandoc).

## Shape

A 1:1 P2P messenger as an Android-only mobile app. Phones talk directly when they can, and a self-hosted local server holds messages while a peer is offline or unreachable. iOS and web clients are out of scope.

## Goal

Explore what makes chat genuinely hard to build well: delivery and read receipts, presence, offline sync, multi-device fan-out, and message ordering.

## License

TBD
