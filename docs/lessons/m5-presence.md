# M5 lesson: Presence and live signals

Presence makes a chat feel alive: online dots, "typing...", unread badges, last seen. All of it is optional information about the present moment. None of it may ever put a message at risk.

::: key
**Split durable facts from ephemeral hints.** Messages, acks, and receipts are facts: persisted, retried, deduplicated. Presence and typing are hints: best effort, expiring, never allowed to change message state.
:::

## 1. Two lanes of data

::: cards
Durable facts | Messages, delivery acks, read receipts → outbox, retries, Postgres
Ephemeral hints | Presence, typing, "recording" → direct or WebSocket only, expire, never stored
Rule of thumb | If losing it only makes the UI briefly wrong, it is a hint
Never | Queue a typing indicator for minutes, or fail a message because presence timed out
Android background | The OS suspends backgrounded apps and closes sockets; presence expires honestly, and reopening or an FCM wake-up reconnects and fetches
:::

## 2. Presence lifecycle

Presence answers one question: does this device have a live connection right now? On one server that is a map in memory; later it becomes a Redis key with a time to live.

![Presence timeline: connect, heartbeats keep online, timeout sweep marks offline, reconnect registers again](figures/m5-presence-lifecycle.svg)

::: cards
Heartbeat | Client pings every ~30s; server refreshes last-seen; a sweep expires stale entries
Why timeout needed | Phone asleep or a half-open socket never sends a TCP close
Scale rule | 1M connections × one ping per 30s ≈ 33,000 pings/s → never write heartbeats to Postgres
Values | Heartbeat interval shorter than TTL, e.g. 30s ping with a 90s expiry; UI typing expires in ~5s
Last seen and privacy | Presence is metadata; if the user disables it, the server must not send it
:::

## 3. Typing indicators and other hints

::: cards
Route | Direct channel when open, otherwise forwarded over the server WebSocket
Storage | Never in the mailbox; never in the outbox; never retried
Throttle | Send "started" at most every 2 to 3 seconds while typing; "stopped" when cleared
Expire on receiver | Show "typing" for at most ~5 seconds after the last event
Reconnect | Do not replay old typing events
:::

## 4. Reconnect without a stampede

![Two charts: without jitter clients retry at the same instants, with backoff and jitter attempts spread over time](figures/m5-reconnect-jitter.svg)

::: flow
1. Detect the drop | Socket close, missed pong, failed fetch, ICE failed
2. Back off with jitter | 1s, 2s, 4s, 8s up to ~30s with randomness; retry now when Android connectivity returns
3. Re-register | New socket means a new session: register presence and subscribe again
4. Recover in order | Fetch pending from the saved cursor → save → ack → resume the outbox
5. Reset backoff | Only after a successful connection
:::

::: cards
Why jitter | After an outage, thousands of clients retry in lockstep without it
Wrong assumption | "The server remembers my socket across reconnect." It does not
Hints out of order | Typing-stopped can arrive before typing-started; timestamp and expire hints
Never derive message state | A message sent just before Bob went offline stays sent and pending
:::

## 5. Unread counts and notifications

::: cards
Unread count | Messages in the local inbox above the conversation's read cursor
Read cursor | Advances when the chat is open and visible; that also triggers the read receipt
Notifications | Ask permission after engagement; only for others when chat is not focused; dedupe by message id
Honest UI | Show connecting, online, offline, queued; a stuck spinner with no state is worse
:::

::: lab
**Design lab.** With 1M connections and a 30s heartbeat, heartbeats are ~33k/s. Decide where presence lives and what happens to those keys when an instance dies: TTL expiry versus deleting on graceful shutdown. Then design the five-minute outage: 50,000 clients reconnecting with backoff and jitter. What is the peak reconnect rate?
:::

::: warn
**Common mistakes.** Writing heartbeats to the database. Expiring presence on one missed beat. Replaying typing events on reconnect. Relying on "stopped typing" arriving. Using a fixed reconnect delay after an outage. Keeping unread counts in a second counter that drifts from the inbox.
:::

## Check yourself

- [ ] I can explain the difference between durable facts and ephemeral hints and give two examples of each.
- [ ] I can describe the full lifecycle of presence from connect through heartbeat, timeout, and disconnect.
- [ ] I can explain why heartbeats must not be written to the main database at large scale.
- [ ] I can list the rules that keep a typing indicator harmless.
- [ ] I can write a reconnect loop with exponential backoff and jitter and explain why jitter matters after an outage.
- [ ] I can say where unread counts should come from and why.

::: answer
1. Durable facts: messages, delivery acks, read receipts. They are persisted, retried, and deduped. Hints: presence, typing, live connection state. They are best effort, expire, and never change message state.
2. Socket opens and registers. Heartbeats refresh last-seen. A sweep removes entries past the timeout, catching half-open sockets. Close removes immediately and records last seen. Reconnect means registering again.
3. 1M connections at 30s intervals is ~33k heartbeats/s, competing with real writes and disk. Presence belongs in memory or a TTL key-value store.
4. Forward or send direct, never store in the mailbox, never retry, throttle sends, expire on the receiver, do not replay after reconnect.
5. On drop, retry with growing randomized delays, reset on success, try immediately when Android connectivity returns. Jitter spreads many clients over time so a recovering server is not hit by all of them at once.
6. From the local inbox above the conversation's read cursor. The cursor advances when the chat is visible, which also sends the read receipt. Recompute if the badge disagrees.
:::
