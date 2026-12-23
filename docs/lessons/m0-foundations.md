# M0 lesson: How systems are designed, and project setup

M0 has almost no code on purpose. You learn the design loop, then leave behind five small artifacts: requirements, an architecture sketch, a capacity estimate, a stack decision, and a repo skeleton that runs.

![The design loop: requirements, estimate, sketch, bottleneck, tradeoff, then repeat](figures/m0-design-loop.svg)

::: key
**System design is a loop, not a list of tools.** You write requirements, estimate size, sketch parts, find the bottleneck, make a tradeoff, and repeat. A design is good when it fits its constraints.
:::

## 1. Requirements: what and how well

Functional requirements describe behavior. Non-functional requirements describe quality with a number. Non-functional requirements shape architecture more than features do.

| Requirement | What it forces in the design |
| --- | --- |
| A message must not be silently lost | Store before ack, sender outbox, retries, dedupe |
| The server must not read message bodies (from M4) | Keys stay on devices, server stores ciphertext, no server-side search |
| Works when a peer is offline | Durable mailbox on the server, fetch on reconnect |
| Works online without server bandwidth | Direct P2P data channel, with fallback when direct fails |
| Must scale out and survive one app server dying | Shared Postgres and Redis, stateless handlers, load balancer |
| Runs on my own local server | Small footprint at first, Docker Compose for the scaled version |

::: flow
1. Requirement | "An accepted message survives a restart"
2. Design choice | Save the row before acking; keep a sender outbox; retry with the same id
3. Proof later | M3 kills the server mid-send and the retry converges
:::

::: try
**Write NFRs as numbers.** "Fast" is not a requirement. "p95 store latency under 200 ms" and "undelivered mail expires after 7 days" are numbers you can test in M8. Pick provisional values now.
:::

## 2. Estimate before choosing tools

Estimating is arithmetic with stated assumptions. Here is the medium-size case: 100,000 users, 40 messages per day each, peaks at 3x average, 10 percent online, 1 KB per stored message.

::: cards
100,000 users | 40 messages per day each
~46 messages/sec | 4,000,000 per day ÷ 86,400
~139 messages/sec peak | at 3x average
10,000 open sockets | 10 percent online
4 GB per day | 1 KB per message
~1.46 TB per year | before control messages and replicas
:::

Now ask what breaks first at each size.

| Size | Likely first limit | Smallest useful fix |
| --- | --- | --- |
| 1,000 users | A crash loses the only machine | Backups, restart policy |
| 100,000 users | Single-machine availability, storage growth | Second app server behind LB, backups, retention |
| 10,000,000 users | Connection memory, write throughput, coordination | Many app servers, shared presence, partitioned database |

::: warn
**Control messages multiply everything.** Acks, receipts, and retries add roughly 3 network messages per user message. The multiplier is a guess until M3; replace it with a measured number.
:::

## 3. Three server roles, one picture

MomoSend has two paths: direct between devices when possible, and through your server when not. The server gets three jobs, built in this order.

::: flow
1. Mailbox (M1) | Store a message durably, hand it over when the recipient connects
2. Signaling (M2) | Help two online devices exchange what they need to connect directly
3. Relay (M2, M6) | Forward traffic when a direct connection is impossible
:::

::: key
**The mailbox comes first because a direct connection has no memory.** When Bob's phone sleeps, only the mailbox can hold Alice's message.
:::

## 4. The envelope and the first protocol messages

A protocol is an agreed set of messages with agreed fields. Split every message into an envelope the server can route and a body only the recipient should read.

```json
{
  "id": "msg-001",
  "from": "device-alice",
  "to": "device-bob",
  "sent_at": 1766000000000,
  "kind": "message",
  "body": "see you at 6"
}
```

![Envelope versus body: the server reads routing fields but the body becomes a locked box in M4](figures/m0-envelope.svg)

| Operation | Meaning |
| --- | --- |
| Register device | "Remember this device id and token" |
| Send message | "Store this envelope; I retry with the same id until you ack" |
| Fetch pending | "Give me undelivered messages for me after cursor X" |
| Ack message | "I saved it locally; you can mark it delivered" |

::: cards
`id` | Sender-generated idempotency key; same on every retry and every path
`from`, `to` | Device ids; routing information the server needs
`sent_at` | Display hint only; device clocks drift, so never sort by it
`body` | Plaintext while you debug; after M4 a nonce and ciphertext
:::

## 5. ADRs and what "done" looks like

Record choices that are expensive to reverse in `docs/adr/` using four parts: Context, Decision, Alternatives, Consequences. Write ADRs for the stack, SQLite then Postgres, Redis pub/sub, and the balancing algorithm. Skip them for file names and style rules.

::: cards
Platform | Android app only, React Native + Expo development build in TypeScript (proposed default, confirm in M0). No iOS or web client
Repo skeleton | `server/`, `client/`, `shared/`, `docs/`, `scripts/`
Shared types | The envelope type lives once in `shared/` and both sides import it
Health loop | Server `/health` returns `{"status":"ok"}`; Android app shows reachable or unreachable with a configurable server URL
CI | Format, lint, typecheck, tests on every push; keep it under a minute
:::

::: lab
**Design lab before M1.** In `docs/design/000-capacity.md`, fill the three-size table for 1,000, 100,000, and 10,000,000 users. Show the arithmetic, name what breaks first at each size, and say which requirement you would relax first under pressure.
:::

::: warn
**Common traps.** Picking tools before requirements. Leaving NFRs vague. Skipping the estimation step and jumping to "web scale" components. Building auth or message logic in M0.
:::

## Check yourself

- [ ] I can explain the difference between a functional and a non-functional requirement and give one of each for MomoSend.
- [ ] I can estimate average messages per second, peak messages per second, and storage per year for 100,000 users with stated assumptions.
- [ ] I can explain the envelope and why routing fields stay readable after encryption while the body does not.
- [ ] I can name the three server roles in build order and say why the mailbox comes first.
- [ ] I can describe what goes into an ADR and when to write one.
- [ ] I can say what breaks first at 1,000, 100,000, and 10,000,000 users.

::: answer
1. Functional: "Alice can send while Bob is offline." Non-functional: "an accepted message survives a server restart" or "p95 store latency under 200 ms."
2. 100,000 × 40 = 4,000,000 per day ÷ 86,400 ≈ 46/s; at 3x ≈ 139/s. 1 KB each gives 4 GB/day and ≈ 1.46 TB/year.
3. The envelope carries routing and dedupe fields the server needs. The body is the content; after M4 it is a nonce plus ciphertext, so routing works without reading.
4. Mailbox first (durable fallback), signaling second (help peers meet), relay third (forward when direct fails). Without the mailbox, an offline recipient loses messages.
5. Context, decision, alternatives, consequences. Write one for a choice that is costly to reverse.
6. 1k: machine failure and data loss. 100k: availability of one box and storage growth. 10M: socket memory, peak writes with control messages, coordination, and storage cost.
:::
