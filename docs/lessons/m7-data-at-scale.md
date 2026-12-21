# M7 lesson: The data layer at scale

In M6 the app tier scales. Now every instance shares one Postgres and one Redis, so the data layer becomes the next limit. M7 is about growing it in the right order and knowing the consistency tradeoffs.

::: key
**Scale in order, shard last.** Most "database is slow" problems are a missing index, a bad pool, or a read that should come from a cache or replica.
:::

::: flow
1. Measure | Find the slow query or saturated resource; read the query plan
2. Schema + pool | Fix scans, timeouts, and connection sizing first
3. Cache reads | Only data that tolerates staleness, with a TTL and invalidation plan
4. Replicas + partitions | Read scaling, trimmed tables, cleanup moved to background queues
5. Shard last | Split across databases only after one primary is measured as the limit
:::

## 1. Read the query plan, then index

```sql
EXPLAIN ANALYZE
SELECT id, sender, recipient, body, client_sent_at, server_seq, stored_at
FROM messages
WHERE recipient = 'device-bob-91c2'
  AND server_seq > 41 AND delivered_at IS NULL
ORDER BY server_seq
LIMIT 100;
```

::: cards
Seq Scan | Reads every row; fetch latency grows with table size
Index Scan | Jumps to one recipient's rows, already ordered by `server_seq`
Estimate vs actual | A huge gap in rows means stale statistics; run `ANALYZE`
Composite order | Index `(recipient, server_seq)` serves this query; reverse order does not
Index cost | Every insert and update of indexed columns is slower; indexes use disk
:::

```sql
CREATE INDEX idx_messages_recipient_seq ON messages (recipient, server_seq);
```

Seed one million rows and record the plan and timing before and after. Do the same for a partial index on undelivered rows and compare size.

## 2. Connection pools

::: cards
Why a pool | Opening a Postgres connection per request costs a handshake and a backend process
Hard limit | `max_connections` is typically around 100 by default
Pool math | 4 instances × pool 10 = 40, fine. 20 instances × pool 20 = 400, refused
Rules | Release connections before network calls; set statement and transaction timeouts
PgBouncer later | Multiplexes many app connections onto fewer Postgres ones when instance count grows
Watch | Active vs idle connections, pool wait time, longest running query
:::

## 3. Replication: split reads by need

![Primary Postgres takes writes and fresh reads; a replica replays the write log with lag and serves history reads](figures/m7-read-write-topology.svg)

::: key
**Replication lag means stale reads.** A replica can be milliseconds to seconds behind, so anything that must reflect what the user just wrote stays on the primary.
:::

::: cards
Read-your-own-writes | Pending fetch, delivery acks, receipts, newly sent messages → primary
Lag tolerant | Old conversation history, profiles, analytics → replica
Async default | Primary commits before the replica confirms; that is why lag exists
Synchronous tradeoff | Primary waits for a replica: safer failover, slower writes
Failover | Promoting a replica is an operational step or a managed feature, not free in Docker Compose
:::

::: lab
Add a read replica in Docker Compose and route one history endpoint to it. Write on the primary and immediately read on the replica to see lag. Then move receipt reads back to the primary and explain why.
:::

## 4. Sharding: the key decides everything

![Two sharding options: by recipient keeps each mailbox on one shard, by conversation keeps each chat on one shard](figures/m7-sharding.svg)

::: cards
Option A · recipient | Bob's inbox on one shard; fetch and ack hit one shard; a 1:1 chat spans two shards; hot single inbox possible
Option B · conversation | One write per message; chat history on one shard; a user's inbox spans many shards; hot big groups
Shard key rule | Choose it from the top read and write paths, then name the query that gets harder
Hot partitions | One very active user or huge conversation concentrates load even with good hashing
IDs | Auto-increment sequences collide across shards; use UUIDv7 or ULID
Resharding | Moving data while traffic continues is a project of its own; plan it before you need it
:::

For MomoSend's per-recipient mailbox, sharding by recipient is the natural first choice. Groups and huge conversations make the conversation key more attractive later. Defend whichever you pick in the design doc.

## 5. Caching and background queues

::: flow
1. Read cache | Check Redis key `pubkey:<device>`
2. Hit | Return the cached public key
3. Miss | Read Postgres, store with a TTL, return
4. Key rotation | Update Postgres, delete the cache key; otherwise peers encrypt to a retired key
:::

