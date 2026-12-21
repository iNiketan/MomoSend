# System design primer for MomoSend

This primer assumes you have never studied system design. Read it for the mental model, not for memorized definitions. You can use the terms in a design conversation after one pass. Real understanding comes when you apply them in the modules.

Suggested reading: sections 1 to 4 before module 0. Then revisit the sections each module points to.

| Primer section | Used in |
| --- | --- |
| 1. What system design is | M0 |
| 2. Numbers and tradeoffs | M0 to M3, M5 |
| 3. The path of a message | M0 to M3, M6 |
| 4. Load balancing | M2, M5, M6 |
| 5. State, data, consistency | M1, M3, M4, M6, M7 |
| 6. Caches, queues, events | M6, M7 |
| 7. Failure and operations | M2 to M8 |
| 8. Worked capacity example | M0, M6, M8 |
| 9. Terms in one line | all |

---

## 1. What system design is

Software that runs on one laptop for one user is a program. Software that runs for many users, on many machines, over unreliable networks, for years, is a system. System design is how you choose the parts and make them work together.

The loop looks like this:

1. Write down requirements. What must the system do, and how well?
2. Estimate size. Users, requests per second, stored bytes, open connections.
3. Sketch components. Client, server, database, queue, cache, load balancer, and the paths between them.
4. Find the bottleneck. The slowest or most constrained part sets the limit.
5. Make a tradeoff and write it down. Every fix buys something and costs something else.

Two kinds of requirements matter.

Functional requirements say what the system does. MomoSend sends a text message from Alice to Bob and tells Alice when it was delivered.

Non-functional requirements say how well. Messages should usually arrive within two seconds when both users are online. The server must not lose an accepted message after a restart. Messages must be unreadable to the server. The system should cost less than X per month, or run on one small machine.

Non-functional requirements decide the architecture more often than features do. "End-to-end encrypted" pushes you toward client-side keys. "Never lose a message" pushes you toward durable storage and acknowledgements. "Two second delivery" pushes you toward persistent connections and realtime push.

There is rarely one right answer. There are answers that fit the requirements and the budget.

Examples of tradeoffs you will meet in this project:

- Strong consistency for message delivery versus availability during a partition. MomoSend keeps the mailbox consistent and lets presence be approximate.
- End-to-end encryption versus server-side search and previews. The server cannot index what it cannot read.
- Direct peer-to-peer delivery versus a relay that always works. Direct is cheaper for the server and fails more often.
- Microservices versus one process. One process is easier to debug until teams and load force a split.

A useful habit: whenever you add a component, finish the sentence "this solves X and costs Y".

## 2. Numbers and tradeoffs

### Latency and throughput

Latency is how long one request takes. Throughput is how many requests finish per second. They are different, and a system can be fast for one user and slow under load.

Latency is usually reported as percentiles, not averages. p50 is the median request. p95 means 95 percent of requests were faster than this number. p99 is the slow tail. Users remember the tail, because one slow screen is the one they notice. When you see a load test result, look at p95 and p99 next to the average.

Rough orders of magnitude are enough for early estimates:

| Operation | Rough time |
| --- | --- |
| Read from memory | nanoseconds to a fraction of a microsecond |
| Read from SSD | around 100 microseconds |
| Round trip inside one datacenter | around half a millisecond |
| Read a small row from a local database | around a millisecond |
| Round trip across a continent | 100 milliseconds or more |
| DNS lookup that misses the cache | tens of milliseconds |

The exact numbers do not matter. The ratios do. One database round trip costs hundreds of memory reads, and one cross-continent round trip costs hundreds of local database reads. This is why chat apps keep connections open close to users and why every extra network hop in a request path is a design decision.

### Estimating

Back-of-envelope estimation is arithmetic with stated assumptions. It is how you find out whether a design needs one server or fifty before writing code.

For a messenger, ask four questions.

- How many messages per second on average, and during peak?
- How many bytes does each message add per day, and per year?
- How many users have an open connection at the same time?
- How many control messages does one user message produce?

You do not need precise numbers. Round hard and write assumptions down. Section 8 has a worked example.

### Bottlenecks

A bottleneck is the resource that saturates first. It might be CPU, memory, disk write speed, network bandwidth, database connections, or one person's attention.

