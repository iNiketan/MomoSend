# MomoSend learning and building plan

MomoSend is a 1:1 peer-to-peer messaging app with a self-hosted fallback server. Two devices talk directly when they can. When the recipient is offline or a direct connection is impossible, your local server holds the message until the recipient comes back.

This is a learning project, so the plan is built around milestones. Each milestone ends with something that runs, a list of concepts you should be able to explain, and a definition of done. Do not start the next milestone until the current one meets its definition of done.

## How we work

- We take one milestone at a time and one unchecked task at a time.
- Before each task I explain the concept, then we build it together.
- Every decision that is hard to reverse goes in `docs/adr/` as a short note: what we chose, what else we considered, why.
- After each milestone you write a short note in `docs/notes/`: what you built, what surprised you, what is still unclear.
- Tests are part of the milestone, not a later cleanup.
- If a task starts to sprawl, cut scope and park the idea in the stretch list at the bottom.

## Scope for v1

In scope:

- One-to-one text messages between two devices.
- Each app install is one device with its own identity.
- Direct delivery over a peer-to-peer connection when both devices are online and reachable.
- Store-and-forward through your local server when the recipient is offline or direct fails.
- Delivery and read receipts.
- End-to-end encryption, so the server stores ciphertext it cannot read.
- The server runs on your own machine.

Out of scope for v1: group chats, attachments, voice and video calls, push notifications, multiple devices per person, app store packaging, federation.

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

The server has three jobs, and they arrive in that order during the build:

1. Mailbox: accept a message, store it, hand it over when the recipient connects.
2. Signaling: help two online devices find each other so they can connect directly.
3. Relay: forward a message when the devices cannot connect directly even though both are online.

## Recommended stack

This is the default if you do not have a strong preference. Confirm or replace it in milestone 0.

| Part | Choice | Why |
| --- | --- | --- |
| Language | TypeScript everywhere | One language for server, client, and shared protocol types |
| Server | Node.js, Fastify, SQLite via `better-sqlite3` | Small, easy to inspect, no external database to run |
| Client | Vite + React web app | Two browser profiles act as two devices on day one |
| Realtime | WebSocket | Signaling, live delivery, presence |
| P2P | WebRTC data channels | Built into every browser, no install needed |
| Crypto | `libsodium-wrappers` | Well-reviewed primitives, hard to misuse |
| Tests | Vitest | Same tooling as the rest of the TypeScript code |

Alternatives that also fit this plan: Go with libp2p, Rust with iroh, Flutter with a Rust core. Pick one in milestone 0 if you prefer.

## Milestones at a glance

| # | Milestone | Working at the end | Main thing learned |
| --- | --- | --- | --- |
| 0 | Foundations and skeleton | Repo installs, runs, tests pass | Protocol messages, delivery semantics |
| 1 | Local server mailbox | Offline recipient gets queued messages | Store-and-forward, idempotency |
| 2 | Direct P2P path | Online peers talk directly, server as fallback | Signaling, NAT, STUN, TURN |
| 3 | Reliable messaging | States, receipts, ordering, no duplicates | At-least-once, acks, sequencing |
| 4 | End-to-end encryption | Server stores only ciphertext | ECDH, AEAD, key verification |
| 5 | Presence and live signals | Online status, typing, reconnect | Ephemeral state, liveness |
| 6 | Self-hosting and hardening | Server runs as a service, survives failure | Auth, limits, retention, ops |
| 7 | Stretch | Pick what interests you | Groups, media, notifications |

---

## M0. Foundations and skeleton

Goal: agree on scope, draw the message format on paper, and get an empty loop running: server starts, client opens, tests run in CI.

Tasks:

- [ ] Write `docs/requirements.md`: who sends what to whom, what v1 does, what v1 does not do.
- [ ] Write a one-page `docs/architecture.md` with the diagram above and the three server roles.
- [ ] Choose the stack. Record the choice and the alternative you rejected in `docs/adr/0001-stack.md`.
- [ ] Set up the repo layout: `server/`, `client/`, `shared/`. Add format, lint, typecheck, and CI running them on every push.
- [ ] Add a health endpoint and a client page that shows "server reachable" or "server unreachable".
- [ ] Define the message envelope: `id`, `from`, `to`, `sent_at`, `kind`, `body`. Separate the envelope from the body.
- [ ] Name the first protocol messages: register device, send message, fetch pending, ack message.

Learn:

- Why a P2P messenger still needs a third party. Peers need help finding each other, and home networks block incoming connections.
- Envelope versus payload. Routing needs the recipient; privacy needs the content hidden. Splitting them lets you route without reading.
- At-least-once delivery. If a sender never gets an acknowledgement, it must resend. That can create duplicates, which is normal.
- Idempotency. Why a receiver must be safe when it sees the same message id twice.

Can explain: what each server role does, why a message needs an id before it is sent, and the difference between "the server has it" and "the recipient has it".

