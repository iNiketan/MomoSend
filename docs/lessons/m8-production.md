# M8 lesson: Production readiness

By M7 MomoSend runs as several app servers, Postgres, Redis, and a load balancer. M8 makes it something you can leave running on your local machine without surprises: it authenticates devices properly, limits abuse, keeps logs and metrics, survives failures, has backups that actually restore, and has numbers that define "working".

Read primer sections 7 and 8 alongside this lesson.

## 1. Security: who are you and what may you do

Two questions, two words.

Authentication answers "who is making this request?" Authorization answers "is this device allowed to do this specific thing?"

MomoSend's authentication is the device token from M1: a random secret generated on the device and registered with the server. Harden it like this:

- Store only a hash of the token on the server, never the token itself. Hashing with a slow password-style hash is optional for a random 32-byte token; a keyed hash or SHA-256 is fine because the token has high entropy. Compare hashes in constant time if practical.
- Send tokens only over TLS or a private network such as Tailscale. A bearer token over plain HTTP is readable by anyone on the network path. The load balancer should terminate TLS, and the reverse proxy should be the only public entry point.
- Keep tokens out of URLs, logs, error messages, and analytics.
- Rotate a token by issuing a new one and revoking the old hash. A stolen token should be revocable per device.

Authorization is checked per endpoint, every time:

- Send: the `sender` must equal the authenticated device id. Reject a body that tries to send as someone else.
- Fetch: only pending messages addressed to the authenticated device.
- Ack and read receipts: the row's recipient must be the authenticated device, or the sender for receipts on their own messages, depending on the endpoint. A device must not be able to ack for someone else.
- Device registration: a device cannot overwrite another device's key or token without proof of possession.
- WebSocket and Redis operations: authenticate the socket and check the device id matches its subscriptions.

Write tests for the negative cases. Try to fetch Bob's messages with Alice's token, ack Bob's message as Alice, send a message with a forged `from`, and use a revoked token. All must be rejected with 401 or 403. A happy-path test suite alone will not catch authorization bugs.

### Rate limiting and input limits

Even a personal server gets scanned by bots and can be overwhelmed by a buggy client. Put limits at both the edge and the app:

- Max request body size, for example 64 KB or 256 KB for a text message, enforced by both the load balancer and Fastify. Oversized bodies cost memory and CPU to parse.
- Per-device request limits: sends per minute, fetches per minute, new device registrations per IP per hour. A token bucket is simple: allow bursts up to a size and refill at a steady rate.
- Per-IP limits at the load balancer or reverse proxy for unauthenticated routes, to blunt floods and credential stuffing.
- Limits on mailbox size, number of undelivered messages per device, and pending WebSocket connections per token.

Return 429 with a `Retry-After` header when limiting. The client's backoff logic from M3 should already handle it. Limits are not just anti-abuse; they are how one run-away client cannot take down the service for everyone else.

At the edge, HAProxy or a reverse proxy can rate limit or reject oversized requests before they reach Node. In the app, enforce limits per device key with Redis counters or an in-memory limiter per instance. Both layers are useful; note in your architecture doc where each limit lives.

### Replay, idempotency, and abuse

Because every message has a unique id and the server deduplicates, replaying an old request does not create a second message. Still, validate:

- A replayed request from a long time ago with a valid token can at most recreate the same message once. Keep dedupe permanent for message ids, or at least as long as the token is valid.
- Body size limits stop huge payloads.
- Per-device rate limits stop one device from filling another device's mailbox or exhausting disk.
- If you add a block feature later, the server must check it. Until then, do not let an arbitrary client pick a recipient that does not exist; most of the spam surface disappears with a small known user set.

### Threat model

Write `docs/design/002-failure-modes.md` with a threat model section. A simple table works:

| Asset | Adversary | What they can try | Mitigation | Residual risk |
| --- | --- | --- | --- | --- |
| Message content | Server operator, database thief, network eavesdropper | Read rows, capture traffic | E2EE from M4, TLS in transit | Compromised endpoint; metadata still visible |
| Device private key | Malware, XSS in the browser | Steal from storage, read from logs | No logging, careful local storage, CSP in a real app | Browser storage is readable by scripts on the same origin |
| Auth token | Network attacker, token thief | Reuse token to send or fetch | TLS, hashed storage, revocation, rate limits | Stolen device with unlocked app |
| Message availability | Anyone with access to the server, disk failure | Delete or corrupt the only copy | Backups, restore drills, WAL | Backups themselves can be stolen, so protect them |
| Metadata | Server observer, relay operator | Build the social graph, see when people talk | Minimize logs, document retention, padding later | Hard to hide from your own server without major redesign |
| Service availability | Scraper, buggy client, DDoS | Flood endpoints or open many sockets | Edge and app rate limits, body limits, connection caps | Single balancer; local power and network |