Adding servers does not help if they all wait on the same overloaded database. That should change how you think about scaling: find the bottleneck first, then fix that.

Use Amdahl's law in spirit, not in math: speeding up the part that takes 10 percent of the time cannot speed up the whole by more than 10 percent.

### Vertical and horizontal scaling

Vertical scaling means a bigger machine: more CPU, more RAM, faster disk. It is simple, has no coordination problems, and stops at the largest machine you can buy or afford.

Horizontal scaling means more machines. It removes the single-machine ceiling and adds a new problem: machines have to coordinate. Requests arrive at random servers, so any server must be able to serve any request, or the data it needs must be reachable from wherever the request lands.

A stateless service is one where any instance can serve any request because the instance keeps no request-specific memory between calls. HTTP handlers that read and write the database are usually stateless. A WebSocket connection is stateful: it lives on one specific instance. Presence stored only in that instance's memory is stateful too. Horizontal scaling of stateful parts needs a routing or sharing plan.

### Availability and single points of failure

Availability is the fraction of time the system works. Common targets:

| Target | Downtime per month | Downtime per year |
| --- | --- | --- |
| 99 percent | about 7 hours | about 3.6 days |
| 99.9 percent | about 43 minutes | about 8.8 hours |
| 99.99 percent | about 4.3 minutes | about 53 minutes |

A single point of failure, or SPOF, is a component whose failure takes the whole service down. One server with the database on it is a SPOF. One load balancer is a SPOF. Redundancy removes SPOFs, and it costs money and adds coordination. For learning on local hardware, you will still have SPOFs. You should know where they are and be able to name them.

## 3. The path of a message

Here is MomoSend at the start of the course, one server.

```
Alice client  --HTTP /WebSocket-->  app server  --SQL -->  SQLite or Postgres
                                         |
                                         +--WebSocket push-->  Bob client
```

One server does everything. Alice sends a message, the server writes it to the database, and if Bob is connected, the server notifies him. If Bob is offline, the row waits until his next fetch. This is a complete, honest messaging system. Most products should start here.

Now here is MomoSend after M6, several servers.

```
                          +----------------------------+
  clients --- TLS --->    |  load balancer             |   health checks, least connections
                          +------+--------------+------+
                                 |              |
                          +------v---+   +------v---+
                          |  app-1   |   |  app-2   |
                          +---+------+   +------+---+
                              |    \       /     |
                  +-----------+     \     /      +-----------+
                  |                  \   /                   |
           +------v------+      +-----v-v------+       +-----v------+
           |  Postgres   |      |    Redis     |       |  (no third |
           |  mailbox,   |      |  presence,   |       |   datastore|
           |  source of  |      |  pub/sub     |       |   yet)     |
           |  truth      |      |  notifier    |       +------------+
           +-------------+      +--------------+
```

Each new component has a job.

- The load balancer spreads client connections across app servers and stops sending traffic to unhealthy ones.
- Several app servers allow CPU and memory to scale horizontally.
- Postgres replaces SQLite so all app servers share one database with real concurrent writers.
- Redis holds presence with expiry and routes realtime notifications between instances, because Alice's app server cannot directly reach Bob's WebSocket if Bob is connected to a different app server.

The important part is what does not change. The mailbox in Postgres is still the source of truth. Redis is only a notifier. If a realtime push through Redis is lost, Bob's reconnect fetch from the mailbox still delivers the message. Adding components did not change the delivery guarantee, it only made delivery faster when everything is up.

When you look at any architecture diagram, ask: which component holds the truth, and what is merely an optimization? If you cannot answer, the design is fragile.

## 4. Load balancing

### What a load balancer does

A load balancer sits between clients and a pool of servers. It receives client connections and forwards each one to a backend. It also does some of these jobs:

- Spreads load so no single backend overwhelms.
- Stops routing to unhealthy backends after health checks fail, or after passive error tracking.
- Allows servers to be added and removed without changing the address clients use.
- Terminates TLS so backend servers do not each need certificates and handshake CPU.
- Sometimes rate limits or sheds excess traffic, and drains connections during deploys.

Load balancers are often split into two layers.

