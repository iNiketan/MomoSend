# M1 lesson: One server and the mailbox

M1 builds the fallback path first. Two clients talk through one Fastify server and one SQLite file. If Bob is offline, the server keeps the message until Bob comes back. When you can demonstrate that, you have the part of the system that must never lose a message.

Read primer sections 2, 3, and 5 alongside this lesson.

## What you are building

```
Alice client                server: Fastify + SQLite                Bob client
  |                                  |                                  |
  |  outbox: save message locally    |                                  |
  |-- POST /messages --------------->|                                  |
  |                                  |  insert row, assign server_seq   |
  |<-- 201 { id, server_seq } -------|                                  |
  |                                  |                                  |
  |                                  |<-- GET /messages?after=0 --------|  (poll)
  |                                  |--- pending messages ------------>|
  |                                  |                                  |  save locally
  |                                  |<-- POST /messages/:id/ack -------|
  |                                  |  set delivered_at                |
  |                                  |--- 200 ok ---------------------->|
```

Alice's client saves a copy before sending. The server stores the message once. Bob's client fetches pending messages, saves them locally, and only then acknowledges. Polling stands in for push until you add WebSockets. Everything else is the seed of the final design.

## 1. The life of a request

A request moves through a few stages:

1. The client serializes JSON and sends it over HTTP.
2. Fastify matches the method and path, then parses and validates the body.
3. The route handler runs your code: check auth, run SQL, build a response.
4. The server sends a status code and JSON back.

A send looks like this on the wire:

```
POST /messages
Authorization: Bearer <alice token>
Content-Type: application/json

{ "id": "msg-001", "to": "bob", "sent_at": 1766000000000, "body": "hi" }

201 Created
{ "id": "msg-001", "server_seq": 42, "stored_at": 1766000000123 }
```

Bob's fetch and ack look like this:

```
GET /messages?after=0
Authorization: Bearer <bob token>

200 OK
{ "messages": [ { "id": "msg-001", "from": "alice", "server_seq": 42, ... } ] }

POST /messages/msg-001/ack
Authorization: Bearer <bob token>

200 OK
{ "id": "msg-001", "delivered_at": 1766000005000 }
```

Two details matter more than the exact routes.

The server confirms a send only after the row is committed to disk. If the server replies 201 before committing and then crashes, Alice stops retrying a message that no longer exists.

Status codes should match meaning. A new message returns 201. A retry of an already stored message returns 200 or 201 with the same `server_seq`, not 409. The sender treats both as success and stops retrying.

Validation belongs at the boundary. Reject a missing id, an unknown recipient, a body over the size limit, or a `kind` the server does not know, with a 400 and a clear error. Later tests depend on the server rejecting bad input rather than storing it.

## 2. Polling first, WebSockets later

How does Bob learn that a message is waiting?

With polling, Bob's client calls `GET /messages?after=<cursor>` every two seconds. If there is nothing new, the server returns an empty list. When Alice sends, the next poll returns the message.

Polling is wasteful but visible. At 10,000 online users polling every two seconds, the server handles 5,000 requests per second that are mostly empty. That number is fine at small scale and silly at large scale. You can feel the cost with arithmetic instead of guessing.

A WebSocket keeps one connection open per client and lets the server push a notice when a message arrives. That removes the empty polls and gives near-instant delivery. It also adds connection state: heartbeats, reconnect logic, presence, and load balancer concerns. M2 needs WebSockets for signaling anyway, and M5 covers heartbeats and reconnects properly.

For M1, start with polling. You can swap in a WebSocket push for the "message stored" notice at the end of the module and keep the same fetch-and-ack logic underneath. The mailbox does not care how Bob was told to look.

## 3. The database, table by table

SQLite is a real relational database stored in one file. It supports transactions, indexes, constraints, and SQL. Write it in WAL mode so readers do not block the writer. Its main limit for this course is concurrency: one writer at a time. For one local server and modest traffic, that is fine, and it will make the move to Postgres in M6 feel earned.

Here is a starting schema:

```sql
CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  sender TEXT NOT NULL REFERENCES devices(id),
  recipient TEXT NOT NULL REFERENCES devices(id),
  body TEXT NOT NULL,
  client_sent_at INTEGER NOT NULL,
  server_seq INTEGER NOT NULL UNIQUE,
  stored_at INTEGER NOT NULL,
  delivered_at INTEGER,
  read_at INTEGER
);

CREATE INDEX idx_messages_recipient_seq
  ON messages (recipient, server_seq);
```

Read every column and ask why it exists.

