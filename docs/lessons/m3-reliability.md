# M3 lesson: Reliable messaging

By the end of M1 a message gets from Alice to Bob through the server. By the end of M2 it can also go directly. M3 makes the whole thing trustworthy under bad conditions: lost acknowledgements, duplicate deliveries, out-of-order arrivals, bursts, retries, and restarts. It also gives the user an honest answer to "did Bob get it?"

Read primer sections 2, 5, and 7 alongside this lesson.

## What reliable means here

Reliability is a bundle of separate promises:

- Nothing is silently lost. A message Alice chose to send stays in her outbox until Bob's device confirms it saved it.
- No duplicate effects. Bob may receive the same bytes twice, but the chat shows one message.
- Per-sender order holds per conversation. Bob never displays Alice's message 7 above her message 6.
- States are honest. Queued, sent, delivered, read, and failed each mean something specific, and none claims more than the system knows.
- Failures are visible and recoverable. Retries continue in the background; terminal errors show up.

Exactly-once delivery over a network is impossible. At-least-once plus dedupe gives exactly-once effect, and every design choice below follows from that.

## The sender's state machine

Each message in Alice's outbox moves through states. Draw it on paper; here is the shape:

```
             transport/server accepted
   queued ------------------------------> sent
     |                                      |
     |  Bob acks local save                 |  Bob acks local save
     +-------------------------------------> delivered
     |                                      |
     |                                      |  Bob opens the chat
     |                                      +-----> read
     |
     |  terminal error (invalid recipient, size too large, rejected)
     +-------------------------------------> failed
```

Queued means the message is saved locally and no external part of the system has confirmed it. The sender outbox holds it, attempt counters start at zero, and a timer decides when to try next.

Sent means the server confirmed it stored the message. On the mailbox path, that is the server's 201 response. On the direct path there is no durable middleman, so a direct message can move straight from queued to delivered when Bob's ack arrives. It is fine for a transition to be skipped.

Delivered means Bob's client saved the message to its local inbox and sent a delivery ack. The ack carries the message id, and the sender sets `delivered_at` for that message. This is the strongest promise the sender can actually verify.

Read means Bob's client reported that the user opened the conversation and saw the message. Read receipts are a separate, optional message. A device that never shows the chat never sends one.

Failed is for permanent errors only: unknown recipient, body over the limit, a blocked or removed device. Running out of retry attempts is not failed. It means queued with a longer wait or a "waiting to send" hint in the UI. Never mark a message failed just because the network is down.

Some products show a clock for queued, one tick for sent, two ticks for delivered, and colored ticks for read. Whatever icons you use, map each one to a state, and map each state to evidence.

## Acknowledgement layers

There are several different acks in a messaging system. They look similar and mean different things.

| Ack | Sent by | Means | Does not mean |
| --- | --- | --- | --- |
| Transport | TCP, WebRTC, WebSocket | Bytes reached the other process's buffer | The message was saved or shown |
| Server storage ack | Server | The row is committed in the mailbox | Bob has it |
| Recipient delivery ack | Bob's client, after local save | Bob's device durably has it | Bob has seen it |
| Read receipt | Bob's client, after opening the chat | The chat was on screen | Bob read or understood it |

Attaching each receipt to the right state avoids false promises. A message can sit at sent for hours while Bob is offline, and the sender UI should show exactly that, not "delivered".

On the direct path, the delivery ack travels over the data channel if it is open, otherwise over the server connection. Bob's client acks after saving, not after receiving the bytes. If the ack is lost, Alice's outbox retries. Bob may get the same message over the direct channel again, or later through the server. He dedupes by id and re-acks every copy. Re-acking duplicates is not wasteful; it is how the sender eventually learns the message arrived.

Delivery acks for many messages can be batched. If Bob saves ten messages, one ack listing all ten ids saves overhead. Start with one ack per message for clarity, then batch if your capacity estimate says it matters.

## Dedupe on both sides

Duplicates are normal in this system. They can come from a lost ack and retry, from a message going over both direct and server paths, or from a bug you have not found yet. Dedupe is the wall that keeps them out of the UI.

On the server, the message id is the primary key. A repeated insert with the same id changes nothing and returns the stored row. On the receiver, store messages keyed by id and ignore a second write of the same id. On the sender, the same id stays on every retry. Never regenerate the id when retrying. If the UI's send button is clicked twice, create two ids, because the user sent two messages.

A dedupe table or keyed store grows forever if messages do too, but that is the same as your message history. If you use a separate "seen ids" cache, give it a time to live longer than any retry window. Keying the inbox by id avoids a second structure.

Acks are idempotent too. Setting `delivered_at` on a message that is already delivered leaves the first timestamp. Repeating a read receipt leaves the first read time. Use `COALESCE(delivered_at, ?)` so the first truth wins.

## Ordering without a world clock

Alice's device says message A was sent at 10:00:00.100. Bob's device says his reply was sent at 10:00:00.050, because Bob's clock is slow. If you sort by `sent_at`, Bob's reply appears before Alice's question. Both users see a confusing history, and each device might show a different order.