| | Layer 4 load balancer | Layer 7 load balancer |
| --- | --- | --- |
| Sees | TCP and UDP packets, addresses, ports | HTTP requests, paths, headers, cookies, WebSocket upgrade |
| Speed | Very fast, little parsing | Fast, with some parsing cost |
| Routing choices | Per connection, based on address and port | Per request, based on URL, header, cookie |
| Sticky sessions | Limited, often by client IP | Cookie or header based |
| TLS | Usually passes through or terminates | Often terminates TLS and inspects HTTP |
| Typical tools | Linux IPVS, cloud network load balancers | HAProxy, nginx, Caddy, Envoy, Traefik |

For MomoSend you want a layer 7 load balancer, because it must route HTTP endpoints and handle WebSocket upgrades. HAProxy or Caddy both work locally. HAProxy shows the algorithms explicitly, which is useful for learning.

A load balancer does not make a slow app fast and it does not fix a database bottleneck. It spreads load across backends that can handle it. If all backends hammer one overloaded database, adding a load balancer changes nothing. Find the bottleneck first.

### Algorithms, and the assumption behind each

| Algorithm | How it picks | Good for | Watch out for |
| --- | --- | --- | --- |
| Round robin | Next backend in turn | Short, similar cost requests | A few slow requests pile up on unlucky backends |
| Weighted round robin | Turn-based, bigger weights get more turns | Backends with different capacity | Weights go stale as machines get busy |
| Least connections | Backend with fewest open connections | Mixed durations and WebSocket | A backend can have few connections that are each very heavy |
| IP hash | Hash of client IP chooses backend | Cheap weak stickiness without shared state | Clients behind one NAT share a backend, uneven spread, breaks when IP changes |
| Consistent hashing | Hash of a key placed on a ring of backends | Stable mapping of keys to nodes, caches, shards | Relies on even hash distribution, hot keys still concentrate |
| Random two choices | Pick two at random, use the less loaded | Very large server pools | Needs a way to know load, more complex to observe |

For MomoSend's HTTP endpoints, round robin or least connections is enough. For WebSockets, least connections makes more sense because each connection is long-lived and some may carry more traffic than others. If you need a user to reach the same cache or shard, hash by user id with consistent hashing, not by IP.

The algorithm does not matter if the backends are uneven in capacity or one request costs a thousand times another. Measure per-backend load, do not assume a clever algorithm saved you.

### Health checks

An active health check has the load balancer call a known endpoint, such as `/health`, on a schedule. A passive check watches real responses and stops sending to a backend that is timing out or returning errors.

A readiness check answers "can this backend serve traffic right now". A liveness check answers "is this process alive, or should it be restarted". Keep them separate. A backend that is starting up, running a migration, or draining for shutdown should fail readiness while it is still alive.

Health checks need care. If the health check hits the database, then a database outage marks every backend unhealthy at once. If a backend is ejected under load, check that the remaining backends can carry the load, or you get a cascade.

### Sticky sessions

Sticky sessions pin a client to the same backend across requests, usually through a cookie set by the load balancer.

Stickiness is popular when an app keeps login sessions or shopping carts in instance memory. It has real costs. The load spreads unevenly, a reconnecting client may land on a different backend and lose its state, and a backend failure loses every client pinned to it.

The better pattern, which MomoSend uses in M6, is to move shared state out of instance memory. Presence lives in Redis. Message data lives in Postgres. Then it does not matter which instance serves a request. Keep sticky sessions as a fallback for legacy behavior, not as the foundation.

### WebSockets and long-lived connections

A WebSocket starts as an HTTP request, then upgrades to a persistent bidirectional connection. Several things follow for load balancing.

- The upgrade needs a load balancer that forwards `Upgrade` and `Connection` headers. Layer 7 proxies handle this.
- Once upgraded, the connection stays on one backend for its whole life. Distribution happens at connect time, not per message. Least connections is a good fit.
- Idle timeouts on the proxy must be longer than the heartbeat interval, or the proxy closes what it thinks is an idle connection.
- When a client reconnects after a backend failure, the load balancer may send it to a different backend. The client must re-register its presence and subscriptions. Nothing in instance memory can be assumed to survive.
- When a backend shuts down for a deploy, the load balancer should stop sending new connections and give the backing connections a drain period. The instance then marks itself not ready, lets clients reconnect elsewhere, and closes.

