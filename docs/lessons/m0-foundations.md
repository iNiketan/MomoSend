# M0 lesson: How systems are designed, and project setup

This is the first lesson of the course. It has almost no code. That is on purpose. Most bad systems were decided before the first line of code was written: unclear requirements, guessed sizes, no agreement on what a message even is, and tools chosen because they sound impressive.

By the end of this lesson you should be able to turn an idea into requirements, estimate its size with arithmetic, sketch its parts, and write down the first version of its protocol. Then you will set up an empty repo that proves the toolchain works.

Read primer sections 1, 2, 3, and 8 first or alongside this lesson.

## 1. The design loop

System design is not a list of technologies. It is a loop you run until the design is clear enough to build.

1. Write down requirements. What must the system do, and how well?
2. Estimate size. How many users, messages, bytes, and open connections?
3. Sketch components and the path a message takes through them.
4. Find the bottleneck, the resource that runs out first.
5. Make a tradeoff, write it down, and expect to revisit it when you measure something.

A design is good when it fits its constraints. A design that ignores constraints is just a diagram.

### Functional and non-functional requirements

Functional requirements describe behavior. "Alice can send Bob a text message." "Bob receives it after coming back online."

Non-functional requirements describe quality. "A message accepted by the server survives a restart." "The server cannot read message bodies after M4." "Delivery takes under five seconds when both users are online." "The system runs on one local machine."

Non-functional requirements shape architecture more than features do. Look at the chain from requirement to design in MomoSend:

| Requirement | What it forces in the design |
| --- | --- |
| A message must not be silently lost | Store before acknowledging, keep an outbox on the sender, retry until acked, deduplicate |
| Server must not read message bodies (from M4) | Keys live on devices, server stores ciphertext, no server-side search or previews |
| Works when a peer is offline | A durable mailbox on the server, plus a client that fetches on reconnect |
| Works when both peers are online, without server bandwidth | Direct P2P data channel, with a fallback when direct fails |
| Must scale out later and survive one app server dying | Shared state in Postgres and Redis, stateless HTTP handlers, load balancer health checks |
| Runs on a local server I own | Small operational footprint at first, one database, Docker Compose for the scaled version |

Two habits make requirements useful.

Make non-functional requirements measurable. "Fast" is not a requirement. "p95 store latency under 200 ms on the local server" is a number you can test later in M8. "Reliable" becomes "an accepted message is still delivered after the server restarts, and never appears twice."

Separate v1 from later. MomoSend v1 is one-to-one text messages on devices you control. Groups, attachments, calls, push notifications, and multiple devices per account are explicitly out of scope. Writing down what you are not building prevents half-finished features from weakening the core.

Your `docs/requirements.md` can be short. Here is a shape that works:

```markdown
# MomoSend requirements

## Problem
One or two sentences: what problem and for whom.

## Main flows
- Alice sends Bob a message while Bob is online.
- Alice sends Bob a message while Bob is offline; Bob receives it when he returns.
- Alice sees whether the message was delivered and read.

## Functional requirements (v1)
- Numbered list, each a single testable behavior.

## Non-functional requirements (v1)
- Durability: ...
- Latency targets: ...
- Privacy: ...
- Operations: ...
- Out of scope for v1: ...
```

Write the latency and retention targets as your own choices. If you do not have a strong opinion yet, pick a starting number and mark it as provisional. You will test it in M8.

## 2. Estimate size before choosing tools

Estimating is arithmetic with stated assumptions. The goal is not precision. The goal is to know whether a design needs one server or fifty, and which resource runs out first.

The method for a messenger:

1. Write assumptions: users, messages per user per day, peak multiplier, fraction online, bytes per message, control messages per message.
2. Compute average messages per second: users times messages per day, divided by 86,400 seconds.
3. Multiply by the peak factor for peak messages per second.
4. Compute storage: messages per day times bytes per message, then per year.
5. Compute concurrent connections: users times fraction online.
6. Multiply by control overhead: every message also produces acknowledgements and receipts.

Here is the medium-size case worked out, with 100,000 users, 40 messages per day each, peaks at 3x average, 10 percent online, and 1 KB per stored message:

- Messages per day: 100,000 x 40 = 4,000,000.
- Average per second: 4,000,000 / 86,400 = about 46.
- Peak per second: 46 x 3 = about 139.
- Concurrent online users: 100,000 x 0.10 = 10,000 open connections.
- Storage per day: 4,000,000 x 1 KB = 4 GB.
- Storage per year: 4 GB x 365 = about 1.46 TB.

