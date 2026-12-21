# M1 lesson: One server and the mailbox

M1 builds the fallback path first. Two clients talk through one Fastify server and one SQLite file. If Bob is offline, the server holds the message until he returns. That durable queue is the part of MomoSend that must never lose a message.

![Sequence of one message: Alice posts, the server stores and assigns server_seq, Bob fetches, saves and acks](figures/m1-roundtrip.svg)

::: key
**The server is a durable queue, not a pipe.** Save before ack, ack after local save, and deduplicate by message id. Those three rules give exactly-once effect.
:::

## 1. The three endpoints

::: cards
`POST /messages` | Check auth, insert once, return `server_seq` only after commit
`GET /messages?after=<cursor>` | Pending messages for this device after the cursor, ordered by `server_seq`
`POST /messages/:id/ack` | Recipient confirms local save; set `delivered_at` once
:::

Start with polling every two seconds. It is wasteful but visible. A WebSocket push removes empty polls later, but the fetch-and-ack logic underneath stays the same.

## 2. Tables and indexes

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

CREATE INDEX idx_messages_recipient_seq ON messages (recipient, server_seq);
```

::: cards
`id` | Client-generated primary key; also the idempotency key
`server_seq` | Server-assigned increasing number per message; defines fetch order
`client_sent_at` | Untrusted display hint; never used for sorting
`delivered_at` | `NULL` means the message is still waiting
:::

::: warn
**Assign `server_seq` inside the same transaction as the insert.** Use a Postgres sequence later or a one-row counter in SQLite. A crash must not leave a committed message without its number.
:::

## 3. At-least-once plus dedupe

Exactly-once delivery on an unreliable network does not exist. What you can build is exactly-once effect: retry until acked, and make duplicates harmless.

![Two copies with the same id converge into one row and one chat bubble](figures/m1-dedupe.svg)

::: flow
1. Sender retries | Same message id on every attempt
2. Server dedupes | `PRIMARY KEY (id)` + `ON CONFLICT DO NOTHING`, return the existing row
3. Receiver dedupes | Inbox keyed by id; a second copy is ignored, then acked again
4. Result | Network may deliver twice; the chat shows one message
:::

| Failure | What happens |
| --- | --- |
| Server stored the row, response lost | Sender retries; server returns the same `server_seq`; one row |
| Bob fetched and saved, ack lost | Message is returned again; Bob ignores the duplicate and acks again |
| Copy arrives over both P2P and server | Same id; second copy is ignored; both are acked |

## 4. Outbox, inbox, and the ack rule

::: flow
1. Save outbox | Alice writes the message locally before any network call
2. Send | POST with the message id; keep retrying until an ack
3. Save inbox | Bob stores the message keyed by id, then advances his cursor
4. Ack | Only after the local write commits; the server sets `delivered_at` once
:::

::: key
**Ack means "I now hold this durably."** If Bob crashes between receiving and saving, he never acked, so the server redelivers. Advancing the cursor only after save keeps the client's position honest.
:::

## 5. Cursors and the fetch query

```sql
SELECT id, sender, recipient, body, client_sent_at, server_seq, stored_at
FROM messages
WHERE recipient = ? AND server_seq > ? AND delivered_at IS NULL
ORDER BY server_seq
LIMIT 100;
```

::: cards
Why a cursor | `after=server_seq` stays stable as rows arrive; offsets shift and can skip rows
Why not timestamps | Device clocks drift; only the server sequence defines mailbox order
Why the index | `(recipient, server_seq)` turns a full scan into a small range scan
Redelivery | `delivered_at IS NULL` keeps unacked messages visible until the ack lands
:::

## 6. Device identity and the offline test

::: cards
Identity | On first run generate a random device id and 32-byte token; register once
Server stores | Only a hash of the token, never the token itself
Each request | `Authorization: Bearer <token>`; sender is forced to the authenticated device
Not yet private | The server can read bodies until M4; write that limit in the architecture doc
:::

::: flow
1. Alice sends while Bob is offline | Server stores one row with a `server_seq`
2. Alice retries the same POST | One row, same `server_seq`
3. Bob fetches before acking | Gets the same message again: redelivery is real
4. Bob saves, acks, reconnects | Cursor moves past it; nothing new arrives
:::

::: warn
**Common mistakes.** Acking before saving locally. Generating a new id on retry. Deleting rows on fetch before ack. Sorting by `client_sent_at` or using offsets. Replying 201 before the commit. Forgetting the composite index. Trusting the `from` field from the request body. Logging message bodies.
:::

## Check yourself

- [ ] I can trace one message from Alice's outbox through the server table to Bob's inbox and ack, including every place it is stored.
- [ ] I can explain at-most-once, at-least-once, and exactly-once effect, and why MomoSend chooses at-least-once plus dedupe.
- [ ] I can describe what happens when the server's response to a send is lost after the row was committed.
- [ ] I can explain why the ack is sent after the local save, not after displaying the message.
- [ ] I can say why the fetch cursor uses `server_seq` instead of client timestamps or offsets.
- [ ] I can name the index that makes the fetch query fast and explain what it costs on writes.

::: answer
1. Alice's outbox → POST → server validates and inserts row + `server_seq` in one transaction → 201 → Bob polls → saves in inbox keyed by id → acks → server sets `delivered_at` once. Copies live in Alice's outbox/inbox, the server row, and Bob's inbox.
2. At-most-once may lose a message. At-least-once retries until acked but can duplicate. Exactly-once on the wire is impossible; dedupe by id on server and receiver turns at-least-once into exactly-once effect.
3. Alice times out and retries with the same id. The server finds the existing row and returns the same `server_seq`. No second row.
4. A crash after acking but before saving would lose the message forever, because the server would never redeliver it. Ack after commit means a crash before save leaves it pending.
5. Clocks drift and users can change them; offsets shift when rows appear or disappear. A server-assigned monotonic sequence gives one stable order and cursor position.
6. `idx_messages_recipient_seq (recipient, server_seq)`. It replaces a full table scan with an index range scan. Every insert and update of those columns also updates the index, costing some write work and disk.
:::