In MomoSend, Bob connects to app-2. Alice connects to app-1 and sends a message. The send may land on any app server through the LB. That server writes the message to Postgres, then publishes a small event on Bob's Redis channel. Every app server subscribes to the channels for the devices connected to it. App-2 gets the event and pushes it down Bob's WebSocket. Bob's client acks, and the ack goes through the LB to whichever app server it lands on, which updates Postgres.

Notice that app-1 never talks to app-2 directly. Redis pub/sub decouples them. The cost is one extra hop through Redis on the realtime path. The benefit is that any server can accept any request.

### The load balancer is also a single point of failure

One load balancer means one more thing that must be up. Ways to reduce the risk:

- Run two load balancers and advertise one virtual IP that moves between them, using VRRP tools such as keepalived. The backup takes over when the primary dies.
- Use DNS with multiple addresses. Clients pick one, and failover is only as good as DNS caching, which can be slow.
- Put a managed cloud load balancer in front, which handles redundancy for you at a price.

For the local lab, one HAProxy instance is fine. Know that it is a SPOF and write it in the failure mode table.

## 5. State, data, and consistency

### Where state lives

State is any data that must survive between requests. It can live in client memory, client local storage, an app server's memory, Redis, or Postgres.

The rule that keeps scaling simple: keep state in the fewest, most appropriate places. Durable facts go in the database. Ephemeral hints go in memory or Redis with a short expiry. Never keep the only copy of something important in one app process's memory.

### Databases

A relational database stores rows in tables with a schema, enforces constraints, and supports transactions. Postgres is the default choice for most systems, including MomoSend. It handles concurrent writers, has strong indexing and transaction support, and scales surprisingly far with proper design.

A key-value store or document database drops some relational features in exchange for a different access pattern or easier horizontal partitioning. Choose one when you can name the access pattern and show why Postgres is not enough. "It is web scale" is not a reason.

SQLite is a real database, not a toy. It stores everything in one file and has no network server. The catch is write concurrency: it allows one writer at a time. For one local app server and modest traffic, that is fine, and it is a great starting point. Migrating to Postgres later teaches you what a connection pool, concurrent writers, and network failures actually mean.

Indexes are lookup structures that make reads fast and writes slower. Every index must be maintained when a row changes. Add indexes for real queries, check them with `EXPLAIN ANALYZE`, and do not add them by reflex.

A transaction groups several statements so they either all happen or none do. In MomoSend, saving a message and recording its server sequence number must happen in one transaction, or a crash can leave an inconsistent row.

### Replication

Replication copies data from a primary database to one or more replicas. The primary accepts writes. Replicas replay the primary's write log and can serve reads, take over if the primary fails, or sit closer to users.

Replication is usually asynchronous, which means a replica can be a little behind the primary. That is replication lag. A user writes a message, immediately fetches it from a replica, and does not see it. That is a stale read.

Read-your-own-writes is the rule that a user should always see data they just wrote. For MomoSend, receipts and message state need read-your-own-writes, so those reads stay on the primary. Profile lookups or old history can tolerate a lagging replica.

### Partitioning and sharding

When one database cannot hold the writes or the bytes, split the data across several databases. Partitioning usually means splitting within one database, for example one table per month. Sharding means splitting across separate databases or servers.

A shard key determines which shard holds a row. The best shard key comes from the main access pattern. For chat messages, a good choice is typically the conversation id or the pair of user ids. That keeps one conversation on one shard, which keeps ordering and fetches simple and spreads different conversations across shards. Hashing the key spreads data evenly. Sharding by time range is wrong for live chat, because every new message lands on today's shard and that one shard takes all current writes.

Bad shard keys create hot partitions, where one shard gets most of the traffic. A huge group chat can do this no matter how you hash, because one conversation is one key. Hot partitions are a sign that the access pattern needs a different split, such as sub-sharding a very large conversation.

Sharding adds work: choosing a key, routing queries, resharding when a shard fills, and cross-shard queries. Do not shard until one database has shown a measured limit. Section 7 has alternatives, such as replicas and caches, that come first.

### Consistency

Strong consistency means every reader sees the latest completed write. Eventual consistency means replicas converge, and readers may briefly see stale data.

