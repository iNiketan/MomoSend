# M7 lesson: The data layer at scale

In M6 you added more app servers. They all share one Postgres and one Redis, so the shared data layer becomes the next limit. M7 is about growing that layer in the right order: measure, index, pool, cache reads, replicate, partition, queue, and only then shard.

The lesson also covers the consistency tradeoffs that show up as soon as data lives in more than one place. The goal is not to build a ten-million-user database in your spare time. It is to read an `EXPLAIN ANALYZE` output, know when a replica or a cache helps, and defend a sharding choice in a design review.

Read primer sections 5, 6, and 8 alongside this lesson.

## 1. The order of moves

When the database feels slow, engineers reach for sharding or a new database. That is usually the wrong first move. Try these in order and measure after each:

1. Measure. Find the slow query, the saturated resource, or the lock contention. Look at the query plan.
2. Fix the schema and indexes. A missing composite index can turn a millisecond lookup into a full table scan.
3. Fix connection usage. Pools, transaction timeouts, avoid holding connections during slow work.
4. Cache read-heavy data that can tolerate slight staleness, such as public keys and profiles.
5. Add read replicas for read throughput and failover.
6. Partition large tables for maintenance and query pruning.
7. Move slow or deferred work to background queues.
8. Shard across databases only when one primary cannot handle the writes or the storage, and after you have measured that.

Each step adds operational cost. Sharding adds a routing layer, makes joins and transactions harder, and makes resharding a project of its own. Earn it with numbers.

## 2. Reading a query plan

Postgres can tell you exactly what it plans to do and what happened when it ran the query. Prefix any query with `EXPLAIN ANALYZE`:

```sql
EXPLAIN ANALYZE
SELECT id, sender, recipient, body, client_sent_at, server_seq, stored_at
FROM messages
WHERE recipient = 'device-bob-91c2'
  AND server_seq > 41
  AND delivered_at IS NULL
ORDER BY server_seq
LIMIT 100;
```

With one thousand rows, it will say `Seq Scan on messages`, meaning it read every row. With a million rows it still says `Seq Scan` until you add the right index, and your p99 fetch latency grows with table size.

The index that matches the query is on `(recipient, server_seq)`. It finds only Bob's rows and returns them already in sequence order. Add the condition on `delivered_at` after the index range is found. The output changes to an `Index Scan` or `Index Only Scan`, and the actual time drops.

How to read the important parts of the plan:

- `Seq Scan`, `Index Scan`, `Index Only Scan`, `Bitmap Heap Scan` tell you how rows were found. An index-only scan means the index had everything the query needed, which is why covering indexes matter.
- `rows` next to a plan node is the planner's estimate. `actual rows` is what really happened. A large mismatch (estimated 10, actual 1,000,000) is a sign statistics are stale or the query is more selective than the planner thinks. Run `ANALYZE` on the table.
- `actual time=... rows=... loops=...` is measured in milliseconds for the actual run because of `ANALYZE`. The first number is time to first row, the second is total time.
- `BUFFERS` with `EXPLAIN (ANALYZE, BUFFERS)` shows shared cache hits and disk reads. It tells you whether the index fits in memory.

Seed one million messages in a scratch database and measure the fetch query before and after adding the index. Record both plans and timings in `docs/notes/`. You will never again guess about an index.

### Index tradeoffs

Every index speeds up some read pattern and slows down writes. The database has to update every affected index on insert, update, and delete. Indexes also use disk and memory. Good rules:

- Index the columns in your hot queries, starting with the equality filter and then the range or sort column. Column order matters: `(recipient, server_seq)` serves queries filtering by recipient and sorting by sequence; `(server_seq, recipient)` does not do that well for one recipient.
- Do not index every column just in case.
- Use a partial index when the query only touches a subset, for example `CREATE INDEX ... ON messages (recipient, server_seq) WHERE delivered_at IS NULL`. It is smaller and cheaper when most rows are already delivered.
- Use `uuid`/`text` primary keys for message ids but keep them random enough; sequential IDs can create insert hot spots on the rightmost index pages at very high write rates, while fully random UUIDs scatter writes. UUIDv7 or ULID gives you time-ordered ids that are sortable and friendlier to index locality. This is a real design tradeoff, worth one paragraph in your notes.
- Check for unused indexes later; they only cost writes.

