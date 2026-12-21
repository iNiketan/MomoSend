# M5 lesson: Presence and live signals

Presence is the feature that makes a chat feel alive: a green dot, "typing...", "last seen 10 minutes ago", an unread badge, a notification. All of it is optional information about the present moment. None of it should ever put a message at risk.

Read primer sections 2, 4, and 7 alongside this lesson.

## Durable facts and ephemeral hints

MomoSend now has two kinds of data.

Durable facts are messages, delivery acks, and receipts. They are stored in the mailbox, retried until acknowledged, deduplicated by id, and survive restarts. If a durable fact is lost, the user is harmed.

Ephemeral hints are presence, typing indicators, and unread badges derived from local state. They describe right now. If a hint is lost, the worst outcome is a stale dot or a missing typing animation. They should never be queued in the mailbox, should never be retried for minutes, and should never be allowed to change a message state.

This split gives a simple rule for every live signal:

- If losing it would confuse the user about what messages exist, it is durable and goes through the outbox.
- If losing it only makes the UI briefly wrong, it is a hint, sent best effort and expired by a timer.

Typing "..." that stays forever because a durable queue retried it is a classic bug. So is marking a message failed because a presence update timed out.

## How presence works

Presence answers a simple question: does this device currently have a live connection to the service?

On a single server, the answer can live in memory. The signaling WebSocket from M2 is already a persistent connection per online device. Keep a map:

```
online: Map<deviceId, { socket, lastHeartbeatAt }>
```

A device is online when its socket is open and its most recent heartbeat is within the timeout window. The basic lifecycle:

1. Device connects over WebSocket and authenticates.
2. Register: server adds the device to the map and notifies devices that care, or lets them query.
3. Heartbeat: client sends a small ping every interval, for example 25 seconds. Server replies with pong and updates `lastHeartbeatAt`. A server-side sweep marks entries stale after, say, 60 seconds without a heartbeat.
4. Disconnect: socket closes, server removes the entry and broadcasts offline with a last-seen timestamp.
5. Timeout without close: sometimes the TCP connection never closes. A phone goes through a tunnel, a laptop sleeps, a NAT expires the mapping silently. The heartbeat sweep catches these and marks the device offline.

Online means the server has a live socket. It does not mean the user is looking at the app, is not in a meeting, or has the chat open. Those are different signals and you should not fake them. "Typing" comes from the app, and "read" comes from the chat view.

Last seen is the time of the last heartbeat or disconnect. It is a hint and can be slightly wrong. Do not treat it as a timestamp with legal precision.

### Choosing heartbeat and timeout values

Two intervals matter: how often the client pings, and how long the server waits before declaring the device gone. They trade detection speed against traffic and battery.

If the heartbeat is 30 seconds and the timeout is 90 seconds, a silent disconnect is noticed in 90 seconds. That is fine for chat presence. Typing indicators expire faster in the UI, around 5 seconds, because they come as events and the UI clears them on a timer.

The key rule from the scale lab: heartbeats must never become database writes. One million online devices heartbeating every 30 seconds produce about 33,000 heartbeats per second. Writing each to Postgres would dwarf actual message traffic. Presence lives in memory on a single node, or in Redis with a time to live when there are several nodes. M6 makes that move.

### Presence privacy

Presence leaks activity patterns. Some users turn off last seen or online status. For v1, keep presence simple and local to your own devices. Note in the architecture doc that presence is metadata, just like message timing. If you later add privacy toggles, the server must not send what a user disabled.

## Typing indicators and other ephemeral signals

A typing indicator is one small ephemeral message:

```json
{ "kind": "typing", "from": "alice", "to": "bob", "state": "started", "at": 1766000010000 }
```

Rules that keep it harmless:

- Send it over the direct channel when one is open, otherwise over the WebSocket to the server. The server forwards it if the recipient has a live socket and drops it otherwise.
- Never store it in the mailbox. Never retry it. If it is lost, nobody cares.
- Throttle. Send "started" at most once every two or three seconds while the user keeps typing, and send "stopped" when the input is cleared or after a few seconds of inactivity.
- Expire on the receiver. The UI shows "typing" for at most five seconds after the last event, then clears it. Do not rely on a "stopped" event arriving.
- Ignore typing from a device whose message channel is not authenticated. It is cosmetic, so a dropped or forged typing event is not a security incident, but do not let it carry data.
- On reconnect, do not replay old typing events.

