# MomoSend learning and building course

This course teaches system design by building MomoSend, a 1:1 peer-to-peer Android messenger with a self-hosted fallback server. You do not need prior system design knowledge. Each concept is introduced in plain language at the moment you need it, then used in code, then stretched in a design exercise.

Pair this file with [docs/system-design-primer.md](docs/system-design-primer.md). The primer explains the vocabulary: load balancing, state, queues, caching, consistency, failure, observability. Read sections 1 to 4 before module 0 and return to it as modules point to it. Every module also has a full lesson with explanations, worked examples, and check-yourself questions; see [Lessons](#lessons).

## How the course works

Every module has four parts.

1. Concept lesson. Before each task I explain what we are doing and why. You write a short note in `docs/notes/` in your own words.
2. Build tasks. Checkboxes in this file. We take them one at a time.
3. Design lab. A paper exercise or a small experiment about scale and failure. Some labs ask about 10 million users long before MomoSend has them. That is the point: you practice reasoning about systems bigger than the one on your laptop.
4. Teach-back. You explain the module's core idea to me without looking. I quiz you on the weak spots. A module is not done until you can pass this.

A few rules keep it honest.

- One module at a time. Do not start the next until the current one meets its definition of done.
- Tests belong to the module, not to a later cleanup pass.
- Decisions that are hard to reverse go in `docs/adr/` as a short note: what we chose, what we rejected, why.
- Numbers come from measurements or stated assumptions. "It will be fast enough" is not a design argument.
- If a task sprawls, cut scope and park the idea in the stretch list.

## Scope for v1

In scope:

- One-to-one text messages between two Android devices.
- Android-only client, sideloaded for testing. No iOS app and no web client.
- Each app install is one device with its own identity.
- Direct delivery over a peer-to-peer connection when both devices are online and reachable.
- Store-and-forward through your local server when the recipient is offline or direct fails.
- Delivery and read receipts.
- End-to-end encryption, so the server stores ciphertext it cannot read.
- The scaled version: several app servers behind a load balancer, shared Postgres and Redis, measured under load.

Out of scope for v1: group chats, attachments, voice and video calls, push notifications, multiple devices per person, iOS, a web client, app store release, federation.

## The system in one picture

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

The server has three jobs, and they arrive in this order during the build:

1. Mailbox: accept a message, store it, hand it over when the recipient connects.
2. Signaling: help two online devices find each other so they can connect directly.
3. Relay: forward a message when the devices cannot connect directly even though both are online.

## The scale ladder

MomoSend grows one rung at a time. Each rung adds one system design idea.

| Rung | What runs | New idea | Module |
| --- | --- | --- | --- |
| 0 | One process, SQLite, one client | Store-and-forward, idempotency | M1 |
| 1 | Single node with direct P2P, receipts, encryption, presence | Protocol design, delivery semantics, trust | M2 to M5 |
| 2 | Several app servers behind a load balancer, Postgres, shared Redis | Statelessness, load balancing, shared state, pub/sub | M6 |
| 3 | Replicas, partitions, cache, background queue | Data scaling, consistency tradeoffs | M7 |
| 4 | Hardened deployment with metrics, limits, backups, SLOs | Operations, failure, observability | M8 |
| 5 | Groups, media, push, multiple regions | Pick your own frontier | M9 |

We build rung 0 and rung 1 first, because a load-balanced system that loses messages is worse than a single server that does not. You still learn load balancing theory early from the primer, then apply it for real in M6.

## Recommended stack

This is the default if you have no strong preference. Confirm or replace it in module 0.

| Part | Choice | First used | Why |
| --- | --- | --- | --- |
| Language | TypeScript everywhere | M0 | One language for server, client, shared protocol types |
| Server | Node.js with Fastify | M0 | Small and easy to inspect |
| Database | SQLite via `better-sqlite3`, later Postgres | M1, M6 | Start with one file, feel the limits, then migrate |
| Client | Android app: React Native + Expo development build | M0 | Android only. One TypeScript codebase; native build needed for WebRTC. Confirm in M0 |
| Local storage | SQLite via `expo-sqlite`; secrets in Android Keystore via `expo-secure-store` | M1, M4 | Inbox and outbox on device; tokens and private keys outside plain storage |
| Realtime | WebSocket | M1 | Signaling, live delivery, presence |
| P2P | WebRTC data channels via `react-native-webrtc` | M2 | Native WebRTC inside the Android development build |
| Crypto | `libsodium-wrappers` or a React Native libsodium binding | M4 | Well-reviewed primitives, hard to misuse |
| Android push | FCM via Expo Notifications, generic wake-up only | M9, optional earlier | Wakes a backgrounded phone without exposing message content |
| Dev setup | Android Studio + SDK + adb, one emulator and two Android phones | M0 | Build, install, and test on real Android hardware |
| Shared state | Redis | M6 | Presence registry and pub/sub between app servers |
| Load balancer | HAProxy or Caddy | M6 | Both handle HTTP and WebSocket upgrades; HAProxy exposes algorithms directly |
| Load testing | k6 or autocannon | M6 | Measure p99 and error rate before claiming a scale |
| Containers | Docker Compose | M6 | Run Postgres, Redis, several app servers, LB on one machine |
| Tests | Vitest for server and shared packages; Jest Expo for the app | M0 | Server, protocol, and client tests in the same TypeScript toolchain |

Alternatives that also fit: native Kotlin with Android WebRTC, or Flutter with `flutter_webrtc`. iOS is not planned. Pick the client framework in M0 if you prefer.

## Roadmap at a glance

| # | Module | Working at the end | System design focus |
| --- | --- | --- | --- |
| 0 | How systems are designed, and project setup | Repo runs, CI is green, capacity estimate written | Requirements, estimates, tradeoffs |
| 1 | One server and the mailbox | Offline recipient gets queued messages | Request path, database basics, idempotency |
| 2 | Direct P2P and the server's role | Online peers talk directly, server as fallback | Signaling, NAT, STUN, TURN, fallback design |
| 3 | Reliable messaging | States, receipts, ordering, no duplicates | Delivery semantics, acks, retries, ordering |
| 4 | End-to-end encryption and trust | Server stores only ciphertext | Key exchange, trust models, metadata |
| 5 | Presence and live signals | Online status, typing, reconnects | Ephemeral state, liveness, reconnect storms |
| 6 | Load balancing and the realtime tier | Several app servers behind an LB, no lost messages when one dies | Load balancing, statelessness, shared state, pub/sub |
| 7 | The data layer at scale | Indexed, replicated, partitioned, cached data with benchmarks | Replication, sharding, caching, queues |
| 8 | Production readiness | Service survives failures, has limits, metrics, SLOs, backups | Auth, limits, observability, chaos, deployment |
| 9 | Stretch frontiers | Pick what interests you | Groups, media, push, multi-device, geo |

## Lessons

Each module has a visual lesson built around diagrams, step flows, cards, short explanations, common mistakes, and check-yourself questions. You can read ahead; the build tasks tell you when a concept is needed. Each lesson is linked from its module below.

| Module | Lesson | What it covers |
| --- | --- | --- |
| M0 | [How systems are designed](docs/lessons/m0-foundations.md) | Design loop, requirements, estimates, envelope, ADRs |
| M1 | [One server and the mailbox](docs/lessons/m1-mailbox.md) | Requests, SQLite schema, delivery semantics, idempotency, cursors |
| M2 | [Direct P2P and the server's role](docs/lessons/m2-p2p.md) | NAT, STUN, TURN, signaling, connection manager, fallbacks |
| M3 | [Reliable messaging](docs/lessons/m3-reliability.md) | State machine, ack layers, ordering, backoff, read receipts |
| M4 | [End-to-end encryption and trust](docs/lessons/m4-encryption.md) | AEAD, key exchange, safety numbers, forward secrecy, metadata |
| M5 | [Presence and live signals](docs/lessons/m5-presence.md) | Heartbeats, typing, reconnect storms, unread counts |
| M6 | [Load balancing and the realtime tier](docs/lessons/m6-load-balancing.md) | L4 and L7, algorithms, health checks, Redis fan-out, load tests |
| M7 | [The data layer at scale](docs/lessons/m7-data-at-scale.md) | Query plans, indexes, replication, sharding, caches, queues |
| M8 | [Production readiness](docs/lessons/m8-production.md) | Auth, rate limits, retention, observability, SLOs, chaos, backups |
| M9 | [Stretch frontiers](docs/lessons/m9-stretch.md) | Groups, attachments, push, multi-device, TURN, federation, geo |

---

## M0. How systems are designed, and project setup

Goal: learn the design loop, write down what MomoSend is, estimate its size, and get an empty loop running: server starts, client opens, CI checks every push.

Primer sections: 1, 2, 3, 8.

Lesson: [M0 lesson](docs/lessons/m0-foundations.md). Read it before starting the learn items below, or alongside them.

Learn:

- What system design is: turning requirements and constraints into components and tradeoffs. There is rarely one right answer, only answers that fit constraints.
- Functional requirements versus non-functional requirements. Latency, reliability, privacy, and cost are requirements too.
- Back-of-envelope estimation. Users, messages per second, storage per year, concurrent connections. Rough numbers with stated assumptions beat confident guesses.
- The components of a messaging system and which ones MomoSend needs now versus later. Most "web scale" tools are premature until a measurement asks for them.
- Single points of failure and why redundancy is a prerequisite for availability.

Build:

- [ ] Write `docs/requirements.md`: who sends what to whom, functional requirements, non-functional targets, explicit non-goals. Keep the client Android-only.
- [ ] Write `docs/architecture.md` with the diagram above and the three server roles.
- [ ] Write `docs/design/000-capacity.md` with estimates for 1,000, 100,000, and 10,000,000 users. State every assumption.
- [ ] Choose the stack. Record the choice and the rejected alternative in `docs/adr/0002-stack.md`.
- [ ] Set up the repo layout: `server/`, `client/`, `shared/`. `client/` is the Android app. Add format, lint, typecheck, and CI running them on every push.
- [ ] Set up Android tooling: Android Studio, SDK, JDK, adb, an emulator, and at least one physical Android phone.
- [ ] Add a health endpoint and an Android client screen that shows "server reachable" or "server unreachable". Make the server URL configurable per build.
- [ ] Use the minimal test identity: a username plus an auto-generated device token. No password, no recovery, no phone number.
- [ ] Define the message envelope: `id`, `from`, `to`, `sent_at`, `kind`, `body`. Keep routing fields separate from the body.
- [ ] Name the first protocol messages: register device, send message, fetch pending, ack message.

Design lab:

- Fill the capacity table for the three sizes: average messages per second, peak at 3x, concurrent connections at 5 to 10 percent online, storage per year at 1 KB per message.
- For each size, name what runs out first: CPU, memory, database writes, disk, network, or human attention. Propose the smallest change that buys the next 10x.
- Write one paragraph on which MomoSend requirement you would relax first under pressure, and what that would cost users.

Done when: a fresh clone installs and runs, CI is green, the Android app reaches the health endpoint, the envelope is written down, and the capacity doc has numbers with assumptions.

Can explain: why requirements come before technology, and what a bottleneck is.

---

## M1. One server and the mailbox

Goal: two clients chat through your local server. If the recipient is offline, the message waits and arrives on reconnect. No P2P yet. This is rung 0.

Primer sections: 2, 3, 5.

Lesson: [M1 lesson](docs/lessons/m1-mailbox.md). Read it before starting the learn items below, or alongside them.

Learn:

- The life of a request: client, HTTP, server handler, database, response. Where time goes and where failures hide.
- Stateless HTTP versus stateful WebSocket connections. Polling first keeps every moving part visible.
- Database basics: schema, primary key, index, transaction. Why SQLite allows one writer at a time and what that means under load.
- Store-and-forward. Sender outbox, server inbox, recipient ack after local save. Redelivery is expected, duplicates are not.
- Delivery semantics. At-most-once, at-least-once, and why "at-least-once plus dedupe" is the practical choice.
- Idempotency keys. A retried request must not create a second message.
- Cursors versus offsets for fetching pending messages.

Build:

- [ ] Device identity: on first run the client generates a device id and a secret token, stores them locally, and registers with the server.
- [ ] SQLite schema: `devices`, `messages` with id as primary key, sender, recipient, created time, body, delivered time, read time, and a server sequence number for fetch order.
- [ ] Send endpoint: the server stores a message once even if the same id arrives twice.
- [ ] Fetch endpoint: recipient asks for messages after a cursor and gets pending ones.
- [ ] Ack endpoint: recipient acks only after saving the message locally.
- [ ] Local client storage so an app restart does not lose delivered messages.
- [ ] Delivery notice by polling every couple of seconds, or a WebSocket push if you want it early.
- [ ] Integration test: Alice sends while Bob is offline. Bob connects and receives exactly one copy. Bob reconnects and receives nothing new.

Design lab:

- Draw the read path and the write path as arrows, with every place a message is stored at least once.
- Estimate rows per day and database size per year at 100,000 users. Add indexes for the fetch query and measure the query before and after.
- List every single point of failure in this setup and the smallest fix for each. Keep the list; you will reuse it.

Done when: the offline scenario passes as an automated test and works by hand between two Android clients (emulator plus phone, or two phones).

Can explain: what happens step by step when Bob is offline at send time, what "at-least-once" means for the receiver, and why the ack comes after local save rather than after display.

---

## M2. Direct P2P and the server's role

Goal: when both peers are online, messages travel directly between devices. The server sets up the connection. If the direct path fails, messages fall back to the server without user action. This is rung 1.

Primer sections: 3, 4, 7.

Lesson: [M2 lesson](docs/lessons/m2-p2p.md). Read it before starting the learn items below, or alongside them.

Learn:

- Peer-to-peer versus client-server. What direct connections save the server, and what they do not.
- Signaling versus data plane. The server helps set up a connection, then messages bypass it.
- SDP and ICE at a high level. Candidates, offer, answer. You do not need to memorize the format.
- NAT, hole punching, STUN and TURN. Direct connections are best effort. Symmetric NAT and strict firewalls block them.
- Fallback design. A direct channel has no memory. If Bob's phone sleeps or loses connectivity, only the mailbox can hold the message.
- Relay cost. A TURN or app relay pays for bandwidth and CPU for every byte it forwards, so the fraction of relayed traffic is a capacity number you must estimate.

Build:

- [ ] WebSocket signaling channel on the server: register, look up a peer, forward offer, answer, and ICE candidates.
- [ ] Establish a WebRTC data channel between two Android devices using `react-native-webrtc` in a development build. Send the same envelope format over it.
- [ ] Client connection manager: open a direct channel if possible, otherwise use the server. Every outgoing message goes through this one decision point.
- [ ] Fallback triggers: peer not registered, no direct connection within a few seconds, channel closes mid-session, direct channel open but peer stops acking.
- [ ] Persist before send. Save locally first, then attempt direct, then via server.
- [ ] Test across two networks, for example Wi-Fi and phone hotspot. Log the selected candidate pair types from `RTCPeerConnection.getStats()` to confirm which path was chosen.
- [ ] Optional: run coturn on your local server as a TURN relay and explain when it is needed.

Design lab:

- Assume 30 percent of connections need a relay. Estimate relay bandwidth for 10,000 concurrent users exchanging one 1 KB message every 10 seconds, plus receipts. State your assumptions.
- Draw the fallback decision as a flowchart. Mark the timer for "direct connection looks dead".
- List what still works and what stops working for each failure: server down, direct channel down, both down.

Done when: a direct connection works on the same Wi-Fi or LAN, blocking it makes the server path take over with no lost message, and both paths have tests.

Can explain: a message sent while the direct channel is open but the recipient puts the phone to sleep before reading. Where does it end up, and which path retries it?

---

## M3. Reliable messaging

Goal: every message has a visible state, arrives exactly once in effect, and stays in order per conversation.

Primer sections: 2, 5, 7.

Lesson: [M3 lesson](docs/lessons/m3-reliability.md). Read it before starting the learn items below, or alongside them.

Learn:

- Acknowledgement layers. Server receipt says nothing about the recipient reading the message.
- Sender sequence numbers beat wall-clock timestamps because clocks drift and devices lie.
- Ordering per conversation, and why global ordering is expensive and unnecessary.
- Timeouts, exponential backoff, and jitter. What a retry storm is and why jitter prevents one.
- What a read receipt actually claims: "a device opened the chat", not "the person read it".
- Control message amplification. Every user message produces several control messages, and estimates must count them.

Build:

- [ ] Sender-side state machine: queued, sent, delivered, read, failed. Show it in the UI as ticks.
- [ ] Two separate acknowledgements: server ack when stored, recipient ack when saved. Read receipt comes later, when the user opens the chat.
- [ ] Outbox with retries and capped exponential backoff plus jitter. Stop retrying on a terminal error such as a blocked recipient.
- [ ] Dedupe on receiver and server by message id. Test duplicate delivery.
- [ ] Per-conversation sequence number assigned by the sender. Receiver orders by it and holds a short buffer for early arrivals.
- [ ] Test matrix: both offline, lost ack, duplicate send, out-of-order arrival, burst of 50 messages, server restart mid-send.

Design lab:

- Count control messages per user message for the direct path and the server path. Update the M0 capacity estimate with the real multiplier.
- Draw the full message state machine, including lost acks and retries. Explain why dedupe must exist on both ends.
- Name the one piece of state that must never be lost on crash for the guarantee to hold, and how you would protect it.

Done when: the test matrix passes and the UI shows accurate states in the manual walkthrough.

Can explain: how a message can be sent twice over the wire but appear once, and why a gap in sequence numbers should make the receiver wait instead of guessing.

---

## M4. End-to-end encryption and trust

Goal: plaintext exists only on the two devices. The server and its database see ciphertext.

Primer sections: 5, 7.

Lesson: [M4 lesson](docs/lessons/m4-encryption.md). Read it before starting the learn items below, or alongside them.

Learn:

- Symmetric and public-key encryption, and why you need both.
- Key exchange: ECDH gives two devices a shared secret without sending it.
- AEAD: one key gives confidentiality and tamper detection. Nonce reuse breaks it.
- Trust on first use versus verified keys. The server can lie about a public key unless users verify.
- Forward secrecy: why encrypting to a published public key for an offline recipient does not have it yet.
- Metadata. An encrypted messenger still leaks who talks to whom, when, and how much.
- Privacy costs in system design. Server-side features such as search and previews get harder after E2EE.

Build:

- [ ] Device keypair on registration. Private key never leaves the device. Public key is published through the server.
- [ ] Encrypt the body with an AEAD using a shared key derived from both devices' keys. Use a fresh nonce per message.
- [ ] Keep only routing fields readable: message id, sender, recipient, timestamp. Body becomes ciphertext plus nonce.
- [ ] Offline encryption: the sender encrypts with the recipient's published key, so queued mail is already unreadable to the server.
- [ ] Safety number: derive a short code from both public keys. Show it on both devices. Demo a man-in-the-middle by swapping a key on the server and watching verification fail.
- [ ] Document what metadata the server still knows.
- [ ] Stretch, only after the above works: prekeys and a double ratchet for forward secrecy.

Design lab:

- Fill a table: what the server knows, what a malicious server can do, what a stolen device exposes, what a lost key means.
- The key directory now gets a lookup on every new offline message. Estimate lookups per second at the 10 million user size and decide whether a cache is justified.
- List three product features you give up, or make harder, by keeping E2EE. Would you change any of them?

Done when: inspecting the database shows no message plaintext, tampering with a ciphertext is rejected, and key verification works.

Can explain: what the server can and cannot learn after this milestone, and what happens if the server hands Alice a fake public key for Bob.

---

## M5. Presence and live signals

Goal: the app feels live without weakening the delivery guarantees.

Primer sections: 2, 4, 7.

Lesson: [M5 lesson](docs/lessons/m5-presence.md). Read it before starting the learn items below, or alongside them.

Learn:

- Durable versus ephemeral data. Typing and presence are hints. Messages are facts. Never let a hint change message state.
- Heartbeats, timeouts, and false offline positives.
- Reconnect logic with exponential backoff and jitter, and what happens when a thousand clients reconnect at once.
- Android background limits. Doze and background execution suspend sockets; presence expires, and reopening the app or an FCM wake-up reconnects and fetches.
- Event ordering. A presence event can arrive after the message that made it stale.
- How presence is stored in a real system: usually in memory with a short time to live, not a database row per heartbeat.

Build:

- [ ] Presence over WebSocket: online, offline, last seen. Clients send heartbeats and the server expires stale sessions.
- [ ] Typing indicator sent as an ephemeral message over the direct channel when possible. Never store it in the mailbox.
- [ ] Reconnect logic with jitter. The UI shows connecting, online, and offline states honestly.
- [ ] Unread counts, and an Android notification when a message arrives while the app is not in the foreground.
- [ ] Test: toggle airplane mode, switch Wi-Fi to mobile data, and background then reopen the app. Presence should recover with no stuck "online" ghosts.

Design lab:

- With one million concurrent connections and a heartbeat every 30 seconds, how many heartbeat messages per second is that? Would you write each one to Postgres, to Redis, or keep it in process memory? What does the choice cost when a server dies?
- Design the reconnect behavior for a server that was down for five minutes and comes back to 50,000 waiting clients. How does jitter spread the load?

Done when: presence and typing work between two Android devices and recover cleanly after a dropped connection or a background/foreground cycle.

Can explain: why a typing indicator must never be queued in the mailbox, and how the client decides a peer is offline.

---

## M6. Load balancing and the realtime tier

Goal: move from one server to several app servers behind a load balancer, share state through Redis and Postgres, and keep messages reliable when an instance is killed under load. This is rung 2 and the heart of the course.

Primer sections: 3, 4, 5, 6, 7.

Lesson: [M6 lesson](docs/lessons/m6-load-balancing.md). Read it before starting the learn items below, or alongside them.

Learn:

- Horizontal versus vertical scaling. Why horizontal scaling needs shared state or stateless services.
- Load balancer basics: single entry point, distribute traffic, health checks, failover, TLS termination.
- Layer 4 versus layer 7 load balancing, and which fits HTTP, WebSocket, and raw TCP.
- Algorithms: round robin, weighted round robin, least connections, IP hash, consistent hashing, random two choices. Each is a bet about request cost and duration.
- Health checks: active, passive, readiness versus liveness. Ejecting a bad server without causing a stampede.
- Sticky sessions. When they are needed, why shared state is better, and how a reconnect breaks stickiness.
- Load balancing WebSockets: upgrades, idle timeouts longer than the heartbeat, least connections, connection draining on deploy.
- Shared realtime state: the mailbox in Postgres stays the source of truth, Redis holds presence and routes notifications between instances, and realtime push becomes a best-effort optimization.
- The fan-out problem: Alice is on app-1, Bob is on app-2. Walk the notification path across instances.
- The load balancer is itself a single point of failure. Name the options and their limits.
- Load testing: throughput, p50, p95, p99, error rate, saturation. Why averages hide the pain.
- Graceful shutdown and rolling restarts for long-lived connections.

Build:

- [ ] Move SQLite to Postgres with a migration. Keep the schema and tests passing. Run everything with Docker Compose.
- [ ] Replace in-memory coordination with shared state: a presence registry in Redis with expiry, and a pub/sub channel per device for realtime notifications.
- [ ] Run two or three app instances. Put HAProxy or Caddy in front for HTTP and WebSocket upgrades. Configure health checks and least-connections balancing.
- [ ] Fan-out path: an HTTP send handled by app-1 writes to Postgres, publishes to the recipient's Redis channel, and whichever app holds Bob's socket pushes it. Bob's ack still updates Postgres. A missed push must be caught by the reconnect fetch.
- [ ] Graceful shutdown: mark not ready, stop accepting, drain connections, finish in-flight writes, close the database. Give the LB a drain period.
- [ ] Write a k6 or autocannon load test: HTTP send and fetch plus many WebSocket clients. Record p50, p95, p99, error rate, CPU, memory. Find the saturation point and write it down.
- [ ] Experiment A: run the same mixed short-request and long-lived-connection load against round robin and least connections. Compare per-server load.
- [ ] Experiment B: kill one app instance mid-load. Verify no message is lost and clients reconnect through the LB. Measure the reconnect time.
- [ ] Experiment C: kill the instance that held a WebSocket while a message is in flight. Explain which layer saved the message and how the client recovered.
- [ ] Experiment D: simulate two users landing on different instances and confirm realtime delivery through Redis pub/sub.
- [ ] Experiment E: restart all clients at once and watch the thundering herd. Add jitter and show the difference.
- [ ] Update `docs/architecture.md` with the scaled diagram and write ADRs for Postgres, Redis, and the load balancer choice.

Design lab:

- Design this tier on paper for 10,000 concurrent connections and 1,000 messages per second, then for 1 million connections. Choose: LB count, app pool size, connection limits per instance, Postgres sizing, Redis usage, memory per connection. Defend each number.
- Draw the failure sequence for three cases: one app instance dies, Redis restarts, Postgres primary goes read-only. For each: what do users see, what is lost, what is delayed, how is it detected?
- Decide how many realtime pushes you would allow per message. What does a duplicate push cost versus a missed push? Tie the answer back to M3 idempotency.

Done when: the load test reports p99 and error rate, killing an instance mid-load loses zero messages, two users on different instances exchange realtime messages, and the scaled diagram and ADRs are written.

Can explain: why the mailbox stays the source of truth while Redis pub/sub is only a notifier, which load balancing algorithm you chose for WebSockets and why, and what happens to connected clients when one app server dies.

---

## M7. The data layer at scale

Goal: understand how storage grows past one database, and add each tool only when a benchmark or an access pattern justifies it. This is rung 3.

Primer sections: 5, 6, 8.

Lesson: [M7 lesson](docs/lessons/m7-data-at-scale.md). Read it before starting the learn items below, or alongside them.

Learn:

- Postgres at scale: indexes, query plans, connection pooling, transactions. Why a connection pool is mandatory once many app servers exist.
- Replication: primary takes writes, replicas serve reads. Replication lag causes stale reads, and read-your-own-writes is the requirement that usually catches it.
- Partitioning and sharding: range, hash, directory. Choosing a key from the access pattern. Hot partitions and rebalancing.
- Consistent hashing revisited: stable placement of keys across a changing set of nodes, used for caches and shards as well as load balancers.
- Caching: cache-aside, TTL, invalidation, hot keys, cache stampede. What not to cache, starting with the message write path.
- Queues and async work: queue versus pub/sub versus a durable log. The outbox pattern. Idempotent consumers. Retries and dead-letter queues.
- Backpressure: bounded buffers, rejecting work early, and why unbounded retries make outages worse.
- Consistency choices: strong versus eventual, CAP and PACELC in plain terms. Which MomoSend data needs which.

Build and labs:

- [ ] Seed one million messages. Run `EXPLAIN ANALYZE` on the fetch query, add a missing index, measure again. Record the before and after in `docs/notes/`.
- [ ] Add a Postgres read replica in Docker Compose. Route a read endpoint to it. Simulate or create lag and decide which reads can tolerate it. Reads of your own pending receipts cannot.
- [ ] Partition the `messages` table, by time range or by conversation hash. Compare query time and maintenance cost against the unpartitioned table.
- [ ] Cache device public keys or device profiles in Redis with a TTL. Measure hit rate. Decide how a changed key invalidates the cache. Never cache the message log itself.
- [ ] Move cleanup work, such as expired mailbox pruning and receipt rollups, into a background worker fed by a queue. Make the consumer idempotent and show what happens when it runs twice.
- [ ] Write `docs/design/001-data-at-scale.md`: if MomoSend had 10 million users, pick the shard key, explain replica usage, cache usage, queue usage, and state which data stays strongly consistent. Name one thing you deliberately left unscaled and why.

Done when: benchmarks are recorded before and after, and the design doc explains every choice along with its cost.

Can explain: why you shard messages by conversation rather than by time, what replication lag can break for a user, and why a cache in front of writes would hurt.

---

## M8. Production readiness

Goal: run the service reliably, securely, and know when it is broken. This is rung 4.

Primer sections: 7, 8.

Lesson: [M8 lesson](docs/lessons/m8-production.md). Read it before starting the learn items below, or alongside them.

Learn:

- Authentication versus authorization. Encryption hides content; auth decides who may act.
- TLS termination, reverse proxies, and secrets that stay out of git.
- Rate limiting and size limits at the edge and in the app. Why a personal server still needs them.
- Retention policy, mailbox caps, and time to live. A mailbox that never forgets is a privacy leak and a growth problem.
- Graceful degradation. Decide in advance what keeps working when a dependency is down. For example, direct P2P may still work while the server is down, but offline delivery cannot.
- Observability: structured logs with a message id you can trace, metrics with counters, gauges, and histograms, percentiles, distributed tracing, and correlation ids across services.
- SLIs, SLOs, and error budgets. Defining "good" as a number before users complain.
- Deployment: containers, rolling restarts, expand-contract database migrations, rollback plan, tested backups.
- Threat modeling. What a compromised server sees, what a stolen device exposes, what an attacker on the LAN can do.
- Chaos testing under load. Fail the database, Redis, an app server, and the load balancer one at a time, then write down what happened.

Build:

- [ ] Device authentication: only the sender can send as that device, only the recipient can fetch or ack its own messages. Add tests for unauthorized access.
- [ ] Limits: max message size, per-device rate limit at the edge and in the app, mailbox cap, and a TTL for undelivered messages.
- [ ] Run the stack as a systemd service or Docker containers with restart policies. Put a reverse proxy with TLS, or Tailscale, in front so devices outside your LAN can reach it. Explain the tradeoff.
- [ ] Structured logs, a `/health` endpoint, and metrics for connected devices, websocket count per instance, queued messages, delivery latency, and error rate. A small dashboard you can read at a glance.
- [ ] Backups: automated Postgres dump and a restore drill you have actually completed.
- [ ] Expand-contract migration: ship one schema change without downtime and write down the order of steps.
- [ ] Define two SLOs with numbers, for example p95 store latency under 200 ms and delivery within 5 seconds when the recipient is online. Measure them under load.
- [ ] Chaos pass under load: kill one app server, restart Redis, pause the database, and send oversized and replayed requests. For each, record user impact, detection, and recovery.
- [ ] Fill the failure mode table and write the threat model note in `docs/design/002-failure-modes.md`.
- [ ] Build an installable Android APK for testers (debug or preview build) and document how to install it and point it at the server URL.

Done when: killing Redis does not lose messages, killing an app server does not lose messages, unauthorized requests are rejected, the restore drill succeeds, the dashboard shows traffic and errors, both SLOs are measured, and the Android test APK installs and talks to the deployed server.

Can explain: what users experience when Redis dies versus when Postgres dies, why an SLO is a range of acceptable behavior and not a promise of perfection, and what your retention policy deletes and when.

---

## M9. Stretch frontiers

Pick these only after M8. Each one becomes its own module with its own lessons, build tasks, and design lab. The [M9 lesson](docs/lessons/m9-stretch.md) gives an overview of each frontier so you can choose one.

- Group chats. Fan-out strategies, sender keys, membership changes, ordering across many senders.
- Encrypted attachments. Blob storage, chunking, keys in the message, content addressing.
- Push notifications over FCM. A generic wake-up preserves E2EE; rich previews leak metadata to the push provider.
- Multiple devices per person. Per-device keys, sender copies, history sync for a new device.
- Voice and video calls. Camera and microphone permissions, audio routing, and much heavier TURN bandwidth.
- TURN at scale. Estimate real relay fraction and bandwidth cost for your user base.
- Federation. Two MomoSend servers talking to each other. Hard and fun.
- Geo distribution. Multiple regions, data residency, latency versus consistency.
- Kubernetes. Only after you have felt the pain of manual deploys.

## Where files go

```
docs/requirements.md          what v1 does and does not do
docs/architecture.md          diagram, components, data flow
docs/adr/                     short decision records (0001 Android-only, 0002 stack in M0)
docs/notes/                   one note per module, written by you
docs/design/000-capacity.md   capacity estimates from M0
docs/design/001-data-at-scale.md   data scaling design from M7
docs/design/002-failure-modes.md   failure table and threat model from M8
docs/system-design-primer.md  vocabulary and load balancing reference
docs/lessons/                 one full lesson per module, M0 to M9
server/                       local server
client/                       Android app (React Native + Expo)
shared/                       envelope types and protocol definitions
```

## First step

Start with M0. Read primer sections 1 to 4, then write the requirements and capacity estimate before touching the stack choice. The first tasks are writing, not coding, and they decide how smooth M1 through M6 go.
