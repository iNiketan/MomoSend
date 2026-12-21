# M3 lesson: Reliable messaging

M1 gets a message through. M2 adds a second path. M3 makes both paths trustworthy under lost acks, duplicates, early arrivals, retries, and restarts. It also makes the ticks honest.

::: key
**At-least-once delivery plus dedupe gives exactly-once effect.** The network may deliver twice; your system must act once and show one message.
:::

## 1. Every state needs evidence

![Message states: queued, sent, delivered, read, and failed, with the evidence that moves between them](figures/m3-state-machine.svg)

::: cards
queued | Saved in the outbox; nothing outside has confirmed it
sent | The server confirmed the row is committed
delivered | Bob saved it locally and sent a delivery ack
read | Bob's client reported the chat was visible
failed | A permanent error only: bad recipient, too large, blocked
:::

::: warn
**Running out of retries is not failure.** The message stays queued and retries with backoff. Only a permanent error becomes failed. Direct-path messages can jump straight from queued to delivered when Bob's ack arrives.
:::

## 2. Acks mean different things

![Four ack layers: transport, server storage, delivery, and read receipt, from weakest to strongest](figures/m3-ack-layers.svg)

::: key
**A server storage ack says "I have it", not "Bob has it".** A read receipt says the chat was on screen, not that Bob understood it. Map each UI tick to the evidence behind it.
:::

## 3. Dedupe on both sides

Duplicates are normal. They come from lost acks, retries, and a message taking both the direct and server paths.

::: flow
1. Same id everywhere | Retries and both routes reuse the message id; never regenerate it
2. Server dedupes | Primary key on id; repeat insert changes nothing and returns the stored row
3. Receiver dedupes | Inbox keyed by id; second copy is ignored for display
4. Still ack duplicates | Re-acking every copy is how the sender clears its outbox
:::

## 4. Ordering without a world clock

Device clocks drift, so `sent_at` cannot define order. Each sender numbers their own messages per conversation. Bob tracks the highest contiguous sequence from Alice.

![Alice sends seq 6,7,8,9; Bob receives 9 early, holds it, then releases it when 8 arrives](figures/m3-ordering.svg)

::: cards
Next expected seq | Accept, advance the contiguous value, drain any buffered messages that now fit
Early arrival | Buffer it briefly; do not display a gap
Duplicate | At or below the highest contiguous value: ignore for display, still ack
Stuck gap | After a short timer, retry unacked messages or fetch pending from the server
:::

Two senders have no protocol order between their streams. Each stream stays ordered and devices interleave by arrival. A single total order would need a server sequencer; 1:1 chat does not need one.

## 5. Timeouts, retries, and jitter

::: flow
1. Timeout | Wait for an ack using a measured round trip, not a guess
2. Backoff | delay = min(cap, base × 2^attempt) + jitter
3. Retry safely | Same id; retry timeouts, 5xx, 429; never retry 400 or 401
4. Give up only on terminal errors | Otherwise keep queued and slow down
:::

With `base = 1s`, `cap = 60s`, `jitter = 1s`: waits are 1 to 2s, 2 to 3s, 4 to 5s, 8 to 9s, then up to about 60s. Backoff protects a recovering server; jitter stops every client retrying at the same instant.

::: cards
Read receipt rule | Send only when the chat is open and the tab is visible, not from a notification preview
Batch receipts | One receipt covering many ids or a sequence beats fourteen messages
Privacy | Read receipts are optional in many products; if off, never fake read state
Idempotent | Keep the first timestamp; a read receipt also implies delivered
:::

## 6. The test matrix

| Scenario | What the test must assert |
| --- | --- |
| Both offline, then reconnect | Every message arrives once, in order |
| Server response lost after commit | Retry returns the same `server_seq`; one row |
| Delivery ack lost | Message is redelivered; receiver ignores duplicate and acks again |
| Direct copy plus server copy | One bubble in the inbox; sender outbox clears |
| Seq 9 arrives before seq 8 | 9 is hidden until 8 arrives or the gap timer fires |
| Burst of 50 and server restart mid-send | All 50 exist once; retries converge |
| Read receipt arrives before a late delivery ack | State never moves backward |

::: warn
**Common mistakes.** Marking messages failed while the server is merely down. Fixed retry intervals with no jitter. Showing out-of-order messages and jumping them later. Treating delivery acks as read receipts. Letting late acks undo read state.
:::

::: lab
**Design lab.** Count control messages per user message on the direct path and on the server path. Update the M0 capacity estimate with the real multiplier. Then draw the full failure matrix from memory.
:::

## Check yourself

- [ ] I can describe what queued, sent, delivered, read, and failed each mean and which piece of evidence moves a message between them.
- [ ] I can name four kinds of acknowledgements and say what each one proves.
- [ ] I can trace how a message sent over both the direct path and the server path ends up appearing once in the chat.
- [ ] I can explain why ordering uses per-sender sequence numbers instead of `sent_at`, and how a receiver handles a gap.
- [ ] I can write the backoff formula and explain what jitter prevents.
- [ ] I can list the failure matrix from memory for at least four rows.

::: answer
1. Queued: saved in the outbox, no confirmation. Sent: the server stored it. Delivered: Bob acked after local save. Read: Bob's chat was visible and he sent a receipt. Failed: permanent error. Each transition comes from an ack, receipt, or error, never a timer alone.
2. Transport ack: bytes arrived. Server storage ack: row committed. Delivery ack: Bob's device saved it. Read receipt: chat was on screen. Only the last two speak to Bob.
3. Both copies share the id. The server's primary key refuses a second row, the receiver's inbox is keyed by id, and the receiver re-acks each copy so the sender can clear its outbox.
4. Clocks drift and can be changed. Each sender numbers their own messages; the receiver accepts the next expected sequence, buffers early ones, and uses a gap timer plus retry or fetch to recover. Cross-sender order is not defined.
5. `min(cap, base * 2^attempt) + random jitter`. Backoff avoids hammering a recovering server; jitter spreads simultaneous retries over time.
6. Lost response → retry gets same row. Lost direct ack → server fallback, receiver dedupes. Lost delivery ack → redelivery and a repeated ack. Early arrival → buffered until the gap fills.
:::