In chat, message delivery and acknowledgements sit on the strongly consistent side: a sender must not be told "delivered" when no mailbox or peer saved the message. Presence and typing are fine with eventual consistency: it is acceptable if a peer appears online for a second or two after closing the laptop. The skill is deciding per data item, not per system.

CAP theorem says that during a network partition a distributed system must choose between staying available and staying consistent. PACELC extends it: even when there is no partition, you still trade latency against consistency. Most systems stay available and accept temporary inconsistency for low-value data, and choose consistency for money, identity, and delivery guarantees. Say which choice you made and why.

## 6. Caches, queues, and events

### Caches

A cache is a small, fast store in front of a slower source of truth. The usual pattern is cache-aside: read from the cache, on a miss read from the database and fill the cache, on a write update the database and invalidate or update the cache entry.

Every cache entry needs an answer to three questions: when does it expire, what happens when the truth changes, and what happens when it is missing.

- Time to live, or TTL, bounds how stale a cached value can be. A presence entry with a 30 second TTL is fine. A cached message body with a 30 second TTL is a bug.
- Invalidation is hard because the truth may change while several caches hold copies. Prefer caching immutable or rarely changing data, such as device public keys, profiles, or media.
- Cache stampede happens when a hot entry expires and thousands of requests miss at once and all hit the database. Mitigations include locking one refill, serving stale while refreshing, and randomized expiry times.
- Hot keys are single entries requested so often that one cache node becomes a bottleneck. For example, one celebrity profile or one enormous group chat.

Do not cache writes. A cache in front of the message log adds a second place for messages to get lost. For MomoSend, caches are for read-heavy, tolerant data.

### Queues

A message queue sits between a producer that creates work and a consumer that does it later. It decouples the two in time. The producer returns quickly, the queue holds work during spikes, and consumers process at their own pace.

Queues make failures explicit. If a consumer crashes mid-task, the queue redelivers the task. That is at-least-once processing, so consumers must be idempotent. If a task fails repeatedly, it goes to a dead-letter queue so it does not block the rest. Queue depth is a key metric: it tells you how far behind the system is.

Use a queue for work that can be delayed: sending email, pruning expired rows, rolling up stats, generating previews. Do not put the core accept-message path behind a queue unless the product can honestly tell the sender "queued" and mean it.

### Pub/sub and durable logs

Publish/subscribe sends an event to everyone currently subscribed to a topic. It is fast and simple. It does not store the event for later. A subscriber that is down at publish time misses it. Redis pub/sub works exactly this way. That is why MomoSend's realtime notification is best effort: the mailbox is the truth, and a missed push is recovered on reconnect.

A durable log, such as Kafka or Redis Streams, is different. It keeps events in order for a retention period and lets consumers read at their own position. It fits event sourcing, analytics pipelines, and replication between services. It costs disk, operational effort, and a new delivery model to learn. You do not need one until you have a job that needs replay.

### The outbox pattern

The outbox pattern solves a common bug: writing to the database and publishing an event are two separate actions. A crash between them leaves data saved but no event, or an event for data that was rolled back.

Instead, write the database row and an outbox row in the same transaction. A separate worker reads unsent outbox rows, publishes the event, and marks them sent. If the worker crashes, it publishes again, and consumers deduplicate by event id. The mailbox already gives MomoSend this property for message delivery. It becomes useful when you add asynchronous side effects, such as notifications or analytics.

### Backpressure

Backpressure is what happens when producers send work faster than consumers can process it. A bounded queue with a clear policy is the healthy response. When full, either slow the producer down or reject work early with a clear error. An unbounded queue simply hides the overload until memory runs out, and retry storms amplify it.

In a chat server, backpressure shows up when one slow WebSocket client cannot keep up with incoming pushes. The server must cap the per-connection send buffer and disconnect or drop ephemeral signals rather than buffer forever. Durable messages stay in the mailbox. Hints get dropped.

## 7. Failure and operations

Distributed systems fail in ordinary ways. Processes crash, disks fill, networks partition, responses arrive after timeouts, clocks drift, deployments break. Design for failure as the normal case.

### Timeouts, retries, and idempotency

Every network call needs a timeout. Without one, a stuck dependency holds your threads or connections until they run out.