Done when: a fresh clone installs and starts both apps, CI is green, and the envelope is written down.

---

## M1. The local server mailbox

Goal: two clients chat through your local server. If the recipient is offline, the message waits and arrives on reconnect. No P2P yet.

Tasks:

- [ ] Device identity: on first run the client generates a device id and a secret token, stores them locally, and registers with the server.
- [ ] SQLite schema: `devices`, `messages` with id as primary key, sender, recipient, created time, body, delivered time, read time. Add a server sequence number for ordering fetches.
- [ ] Send endpoint: sender submits a message. The server stores it once, even if the same id arrives twice.
- [ ] Fetch endpoint: recipient asks for messages after a cursor, gets pending ones.
- [ ] Ack endpoint: recipient acks only after saving the message locally. Until then it stays pending.
- [ ] Local client storage so the recipient can prove the message survived a reload.
- [ ] Poll every couple of seconds, or push a notice over WebSocket. Polling first keeps the moving parts visible.
- [ ] Integration test: Alice sends while Bob is offline. Bob connects and receives exactly one copy. Bob reconnects and receives nothing new.

Learn:

- Store-and-forward. The server is a durable queue per recipient, not a live pipe.
- Sender outbox. The sender also stores messages until acknowledged, because the server can be offline too.
- Receiver dedupe. Redelivery is expected, duplicates are not.
- Message states on the server: stored, delivered, read.
- Client clocks cannot be trusted for ordering. Use the server's sequence number for fetch order.

Can explain: what happens step by step when Bob is offline at send time, and why the ack comes after local save rather than after display.

Done when: the offline scenario passes as an automated test and works by hand in two browser profiles.

---

## M2. Direct P2P path

Goal: when both peers are online, messages travel directly between devices. The server sets up the connection. If the direct path fails, messages fall back to the server without user action.

Tasks:

- [ ] WebSocket signaling channel on the server: register, look up a peer, forward offer, answer, and ICE candidates.
- [ ] Establish a WebRTC data channel between two browser profiles. Send the same envelope format over it.
- [ ] Client connection manager: open a direct channel if possible, otherwise use the server. Every outgoing message goes through this one decision point.
- [ ] Fallbacks: peer not registered, no direct connection within a few seconds, channel closes mid-session, direct channel open but peer stops acking.
- [ ] Persist before send. A message is saved locally first, then attempted over direct, then via server.
- [ ] Test across two networks, for example laptop and phone hotspot. Use `chrome://webrtc-internals` to confirm which path was chosen.
- [ ] Optional: run coturn on your local server as a TURN relay and explain when it is needed.

Learn:

- Signaling versus data. The server helps set up the connection, then the messages bypass it.
- SDP and ICE at a high level. Candidates, offer, answer. You do not need to memorize the format.
- NAT, hole punching, STUN and TURN. Direct connections are best effort. Symmetric NAT and strict firewalls can block them.
- Why the fallback path must always exist. A direct channel has no memory. If Bob closes his laptop, only the mailbox can hold the message.

Can explain: a message sent while the direct channel is open but the recipient goes offline before reading. Where does it end up, and which path retries it?

Done when: a direct connection works on the same network, blocking it makes the server path take over with no lost message, and both paths are covered by tests.

---

## M3. Reliable messaging

Goal: every message has a visible state, arrives exactly once in effect, and stays in order per conversation.

Tasks:

- [ ] Sender-side state machine: queued, sent, delivered, read, failed. Show it in the UI as ticks.
- [ ] Two separate acknowledgements: server ack when stored, recipient ack when saved. Read receipt comes later, when the user opens the chat.
- [ ] Outbox with retries and exponential backoff, capped. Stop retrying on a terminal error such as a blocked recipient.
- [ ] Dedupe on receiver and server by message id. Test duplicate delivery.
- [ ] Per-conversation sequence number assigned by the sender. Receiver orders by it and holds a short buffer for messages that arrive early.
- [ ] Test matrix: both offline, lost ack, duplicate send, out-of-order arrival, burst of 50 messages, server restart mid-send.

Learn:

- Delivery semantics. At-most-once, at-least-once, exactly-once, and why "at-least-once plus dedupe" is the practical choice.
- Acknowledgement layers. Server receipt says nothing about the recipient reading the message.
- Ordering. Sender sequence numbers beat wall-clock timestamps because clocks drift.
- Backoff and retry storms.
- What a read receipt actually claims. "A device opened the chat", not "the person read it".

Can explain: how a message can be sent twice over the wire but appear once, and why a gap in sequence numbers should make the receiver wait instead of guessing.

Done when: the test matrix passes and the UI shows accurate states in the manual walkthrough.

---

## M4. End-to-end encryption

Goal: plaintext exists only on the two devices. The server and its database see ciphertext.

Tasks:

- [ ] Device keypair on registration. Private key never leaves the device. Public key is published through the server.
- [ ] Encrypt the body with an AEAD using a shared key derived from both devices' keys. Use a fresh nonce per message.
- [ ] Keep only routing fields readable: message id, sender, recipient, timestamp. Body becomes ciphertext plus nonce.
- [ ] Offline encryption: the sender encrypts with the recipient's published key, so queued mail is already unreadable to the server.
- [ ] Safety number: derive a short code from both public keys. Show it on both devices. Demo a man-in-the-middle by swapping a key on the server and watching verification fail.
- [ ] Document what metadata the server still knows: who talks to whom, when, and how much.
- [ ] Stretch, only after the above works: prekeys and a double ratchet for forward secrecy.

Learn:

- Symmetric and public-key encryption, and why you need both.
- Key exchange. ECDH gives two devices a shared secret without sending it.
- AEAD. One key handles confidentiality and tamper detection. Nonce reuse breaks it.
- Trust on first use versus verified keys. The server can lie about a public key unless users verify.
- Forward secrecy. Why basic public-key encryption to an offline recipient does not have it yet.
- Metadata. An encrypted messenger still leaks communication patterns.

Can explain: what the server can and cannot learn after this milestone, and what happens if the server hands Alice a fake public key for Bob.

Done when: inspecting the database shows no message plaintext, tampering with a ciphertext is rejected, and key verification works.

---

## M5. Presence and live signals

Goal: the app feels live without weakening the delivery guarantees.

Tasks:

- [ ] Presence over WebSocket: online, offline, last seen. Heartbeat from clients and a timeout on the server.
- [ ] Typing indicator sent as an ephemeral message over the direct channel when possible. Never stored in the mailbox.
- [ ] Reconnect logic with jitter. UI shows connecting, online, and offline states honestly.
- [ ] Unread counts, and a browser notification when a message arrives in a background tab.
- [ ] Test: pull the network, sleep the laptop, and open two tabs at once. Presence should recover without stuck "online" ghosts.

Learn:

- Durable versus ephemeral data. Typing and presence are hints; messages are facts. Never let a hint change message state.
- Liveness detection. Heartbeats, timeouts, and false offline positives.
- Reconnect storms. Jitter spreads reconnects after a server restart.
- Event ordering. A presence event can arrive after the message that made it stale.

Can explain: why a typing indicator must never be queued in the mailbox, and how the client decides a peer is offline.

Done when: presence and typing work between two browser profiles and recover cleanly after a dropped connection.

---

## M6. Self-hosting and hardening

Goal: the server runs continuously on your local machine, survives restarts, and its failure modes are documented.

Tasks:

- [ ] Device authentication: only the sender can send as that device, only the recipient can fetch or ack its own messages. Use the secret token from M1, now over TLS or inside a private network.
- [ ] Limits: max message size, per-device rate limit, mailbox cap, and a time-to-live for undelivered messages.
- [ ] Run as a systemd service or Docker container with restart on failure. SQLite backup job and a tested restore.
- [ ] Structured logs, `/health`, and a few metrics: connected devices, queued messages, delivery latency.
- [ ] Threat model note: what a compromised server sees, what a stolen device exposes, what happens when a key is lost.
- [ ] Chaos pass: restart the server mid-conversation, fill a mailbox to the cap, send oversized messages, replay an old request.
- [ ] Reachability: reverse proxy with TLS, or Tailscale, so devices outside your LAN can reach the server. Explain the tradeoff you chose.

Learn:

- Authorization as distinct from encryption. Encryption hides content; auth decides who may act.
- Storage growth and retention policy. A mailbox that never forgets is a liability and a privacy leak.
- Graceful shutdown and restart safety. Stop accepting, finish in-flight writes, close the database.
- Backups are worthless until you restore one.
- Denial of service and why rate limits belong even on a personal server.

Can explain: what happens to an undelivered message after its TTL expires, and what an attacker with the server database can and cannot do.

Done when: killing and restarting the server mid-send loses nothing, the restore drill succeeds, unauthorized requests are rejected, and the chaos pass passes.

---

## M7. Stretch list

Pick these only after M6. Each one is its own milestone with its own plan.

- Group chats: fan-out, sender keys, membership changes.
- Encrypted attachments: blob storage plus keys in the message.
- Push notifications: requires leaking some metadata to a push service. Worth studying the tradeoff.
- Multiple devices per person: per-device keys and sender copies, history sync on new device.
- Real mobile clients: wrap the web client or build native.
- TURN on your server and a study of what fraction of real connections need it.
- Message expiry, screenshot friction, and disappearing messages.
- Federation: two MomoSend servers talking to each other. Hard and fun.

## Where files go

```
docs/requirements.md     what v1 does and does not do
docs/architecture.md     diagram, components, data flow
docs/adr/                short decision records
docs/notes/              one note per milestone, written by you
server/                  local server
client/                  web client
shared/                  envelope types and protocol definitions
```

## First step

Start with M0. The first three tasks are writing, not coding, and they decide how smooth M1 through M4 go.
