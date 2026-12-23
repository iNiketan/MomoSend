# M8 lesson: Production readiness

M7 gives you several app servers, Postgres, Redis, and a balancer. M8 makes the stack something you can leave running: proper auth, limits, retention, observability, backups that restore, and numbers that define "working".

::: key
**Four questions for production.** Who may do what? What do you keep and delete? What still works when a dependency fails? How will you see a problem before a user reports it?
:::

## 1. Security: authentication, authorization, limits

::: cards
Authentication | Who is calling? Bearer token; server stores only its hash; tokens only over TLS or a private network
Authorization | May this device do this? Send: `sender` equals caller. Fetch and ack: row recipient equals caller
Input limits | Max body size at edge and app; reject oversized or malformed JSON with 400 or 413
Rate limits | Per-device sends and fetches, per-IP registrations; return 429 with `Retry-After`
Secrets | Database passwords, TLS keys, token secrets live outside git; env var names only in docs
:::

::: flow
1. TLS terminates | Client talks HTTPS or WSS to the reverse proxy
2. Edge limits | Oversized bodies and floods are rejected before Node sees them
3. Authenticate | Token hash lookup identifies the device
4. Authorize | Every handler checks the row or sender belongs to that device
5. Log without secrets | Structured event with message id, never token or plaintext body
:::

::: try
**Write negative tests.** Fetch Bob's mail with Alice's token → 403. Ack Bob's message as Alice → 403. Send with a forged `from` → rejected. Use a revoked token → 401. Oversized body → 413. Replay an old send → one row.
:::

| Asset | Adversary | Mitigation | Residual risk |
| --- | --- | --- | --- |
| Message content | Server operator, DB thief, network eavesdropper | E2EE from M4, TLS in transit | Compromised endpoint; metadata visible |
| Device private key | Malware, rooted phone | Never log keys; Android Keystore-backed storage | Malware on the phone can read keys while the app runs |
| Auth token | Network thief, stolen token | TLS, hashed storage, revocation, rate limits | Unlocked stolen device |
| Availability | Scraper, buggy client, DDoS | Edge + app rate limits, body and socket caps | Single LB; home power and network |
| Metadata | Server observer | Minimize logs, document retention | Hard to hide from your own server |

## 2. Retention, quotas, and cleanup

::: cards
Undelivered mail | Cap per device and expire after a TTL, e.g. 7 days; sender shows queued or expired honestly
Delivered rows | May be deleted after ack, because the recipient's inbox now holds the message; say so in the doc
Devices and tokens | Revoke on request; remove after long inactivity
Logs and metrics | Fixed retention window, e.g. 7 or 30 days; never log message content
Redis | Everything expires or is rebuilt; nothing important lives only in Redis
:::

::: flow
1. Scheduled worker wakes | Every few minutes, or from a queue job
2. Delete in small batches | Bounded `DELETE` with `LIMIT` avoids long locks
3. Repeat until done | Running twice deletes nothing extra: idempotent
4. Test the policy | An expired message is not delivered; the sender sees the documented state
:::

## 3. Graceful degradation

| Failure | Still works | Degraded or stopped |
| --- | --- | --- |
| Redis down | Sends stored, acks, offline fetch, periodic poll, direct P2P | Instant push, presence, typing |
| Direct P2P blocked | Everything through the server mailbox | Server bandwidth and latency savings |
| One app instance down | Survivors serve; clients reconnect with jitter; outbox retries | Sockets on dead instance drop briefly |
| Load balancer down | Existing direct channels may continue | All server features until restored |
| Postgres primary down | Maybe direct P2P between connected peers | Sends, fetches, acks; clients queue and retry |
| Server down | Existing direct channels keep working | New connections, offline delivery, receipts |

Optional features fail soft. A Redis error in the push path is logged and ignored; it never turns a stored message into a 500. The UI tells the truth: "offline, message queued" beats an endless spinner.

## 4. Observability and SLOs

![Three pillars: logs answer what happened to message X, metrics answer is it getting worse, traces answer where the time went](figures/m8-observability.svg)

::: cards
Structured logs | JSON lines with timestamp, level, instance, request_id, message_id; no secrets or plaintext
Metrics | Counters, gauges, histograms: request rate, error rate, p95/p99 latency, sockets, DB pool, queue depth
Traces | One request across services; optional at first, correlation ids cover most debugging
SLI | A measurement users feel, e.g. percent of sends stored within 200 ms
SLO | Target over a window, e.g. 99.9 percent over 30 days
Error budget | Allowed miss: 0.1 percent of 30 days ≈ 43 minutes of full outage equivalent
:::

