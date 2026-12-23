# MomoSend architecture

Status: M0 design for v1 (rung 0 and rung 1 of the scale ladder). The scaled tier is added in M6 and M7; this document records the current shape and the boundaries that keep that growth possible.

Related docs: `docs/requirements.md` (behavior and targets), `docs/design/000-capacity.md` (numbers and assumptions), `docs/adr/0001-android-only.md`, and `docs/adr/0002-stack.md` (stack choice, confirmed in M0).

## 1. Constraints

- The client is an Android app only. Each app install is one device with its own identity.
- Messages are one-to-one text. Group chats, attachments, calls, push notifications, and multiple devices per person are out of scope for v1.
- Devices talk directly over a WebRTC data channel when both are online and the network allows it.
- When direct delivery fails or the recipient is offline, the server holds the message until the recipient fetches it.
- From M4, only the two devices can read message bodies. The server still needs routing and delivery fields.
- v1 runs on one self-hosted server. The scaled version adds app instances, a load balancer, Postgres, and Redis without changing client behavior.

## 2. The system in one picture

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

Every message follows the same rule: save it locally first, then let one connection manager pick a route. The direct path is a performance choice. The server path is the guarantee.

## 3. Two shapes considered

### Shape A: one server process, three role modules, one durable store (chosen)

- One Fastify process on the server exposes HTTP for the mailbox and a WebSocket endpoint for signaling and live notices.
- The mailbox is the only durable store. Signaling state is an in-process map of `deviceId -> socket`. Relay is two things: message fallback reuses the mailbox with the same message id, and optional TURN (`coturn`) forwards packets for connections ICE cannot make direct.
- On the client, chat code calls one connection manager. The manager owns the transport decision, the outbox retries, and the fallback timers. Chat code never opens a socket or asks whether a peer is direct.

### Shape B: separate services per server role from day one

- A mailbox HTTP service with its own database, a signaling WebSocket service with its own session store, and a standalone relay service (plus TURN). Each scales and fails independently.
- This adds network hops between services, separate deployment units, and two different server delivery paths for a message that is online but cannot connect directly. At v1 traffic, that is more failure modes without a measured need.

### Decision

Use Shape A. Each piece of durable state has one owner, each operation has one implementation, and the role boundaries stay explicit enough to split a role out later if a measurement asks for it. In M6, scaling means running identical app instances behind a load balancer with Postgres and Redis, not splitting into Shape B.

## 4. Components and ownership

| Component | Owns | Must not own or decide |
| --- | --- | --- |
| Android app UI | What the user typed, conversation history, visible delivery states | Transport choice, server seq, retry timing |
| Client outbox and inbox (`expo-sqlite`) | Unsent messages, retry state, received messages keyed by message id, per-conversation sender sequence | Whether the server accepted or delivered a copy |
| Client connection manager | Current route per peer (direct or server), direct-connect timeout, fallback trigger, outbox retry loop | Message contents, server timestamps, delivery truth |
| Client secure storage (Android Keystore via `expo-secure-store`) | Device token, device keypair private key (M4) | Public directory data |
| Device identity (client-generated) | Raw token and keypair | The server only stores a token hash and public key |
| Shared package (`shared/`) | Envelope type, protocol message types, validation rules | Runtime server or client logic |
| Mailbox module (server) | Durable devices and messages tables, message id dedupe, `server_seq`, `stored_at`, `delivered_at`, `read_at`, device public keys (M4) | Who can decrypt a body, presence, active sockets |
| Signaling module (server) | Live authenticated sockets, `deviceId -> socket` map, offer/answer/ICE forwarding | Message persistence, delivery state |
| Relay / fallback | Forwarding opaque packets through TURN, and reusing the mailbox for messages that cannot go direct | A second message store or a different dedupe rule |
| Config | Server URL per build, listen address, database path or URL | Secrets in source control |

### State ownership

| State | Sole owner | Where it lives | Lost on crash? |
| --- | --- | --- | --- |
| Device registration (id, token hash) | Server mailbox | `devices` table | No |
| Raw device token | Client device | Android Keystore-backed secure storage | Only if app data is cleared |
| Sender's message intent and retries | Client outbox | SQLite on device | No, until acked and trimmed |
| Message row, `server_seq`, delivery and read times | Server mailbox | `messages` table | No |
| Recipient's saved copy and per-conversation order | Client inbox | SQLite on device | No |
| Live connection and presence | Server process (Redis TTL in M6) | Memory / Redis | Yes, by design: it is a hint, not a fact |
| Transport route per peer | Client connection manager | Memory on device | Yes; it reconnects on next send |
| Device keypair | Client device | Android Keystore-backed secure storage | No; a lost key needs re-registration (M4) |

## 5. The three server roles

The roles arrive in build order. The mailbox comes first because a direct channel has no memory: if Bob's phone sleeps, only the mailbox can hold Alice's message.

### 5.1 Mailbox (M1)

The durable queue and the source of truth for messages.