### Connection pools

Each app instance should reuse a small pool of Postgres connections. Opening a new connection per request costs a handshake and a Postgres backend process, and Postgres has a hard `max_connections` limit, typically around 100 in default Docker images.

Calculate before you deploy: if you run 4 app instances with a pool of 10 each, that is 40 connections. If you run 20 instances with a pool of 20, that is 400 and connections will be refused. Rules of thumb:

- Keep the pool at each instance modest, sized to handle the request concurrency that instance actually needs.
- Never hold a connection open while doing slow non-database work or waiting on network calls.
- Set statement and transaction timeouts so a stuck query does not hog a connection forever.
- Release connections before sending a response.
- When many app instances or serverless functions need connections, add a pooler such as PgBouncer in transaction mode, which multiplexes many client connections onto fewer Postgres connections. Write down how it affects transactions and prepared statements before adopting it.

Useful monitoring numbers are active connections, idle connections, wait time to acquire a connection from the pool, and the longest running query.

## 3. Replication

Replication keeps copies of the database. The primary handles writes and streams its write-ahead log to replicas. Replicas replay that log. Depending on the setup, replicas can serve read queries, stand by as failover candidates, or both.

Streaming replication is usually asynchronous by default: the primary commits before the replica confirms it has the data. That means a replica can be milliseconds to seconds behind. This gap is replication lag.

Lag creates stale reads. The classic bug:

1. Bob's client acks a message on the primary and gets 200.
2. The UI immediately reads the receipt or message list from a replica.
3. The replica has not replayed the ack yet, so the message still looks pending.

The fix is to route reads by requirement, not uniformly:

- Reads that must reflect the user's own recent writes go to the primary: receipts, delivery state, newly sent messages.
- Reads that tolerate a little staleness can go to replicas: old conversation history, profiles, device public keys (with cache invalidation on key change), analytics.
- If you need the replica for freshness-sensitive reads, you can wait for the replay position that corresponds to the write, or simply stick to the primary for those paths.

In the lab, add a replica in Docker Compose and route one read endpoint to it. Create or simulate lag, for example by writing on the primary and immediately reading from the replica, and watch the stale result. Then move the read back to the primary or add the appropriate check. Measuring lag uses the primary's current WAL position and the replica's last replayed position; you can query them from SQL when the replica is caught up or behind.

Synchronous replication makes the primary wait for a replica before acknowledging a commit. It reduces the chance of losing recent data on failover, at the cost of added write latency and a dependency on the replica being responsive. For learning, asynchronous is the norm and the lag is the lesson.

Failover means promoting a replica when the primary fails. That is an operational process or a managed service's job. It is not automatic in a plain Docker Compose setup, so write down in the failure table that losing the primary means an outage until restore or manual promotion.

## 4. Partitioning and sharding

Two words that sound alike and mean different scopes.

Partitioning splits one table into pieces inside one database. Postgres supports declarative partitioning: declare a parent table and child partitions by range or hash. Queries that filter by the partition key touch only the relevant partitions, called partition pruning. Old partitions can be dropped in one operation instead of a large delete.

Sharding splits data across separate databases or servers. Each shard holds a subset of rows, selected by a shard key. The application, or a router, sends each query to the correct shard.

### Partitioning in Postgres

Two patterns for messages:

- Range by time: one partition per month on `created_at`. Writes for current month go to the newest partition, so that one partition takes all current writes. Old months become read-only and can be archived or dropped.
- Hash by a key such as `conversation_id` or `recipient_id` into a fixed number of partitions. Writes spread across partitions, and queries filtering by that key prune to one partition. Queries that do not filter by the key must scan every partition.

Partitioning helps with large-table maintenance, vacuum cost, and pruning for queries that use the partition key. It does not create more write capacity by itself; all partitions are still on one Postgres primary.