The value of the table is honesty about what E2EE does not cover. "Encrypted" is not "anonymous" or "unblockable".

## 2. Retention, quotas, and deleting data

Storage grows every day a message exists. Decide what you keep and for how long.

For each kind of row, write a policy:

- Undelivered messages: keep up to a maximum number per recipient and delete after a time to live, for example seven days. After that the sender's client shows the message as failed or expired. Choose the number; the point is that it is finite and enforced by a job.
- Delivered messages in the mailbox: you may delete the row once the recipient acked, because the recipient's local inbox is now responsible for display. Keep enough metadata for receipts if needed, or let the client keep receipts. If you delete on ack, Bob losing his device loses the message; that is a supported product tradeoff worth writing down.
- Devices and tokens: delete a device after a long inactivity period, or provide a revoke endpoint. Removed devices cannot fetch pending mail.
- Logs and metrics: set a retention window for logs, for example seven or thirty days. Do not keep message contents in logs ever.
- Redis: presence keys expire, notification channels must unsubscribe and clean up. Nothing important lives only in Redis.

Quotas back up the policy: a mailbox cap, a max message size, and an age limit. The cleanup worker or scheduled job from M7 enforces them. Test that a message past the time to live is actually not delivered and the sender sees the appropriate state. Deleting rows with indexes in small batches avoids locks and long transactions.

## 3. Graceful degradation

Write down what still works when each dependency fails. For MomoSend at rung 4, a sensible target:

| Failure | Still works | Degraded or stopped |
| --- | --- | --- |
| Redis down | Sends stored in Postgres, acks, offline fetch on reconnect and periodic poll, direct P2P | Instant push, presence, typing |
| Direct P2P blocked | Everything via server mailbox | Server bandwidth and latency savings |
| One app instance down | LB routes to survivors; clients reconnect with jitter; messages retried | Sockets on dead instance drop briefly |
| Load balancer down | Nothing reachable from clients; existing direct channels may continue | All server-based features until restored |
| Postgres primary down or read-only | Possibly direct P2P between already-connected peers | Sends, fetches, acks; clients show queued and retry with backoff |
| Server down entirely | Existing direct channels between connected peers | New connections, offline delivery, receipts |

The design rule from M6 applies again: optional features fail soft. A Redis error should be logged and swallowed in the push path, not turned into a 500 that blocks a send. A typing indicator failure should not break the input box.

For each degraded mode, the UI should tell the truth. "Offline, message queued" is better than a spinner that never ends.

## 4. Observability: logs, metrics, traces

You cannot run what you cannot see. Three signals, each with a job.

### Logs

Structured logs are JSON lines with fields you can filter. At minimum every log line should include a timestamp, level, message, instance id, and any request or message id relevant to the event.

```
{"time":"2026-12-21T10:15:02.113Z","level":"info","msg":"message_stored","instance":"app-2","request_id":"req-7f3a","message_id":"01JFA8...","sender":"alice","recipient":"bob","server_seq":4210,"ms":4}
```

Useful things to log: request start and finish with status and duration, message stored with sequence and latency, ack recorded, WebSocket connect and disconnect, fallback triggers, retries, Redis reconnects, auth failures. Never log tokens, private keys, plaintext bodies, or full request authorization headers. After M4 the server does not even have plaintext, so this gets easier; before M4, be deliberate.

A correlation id ties one user action together: the send request id, the message id, and downstream publish or ack logs all reference it. When someone asks "where did message X go?", one filter should show the story.

Set log levels: error for things that need attention, warn for degraded behavior, info for normal lifecycle events, debug for development. Keep verbose debug off in normal running.

### Metrics

Metrics are numbers over time. Three basic types:

- Counter: only increases, such as `messages_stored_total` or `http_requests_total{status="500"}`.
- Gauge: goes up and down, such as `websocket_connections` or `undelivered_messages`.
- Histogram: records distribution, such as request duration or delivery latency, from which you compute p50, p95, p99.

The metrics that matter for MomoSend:

- Request rate, error rate, and latency percentiles per endpoint (`/messages`, `/messages/:id/ack`, fetch, health).
- WebSocket connections per instance, connect and disconnect rates, and heartbeat timeouts.
- Store latency: time from receiving a send to committing it in Postgres.
- Delivery latency: time from send to recipient ack when the recipient is online.
- Outbox age and size on clients, or at least a debug signal you can inspect manually.
- Postgres: active connections, pool wait time, slow queries, replication lag if replicas exist.
- Redis: memory, connected clients, pub/sub subscribers, errors, operation latency.
- Queue depth and failure rate for background workers.
- Process: CPU, memory, event loop lag, open file descriptors.