Wall clocks are not ordering. They are display hints. What you can use instead:

- Per-sender sequence numbers. Alice keeps one counter per conversation. Message 1, 2, 3, and so on. Bob keeps one counter for his own messages. Each sender's messages form a totally ordered stream.
- The server's mailbox sequence, `server_seq`. This gives one total order for messages that pass through the server mailbox. Direct messages have no `server_seq` until or unless they also reach the mailbox.

So each side gives each message a `seq` for its conversation and sender:

```json
{
  "id": "msg-7",
  "from": "alice",
  "to": "bob",
  "seq": 7,
  "sent_at": 1766000000100,
  "kind": "message",
  "body": "see you at 6",
  "prev_seen": 12
}
```

`seq` orders Alice's messages to Bob. Bob tracks `highestContiguousSeqFromAlice`. When message 9 arrives before message 8, he stores it locally but holds it out of the visible sequence as a buffered message, briefly. When 8 arrives, he displays 8 and then 9. When 8 does not arrive within a short window, Bob asks Alice's side or the server for the missing range instead of waiting forever.

Sequence rules on the receiver:

- A `seq` at or below the highest contiguous value is a duplicate. Ignore it for display, but still ack it.
- A `seq` exactly one above is the next message. Accept it, advance the contiguous value, then drain any buffered messages that fit.
- A `seq` more than one above is out of order. Buffer it and start a gap timer.
- A gap that does not fill after the timer means loss somewhere. The outbox should retry unacked messages, so the missing message will come again. If it does not, fetch pending from the server.

What about two senders talking at once? Alice's message 7 and Bob's message 3 have no protocol-defined order between them. Each sender's stream is ordered, and each device interleaves the streams by arrival or display time. The two devices may disagree slightly about whether Bob's reply came before or after Alice's last message. For a chat that is acceptable. If you need a single total order across both senders, you need a single sequencer: the server assigns a conversation sequence, or the devices run a consensus protocol. Both are much heavier than 1:1 chat needs, which is why we keep per-sender sequences and the mailbox's `server_seq` separate.

In M1's test, both sender and receiver lived in the same script. In M3, test out-of-order arrival deliberately: deliver message 9 before 8 and assert 9 stays hidden until 8 arrives, or the gap timer fires.

## Timeouts, retries, and jitter

A timeout is how long you wait before deciding a response is not coming. Without one, a broken connection holds a message in limbo forever.

A retry is another attempt after a timeout or failure. Retrying is safe for messages because the id makes duplicates harmless. Not every error deserves a retry:

| Error type | Retry? | Example |
| --- | --- | --- |
| Transient network error | Yes, with backoff | Connection reset, timeout, 503 |
| Server overload | Yes, with backoff | 429, 503 during a spike |
| Permanent client error | No, mark failed | 400 invalid recipient, 413 body too large |
| Auth failure | No, until credentials are fixed | 401, 403 |
| Unknown outcome | Yes, same id | The request may or may not have been processed |

For retries, use exponential backoff with jitter. Without backoff, a server that is down gets hammered. With backoff but no jitter, every client that lost the same server retries at the same instants, producing a thundering herd. Jitter spreads them out.

A standard formula:

```
delay_ms = min(cap_ms, base_ms * 2^attempt) + random(0, jitter_ms)
```

For example, with `base_ms = 1000`, `cap_ms = 60000`, and `jitter_ms = 1000`:

| Attempt | Before jitter | After jitter |
| --- | --- | --- |
| 0 | 1 s | 1 to 2 s |
| 1 | 2 s | 2 to 3 s |
| 2 | 4 s | 4 to 5 s |
| 3 | 8 s | 8 to 9 s |
| 6 | 60 s cap | 60 to 61 s |

Add "full jitter" if you want a wider spread: pick a random number between zero and the backoff value. Cap the delay so messages still get through after an outage, and reset the attempt count on success.

Timeouts should come from measured round-trip times, not guesses. A local server answers in milliseconds, so a server timeout of a few seconds is generous. A direct data channel ack should also arrive in a second or less on a healthy network. Use a separate, longer timer before going to the mailbox, so a slow network gets a chance while a dead connection does not stall for a minute.

Remember the sender outbox is what makes retries possible across a page reload. Store `attempts` and `next_attempt_at` with each message so timers can resume after reopening the app.

## Read receipts

A read receipt is a statement from Bob's client: this conversation was open and visible, and these message ids were on screen. It is not proof of comprehension and it is not a delivery ack.

Good rules for v1:

- Send a read receipt when the chat is the active view and the tab is visible. Do not mark messages read from a notification preview or a background tab.
- Batch receipts. When Bob opens a chat with fourteen unread messages, one receipt listing them or one covering "up to Alice's seq 12" is better than fourteen messages.
- The sender only moves messages to read when the receipt arrives. Delivery can happen while Bob's phone is in his pocket; read waits.
- Read receipts are privacy-sensitive. Many products let users turn them off. If you add that option, the sender's UI must not show read when receipts are off. Do not fake it.
- A read receipt is idempotent; keep the first read time.