Retries help with transient failures and hurt when done badly. Retry with exponential backoff and jitter: wait a short random time, then roughly double it each attempt up to a cap, and add randomness so many clients do not retry in lockstep. Cap the attempts and stop on errors that will never succeed, such as an invalid request.

Retries mean duplicate deliveries. The receiver makes duplicates harmless with idempotency: message ids and dedupe tables. An "at least once plus dedupe" system gives the effect of exactly-once delivery without the impossibility of true exactly-once over an unreliable network.

A circuit breaker stops calling a dependency that is failing, returns an error fast, and periodically checks if the dependency recovered. It prevents a struggling service from being buried by retries.

### Graceful degradation

Decide what keeps working when a dependency is down.

- If Redis is down, realtime push and presence degrade, but new messages still land in Postgres and arrive on reconnect.
- If the direct P2P path fails, messages fall back to the server.
- If the server is down, two peers who already have a direct channel may keep talking, but offline delivery and new connections stop.

The point is not to keep everything working. It is to know what breaks and to prefer losing hints over losing messages.

### Graceful shutdown

When a process receives a shutdown signal, it should stop taking new work, mark itself not ready so the load balancer stops sending traffic, finish in-flight requests, close WebSocket connections with a message telling clients to reconnect, wait out the drain period, and close the database cleanly. An abrupt kill mid-write is how corrupted state and lost acks happen. Test that a normal deploy loses nothing.

### Observability

You cannot fix what you cannot see.

- Logs are structured events, ideally JSON, with a correlation id and a message id, so you can follow one message across services. Do not log secrets or plaintext message bodies.
- Metrics are numbers over time: counters that increase, gauges that go up and down, histograms that record latency and size. Track throughput, error rate, latency percentiles, queue depth, connection counts, and saturation of CPU, memory, and disk. A simple dashboard of these tells you more than a thousand log lines.
- Traces follow one request across multiple services and show where time went. Distributed tracing gets useful once you have several app servers, Redis, and Postgres.
- SLIs are the measurements that matter, such as the fraction of messages stored within 200 ms. An SLO is the target for an SLI, such as 99.9 percent over 30 days. The error budget is the amount of badness the SLO allows. When the budget is spent, you prioritize reliability over new features.

### Load testing

A load test generates realistic traffic and measures what happens. Start below expected peak, ramp up until the system saturates, and record throughput, p50, p95, p99, error rate, and resource use. Always include a realistic mix: open WebSocket connections, sends, fetches, acks. The number you report is never "it handles N users". It is "at N requests per second with this mix, p99 was this, and it began failing at M".

Then test failures under load. Kill an app instance, restart Redis, drop the database connection. A system that works at peak only when nothing fails is not ready.

### Deployment and security

Containers package the app with its runtime so the same image runs on your laptop and your server. A reverse proxy or load balancer terminates TLS in front of the app. Deploys should be rolling: start new instances, wait for readiness, drain old ones. For database schema changes, use expand-contract: add the new column or table, deploy code that writes both, migrate data, switch reads, then remove the old part in a later deploy. Each step is safe to run while old and new code coexist.

Secrets stay out of git: tokens, database passwords, TLS keys. Use environment files that are ignored or a secret store.

Authentication answers who you are. Authorization answers what you are allowed to do. Encrypting message bodies protects content, but it does not stop an attacker from fetching someone else's mailbox if endpoints are not authorized. Rate limits at the edge and in the app protect against abuse and runaway clients. Size limits protect memory.

Backups are worthless until you have restored one. Do a restore drill and record how long it took.

## 8. Worked capacity example for MomoSend

These are rough estimates to practice the arithmetic. The assumptions matter more than the exact answers. Suppose each message costs about 1 KB including envelope and receipts, each user sends 40 messages per day at the medium and large sizes, peak traffic is 3x average, and 10 percent of users are online at once at medium and large size. One user message produces about 3 network messages when you count acks and receipts.

| | Small | Medium | Large |
| --- | --- | --- | --- |
| Users | 1,000 | 100,000 | 10,000,000 |
| Messages per user per day | 20 | 40 | 40 |
| Messages per day | 20,000 | 4,000,000 | 400,000,000 |
| Average messages per second | about 0.23 | about 46 | about 4,630 |
| Peak messages per second at 3x | about 0.7 | about 139 | about 13,900 |
| Concurrent online users at 10 percent | 100 | 10,000 | 1,000,000 |
| Storage per day at 1 KB | 20 MB | 4 GB | 400 GB |
| Storage per year at 1 KB | about 7.3 GB | about 1.46 TB | about 146 TB |