Do not build a giant dashboard on day one. Pick six panels: request rate, error rate, p95 and p99 latency, WebSocket connections, Postgres writes and connections, and queue or outbox age. Prometheus is the common format and works well with a small Node exporter or a metrics endpoint on each instance at `/metrics`; the load balancer scrapes each instance directly, not through the public LB. A simple JSON or text summary page is also fine for learning as long as the numbers are real.

### Traces

A trace follows one request across services. In MomoSend a trace for a send might span the load balancer, Fastify handler, Postgres insert, Redis publish, and the receiving app's WebSocket push. OpenTelemetry is the standard, but for this project you do not need a full tracing stack. Correlation ids in logs plus latency histograms per stage cover most of the learning. Add tracing when you have several services and the question "where did the time go?" cannot be answered by logs.

### SLIs, SLOs, and error budgets

A service level indicator is a measurement of user experience. A service level objective is a target for that measurement over a window. An error budget is how much you can miss the objective.

Define two or three SLOs for MomoSend:

- Store latency: p95 of successful authenticated sends is under 200 milliseconds, measured over 5-minute windows, during the target load. Or as an SLI: 99.9 percent of valid send requests succeed within 200 milliseconds over 30 days.
- Online delivery: when both devices are connected, 99 percent of messages are acked by the recipient within 5 seconds of the send.
- Availability: 99.9 percent of requests return a non-5xx response over 30 days.

Do the error budget math. 0.1 percent of 30 days is about 43 minutes of complete failure, or a larger equivalent amount of partial failure. That is your tolerance for deploys, experiments, and incidents. When the budget is spent, reliability work comes before new features.

Alert on symptoms users feel: error rate above a threshold for several minutes, p99 latency sustained high, message delivery latency high, queue depth growing, disk almost full. Do not page on every single 500. A single failed request is noise; a sustained burn rate is a signal.

## 5. Deployment, migrations, and backups

### Running it

Container images should be built once and run everywhere. Docker Compose runs Postgres, Redis, app instances (the same image with different ports or no host ports at all), and HAProxy. Only the load balancer exposes a port to the host.

For a local machine that should stay up, run the stack with restart policies or as a systemd unit that starts Docker Compose on boot. A reverse proxy such as Caddy can obtain TLS certificates for a domain, or you can expose the service only over Tailscale and let that private network handle transport security. Write down which you chose and why. Remember the tradeoff: a public domain needs TLS, rate limits, and patching; a private overlay needs every device to join the tailnet.

Secrets such as database passwords and TLS keys live in environment files ignored by git or a secrets file outside the repository. Do not bake them into images. Do not write them into Manager or logs; env var names only.

### Rolling deploys and expand-contract migrations

A rolling deploy stops instances one at a time and replaces them. Two versions of the code run simultaneously during the rollout, so changes must be compatible both ways. Schema changes are the hard part.

Expand-contract, also called parallel change, makes a schema change in compatible steps:

Suppose you rename `body` to `content`. A plain rename breaks the old code still running on other instances.

1. Expand: add the new column `content` while keeping `body`. Deploy code that writes both and reads the old one.
2. Backfill: copy existing data from `body` to `content` in batches.
3. Switch: deploy code that reads from `content` and still writes both, or writes only the new column once all readers use it.
4. Contract: stop writing `body`, wait until no instance or client references it, then drop the old column in a later deploy.

Every step is safe with mixed old and new instances, and every step has a rollback plan. The same pattern works for adding a table, changing a type, or splitting a column. Slower than one big migration, and far less likely to cause an outage.

### Backups and restore drills

A backup nobody restored is a hope. For Postgres, run a scheduled `pg_dump` or continuous WAL archiving with a tool such as pgBackRest. Keep backups outside the database's disk, and protect them because they contain every stored message and device record.

Then do a restore drill on a scratch database:

1. Take a backup at a known point.
2. Restore it into a new database or container.
3. Start an app instance against the restored database and verify a known device can fetch its pending messages.
4. Measure how long the restore took and write the number down.

For MomoSend, note what backups do not cover: E2EE private keys live on client devices. A database restore recovers ciphertext and routing data, not a lost device's key. Decide and document the client-side key backup story, even if the answer for v1 is "not supported".

## 6. Chaos testing under load

M8 ends with a game day. Run the k6 workload from M6 and break one thing at a time while watching metrics, logs, and the UI. The point is to discover what breaks before a user does.