When a receipt arrives for a message that is still queued or sent on the sender's side, something is wrong. Apply the delivery ack implied by a read receipt (read implies delivered) so states never go backward.

## The failure matrix you must be able to explain

| Scenario | What happens | Why nothing is lost or duplicated in the UI |
| --- | --- | --- |
| Server stores row, response lost | Alice times out, retries same id | Server returns existing row, one message |
| Direct message arrives, direct ack lost | Alice times out, sends same id via server | Bob dedupes and re-acks, Alice clears outbox |
| Bob receives, saves, ack lost | Server keeps message undelivered, returns it on next poll or reconnect | Bob sees id again, ignores duplicate, acks again |
| Messages 9 and 8 arrive in that order | 9 is buffered, 8 accepted, then 9 displayed | Per-sender sequence numbers |
| Burst of 50 messages | Client sends or fetches in batches, sequence numbers preserve order | Cursor fetch ordered by `server_seq` or `seq` |
| Server restarts mid-send | Uncommitted request fails, client retries with same id | Transaction and idempotent insert |
| Bob reinstalls and loses local data | Server messages still pending if unacked, or already delivered and gone from mailbox | At-least-once only promises until a durable ack. Backups and history sync are later topics |

That last row is worth thinking about. Once Bob acks, the server may delete the row according to retention policy. If Bob then loses his device, the message is gone unless he backed it up or another device has a copy. That is a product tradeoff, not a bug. Write it down in M8.

## Testing the matrix

Each row in the matrix belongs in an automated test or a scripted manual check:

- Simulate a lost server response by making the test client ignore the first response and retry.
- Simulate a duplicate by sending the same POST twice and by delivering the same WebRTC envelope twice.
- Simulate out-of-order delivery by inserting or delivering seq 9 before seq 8 and asserting display order after the gap fills.
- Simulate a lost ack by having the test receiver process a message without returning the ack, then letting redelivery occur.
- Send 50 messages in a loop and assert all 50 exist once, in order.
- Restart the server process between commit and response where your test harness allows it, and assert the retry converges.

In the browser, add a hidden debug panel or use devtools to inspect the outbox and inbox. Seeing states change when you kill the server or close a tab is the fastest way to build intuition.

## Common mistakes

- Marking messages failed after a few retries while the server is just down.
- Using a fixed retry interval with no jitter, then watching every client hit the server together.
- Putting read receipts in the same message type as delivery acks and confusing the UI.
- Treating `delivered_at` as the time the message was displayed rather than the time it was durably saved.
- Displaying out-of-order messages immediately and later jumping them around, instead of buffering briefly.
- Letting the read state move backward when a late delivery ack arrives after a read receipt.
- Forgetting that a duplicate delivery still needs an ack.

## Check yourself

Tick each item when you can explain it without notes.

- [ ] I can describe what queued, sent, delivered, read, and failed each mean and which piece of evidence moves a message between them.
- [ ] I can name four kinds of acknowledgements and say what each one proves.
- [ ] I can trace how a message sent over both the direct path and the server path ends up appearing once in the chat.
- [ ] I can explain why ordering uses per-sender sequence numbers instead of `sent_at`, and how a receiver handles a gap.
- [ ] I can write the backoff formula and explain what jitter prevents.
- [ ] I can list the failure matrix from memory for at least four rows.

### Answer guide

1. Queued: saved in the outbox, no confirmation. Sent: the server stored it. Delivered: the recipient acked after saving locally. Read: the recipient reported the chat was visible. Failed: a permanent error. Direct messages may skip sent. Each transition is caused by an ack, receipt, or error, never by a timer alone.
2. Transport ack means bytes arrived. Server storage ack means the row is committed. Recipient delivery ack means Bob's device saved it durably. Read receipt means the chat was on screen. Only the third proves delivery and only the fourth is evidence of reading.
3. Both copies carry the same id. The recipient's inbox is keyed by id, so the second copy does not create a second message, and the recipient re-acks every copy. The server also refuses a second row with the same id.
4. Device clocks differ and can be changed, so timestamps cannot order messages. Each sender numbers their own messages within the conversation. The receiver accepts the next expected sequence, buffers early arrivals, and uses a gap timer plus retries or mailbox fetch to recover a missing message. Cross-sender order is not defined by the protocol.
5. `min(cap, base * 2^attempt) + random jitter`. Backoff avoids hammering a recovering server. Jitter prevents all clients from retrying at the same moments, which would otherwise produce a synchronized storm.
6. Examples: lost response leads to a retry and the server returns the existing row. Lost direct ack leads to the server fallback and receiver dedupe. Lost delivery ack leads to redelivery and a repeated ack. Early arrival is buffered until the gap fills.

When the matrix makes sense, return to the course and start the M3 build tasks.