Now read the result. About 139 message writes per second at peak is comfortable for one Postgres primary. Ten thousand WebSockets fit on one or two app servers if each connection costs tens of kilobytes of memory. The first real constraint is not writes. It is storage growth and the fact that one machine is a single point of failure. A load balancer with two app servers and a replicated database starts to make sense for availability, not throughput.

The full three-size table is in primer section 8. Copy the assumptions into `docs/design/000-capacity.md` and recompute with your own numbers. Later, in M3 and M6, you will replace guesses with measured values. The control message multiplier of 3 is a guess until you count real acks and receipts.

### What breaks first

For each size, name the resource that fails first and the smallest change that buys the next 10x.

| Size | Likely first limit | Smallest useful fix |
| --- | --- | --- |
| 1,000 users | No load problem. A crash or lost laptop loses the service | Backups, restart policy |
| 100,000 users | Availability of one box; storage growth | Second app server behind a load balancer, database backups, retention policy |
| 10,000,000 users | Connection memory, database write throughput, coordination across many servers | Many app servers, shared presence and pub/sub, partitioned and replicated database, retention as a product decision |

A good answer names the bottleneck and shows the arithmetic. "Use Redis" is not an answer. "At one million connections, heartbeat writes would be 33,000 per second, so heartbeats must never touch Postgres" is an answer.

## 3. From requirements to components

MomoSend has one client type, one server the user owns, and one optional direct path between devices. The server has three jobs, and the course builds them in this order.

| Server role | What it does | Built in |
| --- | --- | --- |
| Mailbox | Accepts a message from Alice, stores it durably, hands it to Bob when he connects or reconnects | M1 |
| Signaling | Helps two online devices find each other so they can open a direct connection | M2 |
| Relay | Forwards a message between two online devices when a direct connection is impossible | M2 and M6 |

```
                    direct path: WebRTC data channel
             +---------------------------------------------+
             |                                             |
       Alice's device                                Bob's device
             |                                             |
             +-------------+                 +-------------+
                           |  signaling      |
                           |  relay / mailbox
                           v                 v
                 MomoSend server on your local machine
```

Why build the mailbox first? Because it is the safety net. A direct connection is fast and cheap, but it has no memory. When Bob closes his laptop, only the mailbox can hold the message. If you build P2P first, you will discover the hard reliability problems later, on top of a protocol you already froze.

In M6 the single server becomes several app servers behind a load balancer. The three roles stay the same. The mailbox moves to a shared Postgres, presence moves to Redis, and the in-process notification between a socket and a handler becomes a Redis publish/subscribe hop.

## 4. Designing the envelope and the first protocol messages

A protocol is just an agreed set of messages with agreed fields. You need the first version now so server and client can be written separately.

The most useful split early is envelope versus body.

```json
{
  "id": "01JFA8Z3K4N9R2T7W6Y5X4V3B2",
  "from": "device-alice-7f3a",
  "to": "device-bob-91c2",
  "sent_at": 1766000000000,
  "kind": "message",
  "body": "see you at 6"
}
```

Each field has a job:

- `id`: generated by the sender before the first send attempt. It is the idempotency key. Every retry, and every copy sent over another path, reuses the same id. Sortable ids such as UUIDv7 or ULID make debugging easier.
- `from` and `to`: device ids. They are routing information, not secrets. The server needs them, so they stay visible to the server even after encryption.
- `sent_at`: the sender's wall clock in milliseconds. Useful for showing time in the UI. Do not use it to order messages, because device clocks drift and users can change them.
- `kind`: the message type. It starts as `message` and grows later: acks, receipts, typing indicators, signaling messages.
- `body`: the content. Plaintext in M1 to M3 so you can debug. After M4 it becomes a container holding a nonce and ciphertext in the same envelope.

The server adds its own fields that are not part of the client envelope: `server_seq`, `stored_at`, `delivered_at`, `read_at`. Keeping client fields and server bookkeeping separate makes it clear what is trusted (server state) and what is a hint (client timestamps).

Name the first four protocol operations:

| Operation | Direction | Meaning |
| --- | --- | --- |
| Register device | Client to server, once | "Here is my device id and token, remember me" |
| Send message | Client to server | "Store this envelope; I keep retrying until you acknowledge" |
| Fetch pending | Client to server | "Give me undelivered messages for me after cursor X" |
| Ack message | Client to server, after local save | "I have this message durably; you can mark it delivered" |

Later modules add operations without changing the envelope shape. M2 adds signaling: offer, answer, ICE candidate, bye. M3 adds recipient delivery ack and read receipt. When you design a new message type, give it an id, a sender, a recipient, and clear rules about what an ack means.