The same pattern fits other live hints later: recording audio, dragging a file, or "Alice is on this chat". Treat them all as expiring, best-effort events. Your test for whether something is ephemeral: if the server restarts, is it fine to forget it? If yes, it is a hint.

## Reconnect logic that does not stampede

Networks drop. Tabs sleep. Servers deploy. The client needs a reconnect loop for both the WebSocket and the direct channels.

A good loop has these parts:

- Detect the drop. A WebSocket `close` or `error` event, a missed heartbeat pong, or a failed fetch. For direct channels, ICE connection state changes to `disconnected` or `failed`, or the data channel closes.
- Back off. Retry immediately once, then wait with exponential backoff and jitter, just like M3. For example 1 second, 2, 4, 8, up to 30 seconds, with random jitter. Reset the delay after a successful connection.
- React to real network changes. Browsers fire `online` and `offline` events, and some expose connection type changes. On `online`, try once right away instead of waiting out a long backoff.
- Re-establish state in the right order after connecting: authenticate and register presence, re-subscribe to notifications, fetch pending messages from the saved cursor, send delivery acks for anything newly saved, and then resume sending the outbox.
- Never assume the server remembers you across a reconnect. Your device id and token identify you; the new socket is a new session.

Why jitter matters becomes obvious after a server restart. Suppose 10,000 clients were connected and the server comes back after five seconds. Without jitter and with a fixed one-second retry, all of them reconnect at the same instant, twice. With exponential backoff and jitter, reconnects spread over several seconds, and the server and database can keep up. You will see this directly in M6 Experiment E, but build the habit now.

Presence must also recover. If the client reconnects to a different server process later, that process has never heard of this device until it registers again. Registering on every connect, not just on app start, is what keeps presence honest.

## Event ordering for hints

Hints can arrive out of order because they travel on different paths or are delayed. A "typing stopped" event sent after "typing started" can arrive before it. A presence offline event can arrive after the message that was sent before the disconnect.

A few habits keep the UI sane:

- Timestamp every hint with the sender's clock and treat it as a hint that expires. For typing, the receiver shows it only if the timestamp is recent.
- Attach a short-lived sequence or version to presence transitions if the UI needs to ignore older ones. For v1, a simple rule such as "offline wins over a stale online event" is enough.
- Never derive message state from presence. A message sent just before Bob went offline is still sent and pending, not failed.
- When in doubt, recompute from durable state. On reconnect, the mailbox and local inbox are the truth. Hints are rebuilt from the new connection.

## Unread counts and notifications

Unread counts are local state. Store a read cursor per conversation on the device: the highest peer sequence number the user has seen in that chat. Unread count is the number of saved messages above that cursor. When the chat is open and visible, advance the cursor and send a read receipt. When it is closed, the count stays. This keeps unread badges correct without any server-side counter.

Browser notifications are an ephemeral UI feature with a permission prompt. Good rules:

- Ask for permission only after the user has engaged, not on first page load.
- Notify only for messages from other people when the chat is not focused or the tab is hidden. Never notify for your own messages or for messages already visible.
- Include the sender name and a generic "New message" if you want to avoid showing content on a lock screen. After M4, the notification is generated on the client after decryption anyway.
- Clicking a notification focuses the tab and opens that chat, which is the natural moment to send the read receipt.
- Deduplicate notifications by message id so a redelivered message does not notify twice.

Unread counts and notifications should be derived from the inbox and read cursor. If they ever disagree with the message list, recompute them from durable data instead of adding another counter to keep in sync.

## How M5 changes the pieces you already have

The signaling WebSocket from M2 now carries three kinds of traffic: signaling messages, presence updates with heartbeats, and ephemeral hints like typing. Keep them distinguishable by a `kind` field and a small router on both ends. Durable messages still go through the outbox and the mailbox. Typing and presence never enter the outbox.