::: cards
Cache candidates | Public keys, profiles: read-heavy and tolerant of small staleness
Never cache writes | The message log stays in Postgres; Redis is not durable storage
Stampede | One hot key expires and thousands of misses hit Postgres; lock one refill or randomize TTL
Hot keys | One key so popular it overloads a Redis node; name it even at small scale
Queues | Use for work that can wait: TTL cleanup, receipt rollups, notifications
Outbox pattern | Write the job row in the same transaction as the data change, so a crash cannot separate them
Idempotent consumer | Jobs run at least once; keyed deletes or upserts make repeats safe
Backpressure | Bound the queue; growing depth is an early warning, unbounded memory is an outage
:::

```sql
-- Idempotent, bounded cleanup run by a scheduled worker
DELETE FROM messages
WHERE id IN (
  SELECT id FROM messages
  WHERE delivered_at IS NULL AND stored_at < $1
  ORDER BY server_seq LIMIT 1000
);
```

## 6. Consistency choices and the design lab

| Data or operation | Consistency | Why |
| --- | --- | --- |
| Accepting a sent message | Strong | Never tell the sender yes unless the row is durable |
| Delivery and read state | Strong write, convergent UI | First ack wins; late events never move state backward |
| Pending fetch for the owner | Strong | Read-your-own-writes and redelivery until acked |
| Old history reads | Eventual is fine | Slight lag on old messages is invisible |
| Presence, typing | Eventual | Hints only |
| Public key lookup | Cached with invalidation | Must not serve a rotated-away key indefinitely |

CAP in one line: during a network partition, choose availability with possibly stale data or consistency with some refused requests. During normal operation (PACELC), replicas still trade latency for freshness.

::: lab
**Design lab for 10 million users.** Write `docs/design/001-data-at-scale.md` with: assumptions and measured rates; access patterns; shard key and the query it makes harder; storage and retention cost; replica reads vs primary reads; cache with TTL and invalidation; deferred work, retries, idempotency; a consistency row per data item; one thing you deliberately leave unscaled and the signal that would change your mind.
:::

::: warn
**Common mistakes.** Sharding before measuring. Caching mailbox writes. Serving receipts from a lagging replica so ticks appear and disappear. Non-idempotent queue consumers. Sharding live messages by time. Caching public keys with no invalidation on rotation. Ignoring hot partitions. Holding a transaction open across network calls.
:::

## Check yourself

- [ ] I can read the key parts of an `EXPLAIN ANALYZE` output and explain why an index changed the plan.
- [ ] I can explain replication lag and name one MomoSend read that must go to the primary and one that can go to a replica.
- [ ] I can choose a shard key for MomoSend's mailbox, defend it, and name a query that gets harder with it.
- [ ] I can describe cache-aside with TTL and invalidation for device public keys, including what breaks if invalidation is missed.
- [ ] I can explain when to use a queue, how the outbox pattern keeps jobs and data consistent, and why consumers must be idempotent.
- [ ] I can give a consistency requirement for at least four MomoSend data items and justify each.

::: answer
1. Look at scan type, estimated vs actual rows, actual time, and buffers. A sequential scan on a growing table reads every row. `(recipient, server_seq)` lets Postgres touch only one recipient's rows in order; mismatched estimates suggest stale stats.
2. Replicas lag behind the primary. Receipts, acks, and pending fetches for the user need the primary. Old history and profile reads can go to a replica.
3. By recipient: one shard per mailbox, single-shard fetch and ack, but a chat spans two shards. By conversation: one write and one shard per chat, but a user's inbox spans shards. Defend one and name the harder query.
4. Check cache; on miss load from Postgres and set with TTL; on key change delete or version the key. Missed invalidation means peers keep encrypting to an old key until TTL expiry and those messages cannot be decrypted.
5. Queues fit deferred work like cleanup. Write the job in an outbox row in the same transaction as the data change. Consumers can see the job twice, so make handlers idempotent.
6. Message acceptance, delivery state, and pending fetch need strong consistency. Presence and typing are eventual. History reads tolerate a little lag. Public key lookups are cached with invalidation. Metrics are eventual.
:::