::: cards
SLO · store | p95 authenticated send stored in under 200 ms during target load
SLO · online delivery | 99 percent of messages acked within 5 seconds when the recipient is online
SLO · availability | 99.9 percent of requests return non-5xx responses over 30 days
Alert on symptoms | Error rate, sustained p99, delivery delay, queue depth, disk full; not every single 500
:::

## 5. Deploy, migrations, and backups

![Expand-contract: add content, backfill rows, switch reads while writing both, then drop body in a later deploy](figures/m8-expand-contract.svg)

::: cards
Containers | One image for every app instance; Docker Compose runs Postgres, Redis, apps, HAProxy; only the LB exposes a port
Reverse proxy | Caddy for automatic TLS, or Tailscale-only access; document which protects the wire
Rolling deploy | Replace instances one at a time; old and new code coexist
Expand-contract | Add new column, write both, backfill, switch reads, drop old column in a later deploy
Backups | Scheduled `pg_dump` or WAL archiving, stored off the database disk
Restore drill | Restore to scratch DB → start an app against it → fetch a known pending message → record duration
What backups miss | E2EE private keys live on devices; a DB restore does not recover a lost device key
Android test builds | Build a debug or preview APK, share the file or install link, and point it at the server URL; no Play Store release in v1
:::

## 6. Chaos game day

Run the k6 workload from M6 and break one thing at a time. Watch metrics, logs, and the UI.

| Experiment | Healthy behavior | Record |
| --- | --- | --- |
| Kill one app instance under load | Clients reconnect elsewhere with jitter; zero lost messages | Reconnect time, error rate, duplicates |
| Restart Redis under load | Push pauses; sends and acks keep working; catch-up delivers | Recovery time, presence ghosts, any 500s |
| Pause Postgres or make it read-only | Sends fail cleanly with 5xx; clients queue and retry; no corruption | Error body, outbox growth, recovery |
| Oversized, malformed, replayed requests | Rejected with 400/413 or deduped; no crash | Status codes, memory, row count |
| Drop the LB briefly | Expected total outage at this tier; clients recover | Time to restore, socket recovery |

::: lab
**Close M8 with documents.** In `docs/design/002-failure-modes.md`, write the failure table, threat model, retention policy, two or three SLOs with measurement method, and backup schedule with the restore drill date and duration. Add a row and a test whenever a surprise appears.
:::

::: warn
**Common mistakes.** Tokens in plaintext or logs. Authentication without object-level authorization. Client-side rate limits only. Redis failure crashing sends. Logging bodies while debugging and forgetting to remove it. Averages instead of percentiles. Schema changes that break old instances. Backups never restored. Promising 99.99 percent on one laptop with one LB.
:::

## Check yourself

- [ ] I can explain the difference between authentication and authorization and give one endpoint check for each in MomoSend.
- [ ] I can describe what happens to sends, acks, presence, and realtime push when Redis is down.
- [ ] I can name the three observability signals and what each is good for.
- [ ] I can define an SLI, an SLO, and an error budget for MomoSend with actual numbers.
- [ ] I can walk through an expand-contract schema change so a rolling deploy stays safe.
- [ ] I can list what my retention policy deletes, when, and what a restore drill proves.
- [ ] I can describe three chaos experiments and the healthy behavior they should show.

::: answer
1. Authentication proves identity: token hash lookup. Authorization decides permission: send forces `sender` to the caller, fetch and ack require the row recipient to match. Negative tests prove both.
2. Sends still commit to Postgres and return acks. Reconnect fetch and periodic poll still deliver. Presence goes stale and typing stops. Push pauses until Redis returns and instances re-subscribe and catch up. No 500s in the send path.
3. Logs investigate a specific event with a message or request id. Metrics show trends, percentiles, and alerts. Traces follow one request across services to locate latency.
4. SLI: percent of sends stored within 200 ms. SLO: 99.9 percent over 30 days. Error budget: about 43 minutes of full-outage equivalent allowed in that window.
5. Add `content` while keeping `body`. Deploy code writing both, reading old. Backfill in batches. Deploy code reading new. Stop writing old, then drop it in a later deploy. Both versions work at every step.
6. Undelivered messages expire after TTL and beyond a per-device cap. Delivered rows may be removed after ack with the tradeoff documented. Logs expire after a short window. A restore drill proves the backup produces a working database and measures restore time.
7. Kill an app instance: clients reconnect and retry, no loss. Restart Redis: sends still work, push recovers. Pause Postgres: clean 5xx, clients queue, no corruption. Oversized or replayed requests are rejected or deduped safely.
:::