| Protocol operation | Transport | Endpoint | Rule |
| --- | --- | --- | --- |
| Register device | HTTP | `POST /devices` | Store device id and token hash; idempotent for the same device |
| Send message | HTTP | `POST /messages` | Insert once by message id, return `server_seq` only after commit |
| Fetch pending | HTTP | `GET /messages?after=<cursor>` | Pending rows for the authenticated recipient after `server_seq`, ordered by `server_seq` |
| Ack message | HTTP | `POST /messages/:id/ack` | Recipient confirms local save; set `delivered_at` once |

Rules the mailbox enforces:

- Every request is authenticated as a device. The sender is the authenticated device, never the `from` field in a request body.
- A message is stored before the server returns success. A retry with the same `id` returns the existing row and the same `server_seq`; it does not create a second message.
- `server_seq` is assigned in the same transaction as the insert. Fetch order is `server_seq`, never `sent_at`.
- `delivered_at` is set only by the recipient's ack, after its local save commits. The server does not infer delivery from a fetch or from displaying a message.
- The fetch query and its `(recipient, server_seq)` index are part of the schema, not an optimization added later.
- Polling every couple of seconds is the first delivery notice. A WebSocket push can wake a connected recipient later, but it never replaces the fetch-and-ack rule. A missed push is recovered by the next fetch.

### 5.2 Signaling (M2)

Signaling introduces two online devices so they can open a direct WebRTC data channel.

- A device connects to the server's WebSocket endpoint and authenticates with its device token. The server records `deviceId -> socket` in memory.
- A caller asks for a peer by device id. The server forwards SDP offer, SDP answer, and ICE candidates between the two sockets. It does not read or store message bodies.
- If both peers offer at once, the smaller device id offers; the losing offer is ignored.
- STUN helps a device learn its public address; ICE tests candidate pairs. If a direct pair works, the data channel opens and message traffic bypasses the server from then on.
- Signaling state is ephemeral. If the socket drops, the registry entry disappears; nothing durable is lost because messages live in the outbox, inbox, and mailbox.
- Signaling does not prove who the peer is. DTLS protects the wire, but the signaling server exchanged the fingerprints. Device keys and safety numbers in M4 close that gap.

### 5.3 Relay / fallback (M2, M6)

Relay covers the case where both devices are online but cannot connect directly. It has two forms with clearly separate jobs:

- Message fallback uses the mailbox. The connection manager sends the same message id through the mailbox; the recipient dedupes if a late direct copy arrives too. This gives one delivery path and one dedupe rule for offline and online-but-unreachable recipients. The server stores before returning success, so a fallback send inherits the mailbox's durability.
- Transport relay uses TURN (`coturn`) when NAT or a firewall blocks direct ICE. TURN forwards opaque encrypted packets and keeps no message state. It costs bandwidth and CPU for every relayed byte, so the relayed fraction is a capacity number to measure.

Live hints such as presence and typing indicators (M5) are not mailbox traffic. They go over the direct channel when possible, otherwise over a live server socket, and are never stored.

## 6. Message paths

### Envelope

One envelope type lives in `shared/` and is imported by both server and client. It separates routing fields the server needs from the body only the recipient should read.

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

- `id`: generated once by the sender, reused on every retry and on every route. It is the idempotency key and the dedupe key on the server and on the recipient.
- `from`, `to`: device ids used for routing. The server derives the effective sender from the authenticated device.
- `sent_at`: a display hint from the device clock. It is never used for ordering or delivery decisions.
- `kind`: distinguishes message payloads from later control payloads in the same envelope shape.
- `body`: plaintext while debugging; from M4 it becomes ciphertext plus a fresh nonce.

### Direct path (both online, ICE succeeds)

1. Alice's UI commits the message to her outbox with a new id.
2. The connection manager finds Bob online through signaling, or reuses an open data channel.
3. Alice sends the envelope over the WebRTC data channel.
4. Bob's client checks the id against his inbox, saves a new copy locally, and advances his local cursor only after that commit.
5. Bob sends an ack over the direct channel. Alice marks the message delivered.
6. If no ack arrives or the channel closes, the connection manager sends the same envelope id through the mailbox. Bob dedupes the second copy and acks it again.

The server does not see the message body on this path. It still provided signaling and still holds both devices' registrations.

### Server path (recipient offline or direct unavailable)

1. Alice commits the message to her outbox with the same id rules as above.
2. The connection manager posts the envelope to the mailbox, retrying with the same id until the server accepts it.
3. The mailbox commits the row with its `server_seq` and returns success.
4. When Bob connects, he fetches pending messages after his cursor, saves each one locally (deduping by id), and acks them.
5. The mailbox sets `delivered_at` on the first ack for each id. Bob's next fetch no longer returns that message, and Alice sees the recipient ack when her client next checks or is notified.

If the server's response to the send is lost after the row was committed, Alice retries and gets the same `server_seq`. If Bob's ack is lost after his local save, the next fetch redelivers the message and Bob ignores the duplicate and acks again. The network is at-least-once; duplicate suppression on both ends gives exactly-once effect.