## 5. Decisions and ADRs

An architecture decision record, or ADR, is a short file that captures one choice you might regret reversing. Put them in `docs/adr/0001-something.md`. A useful format has four parts:

```markdown
# 0001: Use TypeScript for server and client

## Context
What problem or constraint forced a decision?

## Decision
What we chose.

## Alternatives considered
What else we looked at, and why we did not pick it.

## Consequences
What becomes easier, what becomes harder, and what we accept.
```

Write ADRs for choices such as the stack, SQLite then Postgres, Redis for pub/sub instead of Postgres `LISTEN/NOTIFY`, and least connections as the WebSocket balancing algorithm. Do not write one for every file name or style rule.

Two tradeoffs are worth recording in M0 even though they follow from the course:

- Fallback first, direct path second. The mailbox is the source of truth; P2P is an optimization that reduces server load and latency when it works.
- Single local server is accepted as a single point of failure during learning. You will name the SPOF in M1 and add redundancy in M6.

## 6. What the skeleton should include

In M0, the code is almost a placeholder. The goal is a loop you trust.

```
server/     one Fastify process with a health endpoint
client/     one page that shows "server reachable" or "server unreachable"
shared/     envelope types and protocol constants used by both sides
docs/       requirements, architecture, ADRs, notes, design labs, lessons
scripts/    build-reading.mjs and helpers
```

Checks that should run on every push: format check, lint, typecheck, and tests. Keep CI fast. A healthy loop takes under a minute at this stage. When you add a test for the first real endpoint in M1, CI already catches regressions.

The health endpoint answers one question: can the server process respond? Return something small like `{"status":"ok"}`. Have the client poll it every few seconds and show the result. This tiny loop exercises the browser, the network, the server, and your build tooling before any message logic exists.

In `shared/`, define the envelope type once and import it in both server and client. When the server later accepts a new `kind`, the compiler helps both sides stay in sync. That is a small taste of why a single language across the stack was the recommended default.

## 7. Design lab guide

For `docs/design/000-capacity.md`, answer four questions:

1. What are my assumptions, written as a list with units?
2. What are average and peak messages per second, concurrent connections, and storage per year for 1,000, 100,000, and 10,000,000 users?
3. For each size, what breaks first, and what is the smallest change that buys the next 10x?
4. Which single requirement would I relax first under pressure, and what would users notice?

A good answer fits on one or two pages, shows the arithmetic, and labels guesses as guesses. You will revise the document in M3 and M6 with measured numbers, so write it in a way that is easy to update.

## Check yourself

Tick each item when you can answer without looking. The answer guide is below.

- [ ] I can explain the difference between a functional and a non-functional requirement and give one of each for MomoSend.
- [ ] I can estimate average messages per second, peak messages per second, and storage per year for 100,000 users with stated assumptions.
- [ ] I can explain the envelope and why routing fields stay readable after encryption while the body does not.
- [ ] I can name the three server roles in build order and say why the mailbox comes first.
- [ ] I can describe what goes into an ADR and when to write one.
- [ ] I can say what breaks first at 1,000, 100,000, and 10,000,000 users.

### Answer guide

1. Functional requirements describe behavior, such as "Alice can send Bob a text message while Bob is offline." Non-functional requirements describe qualities with targets, such as "an accepted message survives a server restart" or "p95 store latency under 200 ms."
2. 100,000 x 40 = 4,000,000 messages per day. Divided by 86,400 is about 46 per second average. At 3x peak, about 139 per second. At 1 KB each, 4 GB per day and about 1.46 TB per year. Multiply by the control overhead when you count acks and receipts.
3. The envelope holds routing information: message id, sender, recipient, kind, timestamp. The server needs that to route and deduplicate. The body is the content. After M4 the client replaces the body with a nonce and ciphertext, so the server can route without reading.
4. Mailbox first (M1): durable store-and-forward. Signaling second (M2): helps peers connect directly. Relay third (M2 and M6): forwards traffic when direct fails. The mailbox comes first because it is the only role that can hold a message while the recipient is offline, and it remains the source of truth when the other two exist.
5. Context, decision, alternatives, consequences. Write one for a choice that is expensive to reverse or that future you will question, such as the stack, database, balancing algorithm, or trust model.
6. At 1,000 users, nothing load-related breaks; the risk is losing the only machine and its data. At 100,000 users, a single server's availability and storage growth are the first pressures. At 10,000,000 users, connection memory, peak database writes including control messages, coordination across servers, and storage cost dominate.

If any answer felt shaky, reread the matching section and then return to the M0 tasks in the course.