The client gains a connection supervisor. It owns the WebSocket reconnect loop, presence registration, heartbeat timer, online/offline indicators, and a visible "connecting" state. A user who sees "connecting" understands why a message is still queued. A stuck spinner with no state is worse than an honest "offline, message will send when connected".

The server gains a heartbeat sweep and a presence map. On a single node these are small. Write them so they can move to Redis later. The shape of the Redis version is the same: a key per device with a time to live, refreshed on heartbeat, and a publish when state changes.

## Testing live behavior

Test failures, not just the happy path:

- Open two profiles, confirm online and typing appear and clear.
- Stop the server process for ten seconds. Both clients should show offline, keep outbox messages queued, and reconnect with spread out attempts when it returns.
- Disconnect only the signaling WebSocket and keep the direct channel. Existing direct messages should still flow, and presence should show reconnecting or offline until the socket returns.
- Put a device to sleep or disable its network without closing the tab. Presence should expire after the timeout, not stay online forever. On wake, it should re-register and recover.
- Open two tabs for the same device and confirm unread counts do not double count.
- Throttle the network and confirm typing indicators time out instead of sticking.

## Design lab guide

The M5 lab asks you to reason about presence at a million connections before building for it.

First, estimate heartbeat load: one million sockets pinging every 30 seconds is 33,333 pings per second. Thirty thousand small messages per second is cheap for a WebSocket server tier, but writing each to a relational database is not. So presence should be kept in process memory or Redis, with a time to live, and only state transitions published to interested devices.

Second, think about what happens when an instance dies. If presence lives in one process's memory, its million keys vanish with it, and clients reconnect elsewhere and re-register. That is acceptable for hints. If presence lives in Redis with a 60-second time to live, dead entries expire naturally, with up to 60 seconds of ghost presence. On graceful shutdown, delete the keys belonging to the instance. Compare those two failure modes in a short paragraph.

Third, design the five-minute outage. Fifty thousand clients are waiting to reconnect. What is the backoff curve? How is jitter added? What is the maximum reconnect rate the server pool can accept? Should presence registration be batched? You do not need exact numbers, but show that you understand the burst shape. M6 will let you test it with a load generator.

## Check yourself

Tick each item when you can explain it without notes.

- [ ] I can explain the difference between durable facts and ephemeral hints and give two examples of each.
- [ ] I can describe the full lifecycle of presence from connect through heartbeat, timeout, and disconnect.
- [ ] I can explain why heartbeats must not be written to the main database at large scale.
- [ ] I can list the rules that keep a typing indicator harmless.
- [ ] I can write a reconnect loop with exponential backoff and jitter and explain why jitter matters after an outage.
- [ ] I can say where unread counts should come from and why.

### Answer guide

1. Durable facts are messages, delivery acks, and read receipts. They are persisted, retried, and deduplicated. Ephemeral hints are presence, typing indicators, and live connection state. Losing a hint only makes the UI briefly wrong, so hints are best effort, expire on the receiver, and never change message state.
2. A device opens its socket, authenticates, and registers in the presence map. Heartbeats refresh its last-seen time. A sweep removes entries that miss their timeout, catching half-open connections. A close removes the entry immediately. Offline state records the last-seen time. Recovery means registering again on every reconnect.
3. At one million connections and a 30-second interval, heartbeats are about 33,000 per second. Writing that to Postgres would compete with real message writes and disk. Presence belongs in memory or a key-value store with expiry.
4. Typing goes direct when possible or over the server WebSocket for forwarding only. It is never stored in the mailbox, never retried, throttled on send, and expired on the receiver after a few seconds. On reconnect it is not replayed.
5. On a drop, retry with exponential backoff and random jitter, reset on success, and attempt immediately when the browser reports the network is back. Jitter spreads many simultaneous reconnects over time so a recovering server is not hit by every client at once.
6. Unread counts derive from messages in the local inbox above the conversation's read cursor. The read cursor advances when the chat is open and visible, which also triggers a read receipt. Recompute from the inbox if the badge ever disagrees.

When these feel solid, return to the course and start the M5 build tasks.