Now read what each row means.

Small: a single small server with SQLite handles this without effort. The real risks are backups and the fact that one machine is a single point of failure. Nothing here needs a load balancer.

Medium: about 46 writes per second average and 139 at peak is comfortable for one Postgres primary. The 10,000 open WebSockets fit on one or two app servers if each connection uses tens of kilobytes of memory. Storage of about 1.5 TB per year plus replicas is the first real cost. A load balancer with two app servers and a replicated database starts to make sense, mostly for availability, not raw throughput. A cache is not needed yet. This is where M6 puts you.

Large: about 1 million concurrent WebSockets. At roughly 20 KB of memory per connection in a runtime like Node.js, that is about 20 GB of connection memory before application objects, so you need many app servers behind load balancers. Peak writes around 14,000 per second, plus acks and receipts multiplying the count by roughly 3, is a multi-node database or a sharded one. 146 TB per year raw, multiplied by replication, tells you storage cost will be a product decision, which is why retention policy matters. One million connections doing heartbeats every 30 seconds is about 33,000 heartbeats per second that must never touch the main database. At this size the first bottleneck is not CPU alone, it is coordination: connection routing, presence, fan-out, and database partitioning.

You will redo these numbers for real in M0 and update them after M3 and M6 when you know the actual control message count and memory per connection.

## 9. Terms in one line

| Term | Meaning |
| --- | --- |
| Latency | Time for one request to complete |
| Throughput | Requests completed per second |
| p50, p95, p99 | Latency below which 50, 95, or 99 percent of requests finish |
| Bottleneck | The saturated resource that limits the whole system |
| Vertical scaling | Bigger machine |
| Horizontal scaling | More machines |
| Stateless service | Any instance can serve any request |
| Stateful service | Some state lives on one specific instance |
| SPOF | Single point of failure, one component whose death stops the service |
| Availability | Fraction of time the service works |
| Load balancer | Entry point that spreads traffic across backends |
| Layer 4 balancing | Routing by TCP or UDP connection |
| Layer 7 balancing | Routing by HTTP request, headers, path, upgrade |
| Round robin | Send requests to backends in turn |
| Least connections | Send to the backend with the fewest open connections |
| Consistent hashing | Stable mapping of keys to a changing set of nodes |
| Health check | Probe that decides whether a backend gets traffic |
| Readiness | Can this backend serve now |
| Sticky session | Pinning a client to one backend across requests |
| Connection draining | Letting existing connections finish while taking no new ones |
| Primary and replica | One writer database, copies that replay its writes |
| Replication lag | How far a replica is behind the primary |
| Read-your-own-writes | A user must see data they just wrote |
| Sharding | Splitting data across independent databases by a key |
| Hot partition | A shard that takes disproportionate load |
| Strong consistency | Every read sees the latest write |
| Eventual consistency | Replicas converge over time; reads may be briefly stale |
| CAP, PACELC | Tradeoffs between consistency, availability, and latency under partition and normal operation |
| Cache-aside | Read cache first, fill on miss, invalidate on write |
| TTL | Time to live, when a cached value expires |
| Cache stampede | Many misses hitting the database at once for one expired hot key |
| Message queue | Durable buffer of work for consumers |
| Pub/sub | Send an event to current subscribers, no storage |
| Outbox pattern | Write data and event in one transaction, publish later |
| Backpressure | Slowing or rejecting producers when consumers fall behind |
| Idempotency | Repeating the same request has the same effect as doing it once |
| At-least-once delivery | Messages may arrive more than once, never silently lost |
| Exponential backoff with jitter | Retry waits that grow and randomize to avoid storms |
| Circuit breaker | Stop calling a failing dependency and fail fast |
| Graceful degradation | Keep the important work going when a dependency fails |
| SLI, SLO, error budget | The measurement, the target, and the allowed shortfall |
| Distributed tracing | Following one request across services |
| Chaos testing | Deliberately failing components to learn how the system reacts |