| Experiment | Expected healthy behavior | What to record |
| --- | --- | --- |
| Kill one app instance under load | Clients reconnect with jitter to survivors, unacked messages retry and arrive once | Reconnect time, error rate, any message lost or duplicated |
| Restart Redis under load | Push pauses; sends and acks keep working; catch-up delivers pending | How fast realtime recovers; presence ghosts; any 500s |
| Pause Postgres, or make it read-only | Sends fail cleanly with 5xx; clients queue and retry with backoff; no data corruption | Error messages, outbox growth, recovery after resume |
| Send oversized messages and malformed JSON | Rejected with 400 or 413, no crash, no memory spike | Status codes, instance memory |
| Replay an old send request | Idempotent: one row, same sequence returned | Database row count |
| Fill a mailbox past its cap or TTL | Cleanup worker prunes; sender sees honest state | Retention behaves as documented |
| Open a second load spike, exceed rate limits | Excess requests get 429 with Retry-After; service remains up for others | Fairness across devices |
| Kill the load balancer briefly | Expect total outage at this tier; clients reconnect when it returns | Time to recover, sockets, client state |

Rules for safe chaos testing: run locally or in a staging environment, never against data you cannot lose; break one thing at a time; watch the clock; write down user impact, time to detect, time to recover, and the change you will make. A game day that finds one real bug and produces one fix is a success.

## 7. The documents that close M8

`docs/design/002-failure-modes.md` should hold:

- A failure mode table covering app instance, Redis, Postgres primary, load balancer, disk full, direct channel failure, and client offline. For each: user impact, detection signal, automatic recovery, manual recovery.
- The threat model table from section 1.
- A retention policy table: data type, retention rule, who deletes it, how it is tested.
- Your SLOs with the measurement method and the window.
- Backup schedule, backup location, restore drill date and duration.

When a new failure surprises you, add a row and a test. The document is a living checklist, not a graduation certificate.

## Common mistakes

- Storing tokens in plaintext or letting tokens appear in logs and URLs.
- Checking authentication but forgetting object-level authorization, so any device can ack or fetch another device's messages.
- Relying only on client-side rate limiting.
- Letting Redis or metrics failures turn into user-facing errors.
- Logging message bodies or tokens while debugging and forgetting to remove it.
- Averages instead of percentiles, and dashboards nobody looks at.
- Making schema changes that break old instances during a rolling deploy.
- Backups that exist but have never been restored.
- Promising 99.99 percent availability on a single laptop with one load balancer. Pick an honest SLO you can meet, and state the SPOFs.

## Check yourself

Tick each item when you can explain it without notes.

- [ ] I can explain the difference between authentication and authorization and give one endpoint check for each in MomoSend.
- [ ] I can describe what happens to sends, acks, presence, and realtime push when Redis is down.
- [ ] I can name the three observability signals and what each is good for.
- [ ] I can define an SLI, an SLO, and an error budget for MomoSend with actual numbers.
- [ ] I can walk through an expand-contract schema change so a rolling deploy stays safe.
- [ ] I can list what my retention policy deletes, when, and what a restore drill proves.
- [ ] I can describe three chaos experiments and the healthy behavior they should show.

### Answer guide

1. Authentication proves identity: token hash lookup for the device. Authorization decides permission: the send endpoint forces `sender` to the authenticated device, and ack and fetch require the row's recipient to match the caller. Negative tests prove both.
2. Sends still commit to Postgres and return acks. Fetch on reconnect and the periodic poll still deliver messages. Presence becomes stale and typing disappears. Realtime push pauses until Redis returns and instances re-subscribe and catch up. The failure must not produce 500s in the send path.
3. Logs are structured events for investigating specific incidents and tracing one message id. Metrics are numeric series for dashboards, percentiles, and alerting. Traces follow one request across services to find where latency went.
4. An SLI is the measurement, such as the percentage of sends stored within 200 ms. An SLO is the target over a window, such as 99.9 percent over 30 days. The error budget is the allowed miss, about 43 minutes of full outage equivalent on a 30-day window.
5. Add the new column while keeping the old. Deploy code that writes both and reads the old. Backfill existing rows in batches. Deploy code that reads the new column. Stop writing the old column, then drop it in a later deploy. Old and new instances work at every step.
6. Undelivered messages expire after the TTL and beyond a per-device cap. Delivered rows may be removed after ack, with the tradeoff documented. Logs expire after a short window. A restore drill proves the backup can rebuild a working database and shows the restore time, which is the real recovery time objective.
7. Kill an app instance: clients reconnect elsewhere, messages retry, none lost. Restart Redis: sends keep working, realtime push pauses and recovers. Pause Postgres: sends fail with clean 5xx, clients queue and retry, no corruption. Oversized payload and replay should be rejected or ignored safely.

When these feel solid, return to the course and start the M8 build tasks.