### Signaling path (setting up direct)

1. Both devices open authenticated WebSocket connections to the server.
2. Alice's connection manager asks the signaling module for Bob and sends an offer.
3. The server forwards the offer to Bob's socket; Bob returns an answer; both trickle ICE candidates through the same path.
4. ICE selects a working pair, the data channel opens, and message traffic leaves the server path.
5. If no channel opens within the connect timeout, or Bob is not registered, the connection manager skips straight to the server path with the same id.

## 7. Trust boundaries and visibility

- Device authentication: each device gets a random device id and a generated token on first run. The client keeps the token in Android Keystore-backed secure storage; the server stores only its hash. Every endpoint authenticates the device and authorizes it to act only for itself.
- Transport: TLS protects traffic between devices and the server once the server is exposed beyond localhost. TLS does not protect against the server itself.
- Before M4 the server can read message bodies. This is a known v1 build order limit, not the target.
- From M4, device keypairs are generated on the device and private keys never leave it. The server stores public keys as a directory. Routing fields (`id`, `from`, `to`, `sent_at`, `kind`) stay readable; `body` is ciphertext plus a nonce, so the server and database see only ciphertext.
- A malicious server can still substitute a public key or fingerprints. Safety numbers derived from both devices' keys let users verify; a swap on the server makes verification fail.
- Metadata the server still knows after M4: who talks to whom, when, how often, message sizes, and device network addresses. It cannot read message contents or support server-side search and previews.

## 8. Repository and module boundaries

```
shared/     Envelope and protocol types, validation; pure TypeScript, imported by server and client
server/     Fastify app: HTTP routes and WebSocket endpoint
            modules: mailbox (routes + storage), signaling (socket hub), relay/fallback (notify path)
            storage adapter: SQLite now, Postgres in M6; one interface at the mailbox boundary
client/     Android app (React Native + Expo development build is the proposed default, ADR 0002)
            UI screens, connection manager, local outbox/inbox, secure storage, WebRTC transport
docs/       requirements, architecture, design, adr, notes
scripts/    build-reading.mjs and reading assets
```

- The envelope type is defined once in `shared/`; server and client import the same definition and validation.
- Chat UI calls the connection manager; it does not call HTTP or WebRTC directly. One send decision point means fallback rules cannot drift between screens.
- The mailbox exposes one storage interface. Swapping SQLite for Postgres in M6 must not change handlers, envelope shapes, or tests.
- The server's three roles are modules first. A role becomes a separate service only when a measurement or failure requirement justifies it.

## 9. Path to the scaled tier (M6 and later)

The current boundaries are chosen so the move to multiple app servers does not reshape the client or the protocol:

- Run several identical app-server instances behind a load balancer (HAProxy or Caddy). No role split is needed: every instance can serve the mailbox and accept WebSocket connections.
- Move durable state from SQLite to Postgres, shared by all instances, keeping the same schema, idempotency, and `server_seq` rules.
- Move live state to Redis: presence keys with a TTL owned by the instance holding the socket, and a per-device pub/sub channel to wake that instance when a message is stored.
- Redis only makes delivery fast. A lost notification is recovered by the recipient's reconnect fetch or periodic poll; the mailbox stays the source of truth.
- The client connection manager keeps the same two choices (direct or server fallback) and the same message id across routes.
- The load balancer is itself a single point of failure at that rung; redundancy for it is addressed with the rest of production readiness in M8.
- The scaled diagram and ADRs for Postgres, Redis, and the load balancer are added in M6. Sharding and read replicas are added in M7 based on measurements.

## 10. Invariants

- A message is persisted before any party acknowledges it: device local save before ack, server commit before success response.
- One message id across every retry and every route; server and recipient both dedupe by id.
- Fetch order is the server-assigned `server_seq`; device timestamps never order messages.
- The mailbox is the only durable message store on the server. Relay and signaling never keep a second copy.
- Presence, typing, and transport choice are hints. They never change durable message state.
- The client connection manager is the only place that chooses direct versus server delivery.
- Private keys never leave the device; from M4 the server stores ciphertext and public keys only.
- An accepted message survives a server restart (durable store) and a client restart (local outbox and inbox).

## 11. Deferred decisions

- Stack confirmation: `docs/adr/0002-stack.md` (React Native + Expo development build is the proposed default).
- Capacity numbers and what breaks first at each size: `docs/design/000-capacity.md` is written in M0 from stated assumptions.
- Rate limits, mailbox caps, retention TTL, structured logs, metrics, and SLOs: M8 (with limits added earlier if a measurement calls for them).
- TURN deployment and the measured relayed fraction: M2 experiment, sized in M6 and M8.
- FCM wake-ups: optional, generic wake-up only, M9 or earlier if needed.
- Group messaging, attachments, voice/video, and multiple devices: M9 stretch frontiers.