- `messages.id` is the client-generated message id. Making it the primary key gives you deduplication for free: the database refuses a second row with the same id.
- `sender` and `recipient` are device ids. Validate that both exist and that `sender` matches the authenticated device.
- `body` holds plaintext in M1. In M4 this column holds ciphertext and a nonce, and nothing else changes for the server.
- `client_sent_at` is for display. Never sort the mailbox by it.
- `server_seq` is a monotonically increasing number assigned by the server inside the same transaction that inserts the row. In Postgres you can use a sequence or identity column. In SQLite, use a one-row counter table or an autoincrementing helper table, because the message table's primary key is the text id. The exact mechanism matters less than the guarantee: every stored message gets a unique, increasing number, and no two messages share it.
- `stored_at` is the server's clock at insert time. The server's clock is the trusted time for mailbox ordering.
- `delivered_at` and `read_at` start as null and are set by acks and receipts. Null delivered means the message is still waiting.

The index on `(recipient, server_seq)` serves the fetch query: find one recipient's rows, already in sequence order. Without it, SQLite scans the whole table for every poll. In M7 you will look at the query plan and measure the difference yourself.

SQLite types are flexible compared to Postgres. Store times as integer milliseconds consistently and write that choice down, because mixing seconds and milliseconds is a classic bug.

## 4. Delivery semantics without hand-waving

There are three ways a messaging layer can behave:

- At-most-once: the sender sends once and never retries. A lost message is lost forever.
- At-least-once: the sender retries until it gets an acknowledgement. A message can arrive twice if the acknowledgement is lost.
- Exactly-once delivery on an unreliable network is not something you can buy. What you can get is exactly-once effect: at-least-once delivery plus deduplication.

MomoSend chooses at-least-once plus dedupe, and every retry path is designed around it. Walk through the failure cases:

| Failure | What the sender does | What the server does | What the receiver does |
| --- | --- | --- | --- |
| Server stores the row, response is lost | Retries POST with the same id | Finds the existing row by id, returns the same `server_seq` | Nothing extra |
| Bob fetches, saves, ack is lost | Not involved | Leaves `delivered_at` null, so the message is returned again | Sees the same id again, ignores the duplicate, acks again |
| Later, message goes over both direct P2P and server | Both carry the same id | Stores at most one row | Ignores whichever copy arrives second |

The sender's rule is simple: keep the message in the outbox and resend the same id until an ack arrives. The server's rule is: inserting an id that already exists succeeds and changes nothing. The receiver's rule is: save by id, ignore duplicates, and ack every copy you see.

Idempotency is the property that repeating an operation has the same effect as doing it once. The client-generated message id is the idempotency key. On the server:

```sql
INSERT INTO messages (id, sender, recipient, body, client_sent_at, server_seq, stored_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO NOTHING;
```

Then read the row by id and return it. If the insert did nothing because the row existed, the caller still gets the original `server_seq`. Do the counter increment and the insert in one transaction, so a crash cannot leave a gap you care about or a duplicate sequence number.

On the receiver, store incoming messages keyed by id. IndexedDB object stores with `keyPath: "id"` behave this way, and `put` on an existing key overwrites rather than duplicates. If you use SQLite or another table, an `INSERT OR IGNORE` works the same.

## 5. Outbox, inbox, and why the ack comes after saving

Three local storage ideas make the guarantees real.

The sender outbox is a local list of messages Alice wants to send. Each entry has the message id, recipient, body, state, attempt count, and next retry time. Alice writes to the outbox before the first network call. If the server is down or Alice closes the tab, the message is still in her outbox when she returns. When the ack arrives, the outbox entry is marked done.

The recipient inbox is Bob's local store of messages he has accepted. When a fetched message arrives, Bob writes it to the inbox. Only after that write commits does he send the ack. If Bob crashes between receiving the HTTP response and saving the row, he never acked, so the server still has the message pending and will return it again. That is the system working as intended.

The read state is Bob's cursor, the highest `server_seq` he has successfully saved and acked. He stores it with the inbox. On reload he sends `GET /messages?after=<cursor>`, and the server returns only undelivered messages after that point.

Use IndexedDB for structured client data in a real browser app. `localStorage` is synchronous and string-only, which is fine for a device token or a theme but awkward for message rows and cursors. Whichever you pick, wrap writes and cursor updates so the cursor never moves ahead of a saved message. Ack after save, advance cursor after ack.

## 6. Fetching with a cursor

The fetch endpoint does not return "page 2" or "the last 50 messages". It returns pending messages after a sequence number.

```sql
SELECT id, sender, recipient, body, client_sent_at, server_seq, stored_at
FROM messages
WHERE recipient = ? AND server_seq > ? AND delivered_at IS NULL
ORDER BY server_seq
LIMIT 100;
```

The cursor is the last `server_seq` Bob acked. The query sorts by the server's sequence, not by `sent_at`, so clock skew cannot reorder the mailbox. `delivered_at IS NULL` keeps unacked messages visible on redelivery. The limit caps how much one response can carry; if the result is exactly the limit, Bob polls again after advancing the cursor.

Offsets are a poor fit here. If you ask for "rows 100 to 120", a deletion or an inserted row shifts every later offset, and the client can skip or repeat rows. A cursor names a position in an append-only sequence, which stays stable. You will see the same idea again with sync cursors and replication positions.