For the lab, partition the `messages` table by conversation hash or by time and compare query time and maintenance with the unpartitioned table. Pay attention to queries that do not include the partition key; they may get slower because the planner has to visit every partition.

### Sharding across databases

When one primary's write capacity or storage is not enough, you split data by a shard key. Choosing the key is the hard part, and it comes from the access pattern.

List the main queries first:

- Send a message: insert a row for the recipient's mailbox.
- Fetch pending messages for a recipient: read by recipient, ordered by sequence.
- Fetch conversation history between two devices: read by conversation, ordered by time.
- Update delivery or read state: update one message by id.
- Look up a device's public key: read by device id.

Two candidate shard keys for MomoSend's mailbox:

Shard by recipient device. All of Bob's mailbox rows live on Bob's shard. Fetch pending and acks for Bob hit one shard, which keeps the common path simple and fast. Sending a message writes to the recipient's shard and, if the sender keeps a sent copy in their mailbox, also to the sender's shard. The 1:1 conversation spans two shards, so a conversation history view either asks both shards or is assembled from local copies. Conversation sequence and ordering are per sender anyway, so this fits the privacy and ordering model. The key spreads storage across users, and the main risk is a hot user with enormous traffic, which can be solved by splitting that mailbox further if it ever happens.

Shard by conversation id. Both sides' messages for a conversation live on one shard. One write per message, history queries hit one shard, ordering is local. But a user's inbox, the list of conversations and unread counts, now spans many shards and needs a separate index or scatter-gather. Huge group conversations become hot shards, which matters more in M9 than for 1:1 chat. If you later add groups and care about conversation locality, this key becomes more attractive.

Neither is universally correct. For MomoSend's current mailbox-centric design, sharding by recipient device is the natural first choice, and you should say why in the design doc. Also mention what would push you to the other choice.

Operational costs of sharding:

- Routing. You need a mapping from key to shard, either a hash ring with consistent hashing or a lookup table. When a shard is added, only some keys move with consistent hashing.
- Multi-shard queries. Anything that needs data from several shards becomes parallel queries with merging, or a separate denormalized view. Keep those rare.
- IDs. Auto-increment sequences collide across shards, so use globally unique ids such as UUIDv7 or ULID, or a central id allocator.
- Resharding. Moving data between shards while traffic continues is a project. Plan for a logical replication or dual-write migration, not a maintenance window you cannot afford.
- Hot partitions. Even with good hashing, one very active user or conversation concentrates load. Detect it with per-shard metrics. Splitting a hot key is possible with sub-sharding, and it adds complexity.

In the design lab for 10 million users, pick one key, describe the write path and the three most common read paths for that key, and name one query that becomes harder. That is the level of rigor expected.

## 5. Caching

A cache is a fast copy of data in front of a slower source of truth. The default pattern is cache-aside:

1. Read from the cache.
2. On a hit, return it.
3. On a miss, read from Postgres, write the value to the cache with a time to live, and return it.
4. On a write to the source of truth, delete or update the cached value.

The public key directory from M4 is the perfect MomoSend candidate. Public keys are read on every new encrypted conversation or offline send, and they change rarely.

```js
async function getDeviceKey(deviceId) {
  const cached = await redis.get(`pubkey:${deviceId}`);
  if (cached) return JSON.parse(cached);

  const row = await db.findPublicKey(deviceId);
  if (!row) return null;

  await redis.set(`pubkey:${deviceId}`, JSON.stringify(row), { EX: 3600 });
  return row;
}
```

When a device rotates its key, the server updates Postgres and deletes `pubkey:<deviceId>`, or stores a new version under a versioned key. Without invalidation, other devices could encrypt to an old key for up to the time to live and produce messages the device cannot decrypt. This is why caching key material pairs with a clear invalidation path and with key-change warnings on clients.

Cache failure modes to know:

- Time to live bounds staleness. Presence keys get short TTLs. Key material can tolerate a modest TTL if invalidation works. Message bodies should not be cached as a read-through layer over the mailbox at all.
- Cache stampede. One hot key expires, a thousand concurrent requests miss, and all thousand hit Postgres at once. Mitigate with a per-key refresh lock, serving stale while one request refreshes, or randomized TTLs. Hot presence keys for a popular user are a real example.
- Hot keys. One key so popular it overloads a single Redis node. At school-project scale this is theoretical; name it anyway.
- Consistency. A cache is eventually consistent by nature. If the caller needs the latest value, skip the cache or invalidate synchronously before returning success.

Never cache writes as a durability strategy. Redis is memory with optional persistence, and a cache-aside write that is only in Redis is one crash away from being lost. The message log in Postgres stays the source of truth.

Measure cache hit rate and latency before and after. A cache with a low hit rate is just extra complexity and another failure mode.

## 6. Queues and background work

Some work does not need to happen inside a user's request. Examples in MomoSend:

- Pruning expired undelivered messages past their TTL.
- Rolling up delivery statistics or cleaning old read receipts.
- Sending push notifications in a later version.
- Rebuilding search indexes on the client's behalf, if you ever add server-assisted features.

Putting such work in a queue decouples it from the request. The producer adds a job and returns quickly. A worker consumes the job at its own pace. A queue also gives you a place to see backlog: queue depth tells you how far behind processing is.

Types of messaging infrastructure, previously in primer section 6:

- A queue delivers each job to one worker and holds it until acknowledged. Suitable for cleanup tasks.
- Pub/sub, like Redis pub/sub, broadcasts to current subscribers and does not store anything. It is a notifier, as in M6.
- A durable log, like Redis Streams or Kafka, stores ordered events for a retention period and lets consumers read at their own position. It supports replay and multiple independent consumers. Use it only when you need replay or several consumers with different speeds.

### The outbox pattern for jobs

If a request writes a row and then enqueues a job, a crash between the two loses the job or creates one for a row that rolled back. The outbox pattern fixes it by writing a job row in the same database transaction as the business change. A worker polls pending outbox rows and processes them. If the worker crashes, the job is processed again, so the handler must be idempotent.

For MomoSend's cleanup task, the simplest version is a scheduled worker that runs a bounded delete query:

```sql
DELETE FROM messages
WHERE id IN (
  SELECT id FROM messages
  WHERE delivered_at IS NULL AND stored_at < $1
  ORDER BY server_seq
  LIMIT 1000
);
```

Running it twice deletes nothing the second time, so it is idempotent. At larger scale, a job queue with rate limits and dead-letter handling keeps cleanup from starving user traffic.

If you use a queue library such as BullMQ on Redis, remember:

- Consumers are at-least-once. Make each job idempotent, for example by keyed deletes or upserts.
- Retry transient failures with backoff, and cap attempts. Move poison jobs to a dead-letter queue for inspection.
- Bound the queue. If producers outpace consumers, either slow producers or drop low-priority work with a clear policy. An unbounded queue grows until memory or disk is exhausted.
- Monitor queue depth and job failure rate. A growing queue is an early warning that something is stuck.

For the lab, move cleanup work or another deferred task into a background worker and show what happens when the consumer runs twice and when it fails once.

## 7. Consistency choices, item by item

Distributed data forces choices. The same system can have different consistency for different facts:

| Data or operation | Consistency needed | Why |
| --- | --- | --- |
| Accepting a sent message | Strong | The sender must not be told yes unless the message is durable |
| Delivery and read state | Strong on the write path, convergent in the UI | The first ack must win, late events must not move state backward |
| Fetching pending messages | Strong for the mailbox owner | Read-your-own-writes and ack redelivery |
| Conversation history reads | Eventual is acceptable if lag is small | A message appearing a second late in an old history view is fine |
| Presence, typing | Eventual | Hints only |
| Public key lookup | Eventual with explicit invalidation | Must not serve a rotated-away key indefinitely |
| Metrics, analytics | Eventual | Not user-facing correctness |

CAP in plain terms: if the network splits a distributed system, each part must choose between answering requests with possibly stale data (available) or refusing some requests until it can confirm it is current (consistent). During normal operation, PACELC adds that even without a partition, replicas must trade latency against freshness. Caching, async replication, and cross-region copies are all latency-versus-consistency trades. Say which side you chose for each data item and why. "Strong consistency everywhere" is expensive; "eventual everywhere" breaks delivery promises.

Two habits carry most of the weight:

- Idempotency by message id keeps redelivery harmless over any consistency level.
- Read-your-own-writes on the primary for the user's own recent changes prevents the most visible stale-read bugs.

## 8. Design lab guide: MomoSend at 10 million users

Write `docs/design/001-data-at-scale.md` with these sections:

1. Assumptions from M0 and the measured numbers from M3 and M6, including control message multiplier and real bytes per message.
2. Access patterns with rough rates: sends, pending fetches, acks, history reads, key lookups.
3. Shard key choice and why. Show the write path and the top three read paths for your key. Name one query that gets harder.
4. Storage and retention: bytes per row, rows per year, retention policy, and what that costs across replicas.
5. Replication plan: which reads go to replicas, which must stay on the primary, and what lag is acceptable.
6. Caching: what is cached, TTL, invalidation, and the hit rate you would expect.
7. Queues: which work is deferred, how retries and idempotency work, and what happens when the queue backs up.
8. Consistency table per data item, like the one above.
9. One thing you deliberately leave unscaled and why, including the signal that would make you revisit it.

The doc should be short enough to read in one sitting and specific enough that another engineer could challenge each number.

## Common mistakes

- Sharding first, measuring never.
- Adding a cache in front of the mailbox writes and thinking Redis made it faster and safe.
- Serving receipt reads from a lagging replica and showing delivered ticks that later disappear.
- Treating a queue as exactly-once and writing non-idempotent consumers.
- Sharding by time range for live messages, which puts all current writes on one shard.
- Caching public keys without invalidating on key rotation, causing undecryptable messages.
- Ignoring hot partitions because hashing is "even on average".
- Keeping a transaction open while calling another service or waiting for a lock.

## Check yourself

Tick each item when you can explain it without notes.

- [ ] I can read the key parts of an `EXPLAIN ANALYZE` output and explain why an index changed the plan.
- [ ] I can explain replication lag and name one MomoSend read that must go to the primary and one that can go to a replica.
- [ ] I can choose a shard key for MomoSend's mailbox, defend it, and name a query that gets harder with it.
- [ ] I can describe cache-aside with TTL and invalidation for device public keys, including what breaks if invalidation is missed.
- [ ] I can explain when to use a queue, how the outbox pattern keeps jobs and data consistent, and why consumers must be idempotent.
- [ ] I can give a consistency requirement for at least four MomoSend data items and justify each.

### Answer guide

1. Look at scan type, estimated versus actual rows, actual time, and buffers. A sequential scan on a growing table means the query reads every row. A composite index on recipient and sequence lets Postgres jump to the right rows in order, so time grows slowly with table size. Too large a gap between estimated and actual rows points at stale statistics.
2. Asynchronous replication means a replica can be behind the primary. Delivery and read state for a user's own recent actions, and pending-message fetches, must go to the primary to keep read-your-own-writes. Old conversation history or profile display can come from a replica.
3. Sharding by recipient keeps a user's mailbox on one shard, so fetch and ack are single-shard and consistent. A conversation history spanning two recipients touches two shards. Sharding by conversation keeps a conversation together and makes one write per message, but spreads a user's inbox across shards. Defend whichever fits the access patterns and name the harder query.
4. Read cache; on miss query Postgres and write with a TTL; on a key change delete the cache entry or switch to a new versioned key. If invalidation is missed, senders keep encrypting to a retired key until the TTL expires, producing messages the device cannot decrypt.
5. Use a queue for work that can happen after the response, such as cleanup or notifications. Write the job to an outbox row in the same transaction as the data change so a crash cannot separate them. Workers may see the same job twice, so handlers must be idempotent.
6. Message acceptance and delivery acks need strong consistency. Pending fetch for the owner needs strong consistency. Presence and typing are eventual. History reads tolerate small lag. Public key lookups can be cached with explicit invalidation. Metrics are eventual.

When this feels solid, return to the course and start the M7 build tasks and labs.