When Bob acks message 42, the server sets `delivered_at` only if it is currently null:

```sql
UPDATE messages
SET delivered_at = COALESCE(delivered_at, ?)
WHERE id = ? AND recipient = ?;
```

Repeating the ack changes nothing and still returns 200. The `recipient = ?` check prevents one device from acking another device's mail. If no row matches, return 404 and do not leak whether the message exists for someone else.

## 7. Device identity, small but real

Before any message can be stored, the server needs to know who is sending. M1 uses a simple scheme:

1. On first run, the client generates a random device id and a random secret token of at least 32 bytes, encoded so it can be sent in a header.
2. The client calls `POST /devices` once to register, sending its device id and token.
3. The server stores a hash of the token, never the token itself.
4. Every later request sends `Authorization: Bearer <token>`. The server looks up the device, hashes the presented token, and compares.
5. The send endpoint forces `sender` to be the authenticated device id. Do not trust a `from` field supplied by the caller.

This is authentication, not encryption. In M1 through M3 the server can read message bodies, and that is fine while you debug locally. Write that limitation into `docs/architecture.md` so nobody mistakes it for private. M4 encrypts the body on the client. M6 and M8 harden tokens, TLS, rate limits, and authorization checks.

The client stores its token in local storage for now. A real client should treat it as sensitive: any script running on the page can read it. The threat model in M8 covers what that implies.

## 8. The offline test, step by step

Write the integration test before or alongside the code. The test starts the server against a temporary database, registers Alice and Bob, and then:

1. Alice sends message X while Bob has made no request at all.
2. Assert the response is a success and includes a `server_seq`.
3. Alice retries the same POST with the same id. Assert only one row exists and the `server_seq` is unchanged.
4. Bob fetches after cursor 0. Assert he receives X exactly once.
5. Bob fetches again before acking. Assert X is returned again. This shows redelivery is real.
6. Bob saves X locally, deduplicating by id, and acks X.
7. Bob fetches after the cursor and reconnects. Assert he receives nothing new.
8. An unauthorized device tries to fetch Bob's messages or ack Bob's message. Assert it is rejected.

In the browser, do the same by hand with two profiles. Open Alice in one profile and Bob in another, register both, close Bob's tab, send from Alice, then open Bob's tab and watch the message appear once.

## Common mistakes

- Acking before saving locally. A crash then loses a message the server thinks was delivered.
- Generating a new message id on every retry. The server stores duplicates.
- Using the fetch endpoint as a destructive read that deletes rows before ack. Lost acks then lose messages.
- Sorting or paginating by `client_sent_at` or offsets.
- Returning 201 before the database commit finishes.
- Forgetting the composite index, then polling every two seconds and wondering why the disk is busy.
- Trusting `sender` from the request body instead of the authenticated device.
- Writing plaintext in logs while planning to encrypt in M4. Do not log message bodies now.

## Check yourself

Tick each item when you can explain it without notes.

- [ ] I can trace one message from Alice's outbox through the server table to Bob's inbox and ack, including every place it is stored.
- [ ] I can explain at-most-once, at-least-once, and exactly-once effect, and why MomoSend chooses at-least-once plus dedupe.
- [ ] I can describe what happens when the server's response to a send is lost after the row was committed.
- [ ] I can explain why the ack is sent after the local save, not after displaying the message.
- [ ] I can say why the fetch cursor uses `server_seq` instead of client timestamps or offsets.
- [ ] I can name the index that makes the fetch query fast and explain what it costs on writes.

### Answer guide

1. Alice saves the message to her outbox, then POSTs it. The server validates, inserts the row and allocates `server_seq` in one transaction, and returns the sequence. The row is the second copy. Bob polls, receives the envelope, writes it to his inbox keyed by id, then acks. The server sets `delivered_at` once. Bob's cursor now points at the sequence. Copies exist in Alice's outbox and inbox, the server row, and Bob's inbox.
2. At-most-once may lose a message. At-least-once retries until acked, so duplicates are possible when acks are lost. Exactly-once over the wire is not achievable; dedupe by message id on server and receiver turns at-least-once into exactly-once effect.
3. The sender gets a timeout and retries with the same id. The server finds the existing row and returns the same `server_seq` without inserting again. The sender stops retrying once it sees the success.
4. If Bob acked before saving and crashed, the server would mark the message delivered and never send it again. Acking after the local write commits means a crash before save leaves the message pending on the server, so it is redelivered.
5. Client clocks drift and can be changed, so a timestamp cannot define a stable order or cursor. Offsets shift when rows are added or removed. A server-assigned monotonic sequence gives one total order per mailbox and a stable position.
6. `idx_messages_recipient_seq` on `(recipient, server_seq)`. It turns a full table scan into an index range scan for one recipient's pending rows. Every insert and update of those columns must also update the index, which costs some write work and disk space.

When these feel solid, go back to the course and start the M1 build tasks.
