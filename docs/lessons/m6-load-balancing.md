# M6 lesson: Load balancing and the realtime tier

This is the heart of the system design part of the course. Up to M5 you built a reliable messenger on one server. M6 turns that one server into several app servers behind a load balancer, moves shared state into Postgres and Redis, and proves with a load test and a kill test that messages still are not lost when an instance dies.

You do not need to have load balanced anything before this lesson. The primer's section 4 gives the vocabulary. Here we apply it to a realtime chat system, where the hard part is not distributing HTTP requests. It is handling long-lived WebSocket connections and state that used to live inside one process.

## 1. Why one server runs out

One Fastify process with SQLite can go surprisingly far. For this course it stops being enough for reasons that are not only CPU:

- Memory per connection. Every open WebSocket holds buffers and JavaScript objects. A few thousand are fine; a million are not.
- One writer. SQLite allows one writer at a time. The first wave of concurrent ack writes will serialize behind it.
- State that cannot move. The signaling map and presence map from M2 and M5 live in process memory. If a second server starts, Alice can be registered on server one while Bob is on server two, and neither knows about the other.
- One point of failure. The process crashes or the machine reboots, and everyone is offline until it returns.

You can buy a bigger machine for a while. That is vertical scaling and it has a ceiling. Scaling horizontally means running several identical app processes behind a single entry point.

To scale horizontally, most of the state has to live somewhere every instance can reach. HTTP handlers that read and write shared Postgres are stateless and can run anywhere. WebSocket connections are inherently stateful: a socket lives in one process. So the design has to separate the connection itself from the shared facts about it.

## 2. The load balancer in front

A load balancer is the one address clients know. It accepts connections, picks a healthy backend, and forwards. In MomoSend it sits in front of both HTTP endpoints and the signaling and push WebSocket.

### Layer 4 or layer 7

A layer 4 balancer forwards TCP connections by address and port. It is fast and blind: it does not understand HTTP paths, headers, cookies, or WebSocket upgrades. A layer 7 balancer terminates or parses HTTP, so it can route by path, rewrite headers, set sticky cookies, run HTTP health checks, and handle the HTTP Upgrade that starts a WebSocket.

MomoSend needs layer 7. HAProxy and Caddy both work and are easy to run in Docker. HAProxy makes the balancing algorithm explicit, which is useful while learning. Caddy is simpler to configure and can also obtain TLS certificates automatically when you expose the server.

### Algorithms and what they assume

| Algorithm | How it chooses | Fits when | Fails when |
| --- | --- | --- | --- |
| Round robin | Backends take turns | Requests are short and cost about the same | A few slow requests or long-lived sockets pile up on unlucky backends |
| Weighted round robin | Turns are proportional to weights | Machines differ in capacity | Weights ignore real-time load |
| Least connections | Backend with the fewest open connections | Mixed request durations and WebSockets | Connections differ wildly in how much traffic they carry |
| IP hash | Hash of client IP | You need weak affinity without shared state | Clients behind one NAT all land on one backend; mobile IPs change |
| Consistent hashing | Hash of a key on a ring of backends | Stable placement of users or data across a changing pool | Hot keys still concentrate; uneven hashes need virtual nodes |
| Random, two choices | Pick two at random, take the less loaded | Large pools with many identical servers | You need a shared view of load |

For MomoSend's HTTP API, round robin or least connections both work. For WebSockets, start with least connections: each WebSocket is one long-lived connection, and least connections naturally sends new sockets to the instance holding fewer of them. Even then, a server full of idle sockets and a server full of chatty sockets look similar by connection count. At larger scale you would measure per-backend active load or introduce connection limits per instance. For this course, least connections plus monitoring is enough.

### Health checks and readiness

The balancer should stop sending traffic to a backend that cannot serve. Two different questions exist:

- Liveness: is the process alive and not wedged?
- Readiness: can this process serve traffic right now?

Expose both if you can: `/health` for liveness and `/ready` for readiness. The load balancer checks `/ready`. During startup and during graceful shutdown, `/ready` returns 503 while the process is still alive. The balancer takes it out of rotation without killing it.

Be careful what readiness checks. If `/ready` fails whenever Redis is slow, then a Redis hiccup marks every app server unready at once, and the whole service goes down because of an optional notifier. For MomoSend, readiness should require what core traffic needs: the process can accept requests and Postgres is reachable. Redis is a realtime optimization; if it is down, sends should still be stored and delivered on reconnect. Make that choice on purpose and write it down.

Active health checks probe on a schedule. Passive checks react to real errors and timeouts. Both help, and both need sane thresholds: one failed probe should not eject a server if the network blipped once.

### Sticky sessions and why we avoid them

Sticky sessions pin a client to one backend, usually with a cookie, so in-memory state on that backend remains reachable. The cost is uneven load, fragile state after a reconnect lands elsewhere, and losing every pinned user when a backend dies.

MomoSend avoids needing stickiness by moving shared state out of process memory: message data in Postgres, presence and notifications in Redis, auth tokens checked against the database. With that in place, any instance can serve any HTTP request, and a WebSocket can reconnect to whichever instance the balancer picks.

### WebSockets behind a load balancer

WebSockets add specific requirements:

- The balancer must forward the HTTP Upgrade and keep the connection open. HAProxy and Caddy in HTTP mode do.
- Any idle timeout must be longer than the heartbeat interval. If HAProxy or Caddy closes a connection idle for 60 seconds and the client heartbeats every 30 seconds, you are fine. If the client heartbeat is 60 seconds and the proxy timeout is 30, connections drop constantly. Set the tunnel timeout generously, for example one hour with 25-second heartbeats.
- A WebSocket stays on one backend for its lifetime. Sending from Alice does not use Alice's WebSocket for HTTP; her POST and her WebSocket can land on different backends. That is fine if nothing depends on them sharing a process.
- When a client reconnects, it may land on a different backend. The client must re-register its presence and subscriptions on every connect, and the new backend must not assume it has seen that device before.
- During a deploy or crash, all sockets on a backend close together. Clients need jittered reconnect backoff, or the remaining backends get a thundering herd.

### Example HAProxy configuration

Here is the shape of a HAProxy config for the scaled stack. Exact syntax may need small adjustments for your version; the concepts matter.

```
global
    maxconn 5000

defaults
    mode http
    timeout connect 5s
    timeout client 60s
    timeout server 60s
    timeout tunnel 1h

frontend momo_http
    bind *:8080
    default_backend app_servers

backend app_servers
    balance leastconn
    option httpchk GET /ready
    http-check expect status 200
    server app1 app1:3000 check
    server app2 app2:3000 check
    server app3 app3:3000 check
```

`timeout tunnel` applies once a connection upgrades to a WebSocket. `balance leastconn` is the algorithm. `option httpchk GET /ready` with `http-check expect status 200` ejects a backend that is not ready. `check` on each server line enables health checking.

Caddy can do the same job with a reverse proxy block:

```
:8080 {
    reverse_proxy app1:3000 app2:3000 app3:3000 {
        lb_policy least_conn
        health_uri /ready
        health_interval 5s
    }
}
```

### The balancer is itself a single point of failure

One HAProxy container means one more thing that must be up. For the local lab, accept that and list it in your failure table. Know the real options: two balancers sharing a virtual IP through VRRP tools like keepalived, DNS with multiple addresses and short time to live, or a managed cloud load balancer. Each has its own failure behavior. DNS failover is slow because clients cache answers. Virtual IP failover is faster but needs a working network between the two balancers.

### TLS at the edge

In a real deployment clients talk HTTPS and WSS to the balancer, which terminates TLS and forwards plain HTTP inside a private network or Docker network to the app servers. That keeps certificates and handshake CPU in one place. For local learning, HTTP on localhost is fine. When you expose the server to devices outside your LAN, enable TLS at the proxy or reach the server through Tailscale and document what protects the wire.

## 3. The scaled architecture

Here is rung 2.

```
                         +-------------------------------+
   clients --HTTPS/WSS-> |  load balancer (HAProxy)      |  leastconn, /ready checks
                         +-------+---------------+-------+
                                 |               |
                         +-------v---+     +-----v-----+
                         |  app-1    |     |  app-2    |   (and app-3)
                         +---+---+---+     +---+---+---+
                             |   |             |   |
              +--------------+   |             |   +--------------+
              |                  |             |                  |
      +-------v--------+   +-----v-------------v-----+   +--------v--------+
      |  Postgres      |   |  Redis                  |   |  app-local      |
      |  mailbox,      |   |  presence keys (TTL)    |   |  socket map     |
      |  devices,      |   |  pub/sub notification   |   |  (only for      |
      |  receipts      |   |  channels               |   |  this process)  |
      |  source of     |   +-------------------------+   +-----------------+
      |  truth         |
      +----------------+
```

Three kinds of state, three homes:

- Durable facts go in Postgres: devices, messages, delivery and read times, and the token hashes. All instances share it. The mailbox is still the source of truth.
- Shared ephemeral hints go in Redis: who is online, with expiry, and a pub/sub channel used to wake up the instance that holds a recipient's socket.
- Per-connection state stays in each app process: the map from device id to the actual WebSocket object. It cannot move to another process because the socket lives here.

There is no shared auth session in memory. Every request authenticates by token against Postgres or a cache of validated tokens, so any instance can serve it.

### Redis pub/sub is a doorbell, not a mailbox

This is the most important sentence in M6. Picture a parcel locker and a doorbell. The locker holds every parcel until you pick it up and sign for it. The doorbell just tells you something arrived. If you miss the doorbell, the parcel is still in the locker. If the doorbell rings twice, no harm; you pick up the parcel once.

Postgres is the locker. Redis pub/sub is the doorbell.

Redis pub/sub forwards a published message to whoever is subscribed at that instant. It does not store the message. If Bob is offline, the wake-up event is dropped, and that is fine because the message row waits in Postgres and Bob fetches it when he connects. If Redis restarts, the wake-up events in flight are lost, and that is fine too as long as clients have a way to catch up: fetch on reconnect, plus a slow periodic pending fetch as a safety net.

This split is what lets you scale realtime delivery without weakening the M1 through M3 guarantees. The guarantee comes from the mailbox and client retries. Redis only makes delivery feel instant when everything is up.

### The fan-out path, step by step

Alice is connected to app-1. Bob is connected to app-2. Watch a message travel.

1. Alice's client sends `POST /messages` with the envelope. The load balancer picks app-1, app-3, or any instance, because the request is stateless.
2. Whichever app handles it authenticates Alice, inserts the message into Postgres in one transaction with the next `server_seq`, and returns the server storage ack. The send is now safe.
3. That app publishes a small event to Redis on Bob's channel, for example channel `notify:bob` with `{ "type": "pending", "to": "bob" }`. After the commit, never before.
4. Every app server that holds a socket for Bob is subscribed to `notify:bob`. In this example that is app-2. app-2 receives the event, looks up Bob's socket in its local connection map, and pushes a notice to Bob over the WebSocket. The notice can be just "fetch pending", or app-2 can fetch the row from Postgres and push the envelope itself. The first keeps push payloads tiny; the second saves Bob a round trip. Either works.
5. Bob's client receives the notice, saves the message locally, and sends the delivery ack with `POST /messages/:id/ack`. That request goes through the load balancer and may land on app-2 or app-3. Whichever instance gets it updates Postgres.
6. For Alice to see the delivery tick immediately, the ack handler publishes another small event on Alice's channel, `notify:alice`. Whichever instance holds Alice's socket pushes it to her. Her client updates the message state. If that wake-up is lost, the next fetch or reconnect shows the state from Postgres.

Notice that no app server ever opens a connection to another app server. Redis pub/sub decouples them. The send request could land on any instance, the WebSocket could live on any other, and the ack could land on a third. Nothing breaks, because the facts are in Postgres and the doorbells go through Redis.

The price is one extra hop through Redis on the happy path, plus a new dependency to monitor. That is a fair trade in exchange for horizontal scale.

### Presence in Redis

Presence moves from a local map to Redis keys with expiry:

```text
SET presence:device-bob app-2 EX 60
```

On every heartbeat, refresh the key with a new time to live. To ask whether Bob is online, check whether the key exists. When app-2 shuts down gracefully, delete the keys it owns so presence does not linger. If app-2 crashes, the keys expire on their own within the time to live, which means a ghost online dot for up to a minute. That is acceptable for a hint.

Two details make this work well. First, keep the heartbeat interval shorter than the time to live, for example 30-second heartbeats with a 60- or 90-second time to live, so one slow packet does not expire a live session. Second, only publish presence transitions, not every heartbeat, to devices that care. Do not scan all presence keys on every query. A direct `EXISTS` for the one device whose chat is open is cheap.

At larger scale, presence keys are partitioned across Redis memory and heartbeat refreshes are high write traffic. Estimate before optimizing: one million keys with 30-second refreshes is 33,000 Redis writes per second, which is real but manageable for Redis; a single Redis instance is still a single point of failure. Sharded or clustered Redis is beyond this course, but you should mention it as the next step in the design doc.

### Socket subscription lifecycle

Each app instance needs a clean local lifecycle for every connection:

- On WebSocket connect and authentication: add the socket to its local map, subscribe in Redis to that device's notification channel, set the presence key, start or refresh heartbeats.
- On disconnect: remove from the local map, unsubscribe when no local socket remains for that device, delete the presence key if the instance owned it. Do not leave stale subscriptions; a leaked subscription is a slow memory leak.
- On Redis reconnect: re-subscribe all channels for the local map, then fetch pending messages from Postgres for the connected devices so nothing published during the outage is missed. This is the catch-up that makes a Redis restart invisible to users beyond a short delay.
- On shutdown: stop accepting new connections, close sockets with a reconnectable close code, delete owned presence keys, unsubscribe, close Redis and database pools.

The client should also do a slow periodic fetch, say every 30 or 60 seconds, even while connected. It costs little and covers every case where a wake-up was lost while the socket stayed open, including a Redis restart you have not handled perfectly yet. Think of it as a cheap insurance policy, not a substitute for the push path.

### Moving from SQLite to Postgres

Postgres replaces SQLite because it accepts concurrent writers from several app servers, has real replication, and runs easily in Docker. The logical schema stays the same. Things to get right in the migration:

- Use `BIGSERIAL` or an identity column, or a sequence, for `server_seq`, and use `RETURNING` to get the assigned value. In Postgres you can allocate the sequence inside the insert and return it atomically.
- Keep `ON CONFLICT (id) DO NOTHING` for idempotent sends. Then select the row by id and return its `server_seq`.
- Times can be `BIGINT` milliseconds, matching the SQLite choice, as long as you keep the unit consistent everywhere. `TIMESTAMPTZ` is also fine if you prefer real timestamps. Pick one and write it down.
- Wrap insert and sequence allocation in one transaction. Use a transaction timeout so a stuck handler cannot hold a lock forever.
- Move any SQLite-specific syntax, such as autoincrement idioms, to Postgres equivalents. Run your M1 and M3 tests against Postgres in CI or locally.
- Configure a connection pool per app instance. Postgres creates a process for every connection and costs memory, and `max_connections` defaults to around 100. Three app instances with pools of ten use thirty connections, which is fine. Twenty instances with pools of twenty request four hundred and will fail. Size pools as a deliberate calculation, and remember PgBouncer as a tool that multiplexes many client connections onto fewer server connections when you get there.

For the M6 build, import data or start fresh; there is no production data to preserve. The migration is a learning exercise in changing one dependency without changing the guarantees.

## 4. Graceful shutdown and rolling restarts

An instance will stop, either because you deploy new code or because it crashes. Make stopping a normal event.

For an intentional stop, the sequence is:

1. Receive SIGTERM. Set a `shuttingDown` flag so `/ready` returns 503 from now on. The load balancer's next health check removes this instance from rotation for new connections. HTTP requests already in flight continue.
2. Notify connected WebSocket clients. Send a close frame with a code that means restart, such as 1012, or simply close the socket. Clients treat it as a disconnect and reconnect with jitter through the load balancer, landing on healthy instances.
3. Wait out a drain period, longer than the health check interval, so the balancer has time to stop sending new traffic.
4. Finish in-flight HTTP requests, then close the HTTP server. Any request that cannot finish fails on the client and is retried there with the same message id.
5. Unsubscribe, delete presence keys owned by this instance, close Redis, end the Postgres pool, and exit.
6. Docker or systemd must allow enough time for all of this, for example a 20- or 30-second stop grace period. The default ten seconds is sometimes too short once clients are connected.

During a rolling deploy, update or restart instances one at a time and wait for each one to be ready before touching the next. With three instances, two are serving while one drains.

For an unplanned crash, none of this runs. Sockets drop abruptly, clients reconnect elsewhere, presence keys owned by the dead instance expire, and any in-flight request is retried by the client. The guarantees hold because the outbox and mailbox are on the client and in Postgres, not in the dead process.

## 5. Load testing

Before optimizing anything, measure. A load test answers a specific question: with this traffic mix, at what request rate does the system start to fail or slow down, and which resource saturates first?

### What to measure

- Throughput: requests per second, HTTP and WebSocket messages.
- Latency percentiles: p50, p95, p99 for sends, fetches, acks, and end-to-end message delivery. Averages hide the slow tail users actually notice.
- Error rate: failed requests, timeouts, dropped sockets, messages stuck queued past a threshold.
- Resource saturation: CPU, memory, event loop lag on each app instance, active Postgres connections and writes, Redis operations, network on the balancer.
- Correctness under load: every message sent with a known id either arrives once or is still pending in the outbox. No silent losses.

A useful sanity formula is Little's law: average concurrency equals throughput times average time in the system. To serve 1,000 requests per second at 50 ms average each, you need about 50 requests in flight. It helps size worker pools and see when a queue is inevitable.

### Tools and a realistic mix

k6 handles HTTP and WebSocket protocols in one script. autocannon is a quick HTTP-only option. Whichever you use, model the real mix rather than only one endpoint:

- A pool of virtual users that register once and then keep a WebSocket connected.
- Periodic `POST /messages` with acknowledge flow, so each send produces a Postgres write and a pub/sub event.
- Polling or ack requests from recipients.
- Occasional reconnects.

A k6 shape to start from:

```js
import http from "k6/http";
import { check, sleep } from "k6";

export const options = {
  stages: [
    { duration: "30s", target: 100 },   // ramp virtual users
    { duration: "2m",  target: 100 },   // hold
    { duration: "30s", target: 0 },     // ramp down
  ],
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(99)<300"],
  },
};

export default function () {
  const res = http.get("http://localhost:8080/health");
  check(res, { "status is 200": (r) => r.status === 200 });
  // Mix in sends, fetches, acks, and WebSocket sessions.
  sleep(1);
}
```

Ramp up in steps until latency or errors start rising faster than throughput. That knee is the practical capacity of this setup. Record the config, the mix, and the numbers in `docs/notes/`, with the date and machine specs, because a number without context is useless.

Do not start load testing with a million virtual users. Start with a few hundred and find the first bottleneck. It will almost certainly be something small: too few database connections, an unindexed query, a synchronous log call, or a container memory limit.

## 6. The five experiments

PLAN.md lists five experiments. Here is what each one is for and what to look for.

Experiment A, round robin versus least connections. Run the same mix of short HTTP requests and long-lived WebSocket connections against both algorithms. Watch per-instance production, not just totals. Round robin distributes connections evenly at connect time; least connections adapts as long-lived sockets accumulate. Write down which algorithm gave a more even distribution and why.

Experiment B, kill one app instance under load. While k6 is running, stop or kill app-2. Expect its WebSocket clients to disconnect and reconnect through the balancer to app-1 or app-3, with jittered delays. Messages sent during the gap must either be stored before the kill or remain in the sender outbox and succeed on retry. Assert that every message id sent exists exactly once in Postgres or is still pending in a client outbox. Record reconnect time and error rate during the event.

Experiment C, kill the instance holding a WebSocket while a message is in flight. This isolates the layer that saved the message. If the send was an HTTP request that had committed, the row is safe and the ack is retried. If the send was going over the direct WebRTC channel, the channel closes and the connection manager falls back to the server path. The mailbox and dedupe are what turn the failure into a delay rather than a loss.

Experiment D, two users on different instances. Connect Alice to app-1 and Bob to app-2, either by luck or by opening sockets and checking which instance logs them. Send a message, and confirm Bob receives it in near real time through Redis pub/sub. Then stop Redis for a few seconds and repeat. The message should still be stored, and Bob should receive it when Redis returns and the catch-up runs, or when his periodic fetch runs. This experiment is the direct proof that the doorbell is not the locker.

Experiment E, reconnect storm. Run many WebSocket clients, restart the server tier or the balancer, and watch reconnect traffic. First with no jitter and a fixed reconnect delay, then with exponential backoff and jitter. Compare connection attempts per second on the servers and the time until all clients are back. This is the experiment that makes jitter click.

Write each experiment up with a few lines: setup, what you measured, what surprised you, and what you would change. That is the design lab's evidence.

## 7. Failure scenarios at rung 2

| Component fails | What users see | What protects the data | What you should notice |
| --- | --- | --- | --- |
| One app instance | Sockets on it drop, clients reconnect with jitter; brief delay | Outbox retries; Postgres rows; dedupe | Reconnect burst size, drain behavior if intentional |
| Redis | Presence stale, realtime push pauses; sends and acks still work | Mailbox plus catch-up fetch and periodic poll | Whether any feature crashes on Redis errors |
| Load balancer | Total outage; no client can reach any app server | Nothing at this tier; LB is a SPOF | Time to restore; plan for redundant LBs |
| Postgres primary | Sends and acks fail; clients retry with backoff | Outbox on clients; failover or restore in M7 and M8 | Error responses should be 503, not silent hangs |
| Network between LB and apps | Partial errors, health checks flap | Client retries; health checks stop routing to unreachable backends | Thresholds too aggressive can eject healthy servers |
| Client loses network | Message stays queued | Outbox plus retry | UI honesty about state |

The Redis row deserves emphasis. "Redis is down" is not an outage of the messenger. It is an outage of immediacy and presence. Sends still land in Postgres, acks still update state, and delivery happens on the next catch-up. If your code throws 500 on a failed publish or blocks the ack flow on Redis being available, fix that before adding more infrastructure.

## 8. Sizing the tier on paper

For the design lab, work the numbers for two scales and name the weakest component in each.

At 10,000 concurrent connections and 1,000 messages per second, with a few KB of memory per connection and roughly 50 KB per connection including runtime overhead, connection memory is about 500 MB, spread across two or three app instances. The HTTP send path writes 1,000 rows plus acks per second to Postgres, which one primary handles comfortably. Redis handles 1,000 publishes plus heartbeats, easy. One load balancer is fine until availability matters. The likely first limits are Postgres connection count and the single balancer, not CPU.

At 1,000,000 concurrent connections and the large-size estimate from M0, the picture changes. A million sockets at 50 KB each is 50 GB of connection state before anything else, so you need a fleet of app servers with connection limits and enough file descriptors per process. A million presence keys and 33,000 heartbeat refreshes per second are a real Redis workload. Peak user messages around 14,000 per second, times the control message multiplier, is a database that needs replicas, partitioning, and probably several nodes. The load balancer layer needs multiple balancers and possibly connection limits per instance. Every number here is an estimate with assumptions; write yours down and show which resource runs out first.

## Common mistakes

- Storing presence or signaling state in process memory and expecting it to work behind a load balancer.
- Treating Redis pub/sub as a durable queue. If Redis is the only place a notification exists, a restart loses it.
- Publishing to Redis before the Postgres transaction commits, so the recipient is woken for a message that does not exist.
- Marking all instances unready when Redis blips, turning an optional dependency into a total outage.
- Forgetting to re-subscribe and catch up after a Redis reconnect.
- Setting load balancer idle timeouts shorter than the WebSocket heartbeat interval.
- Shutting down with default grace periods that kill clients before they receive a close frame.
- Reporting only average latency from a load test and missing a p99 that is ten times worse.
- Adding Redis, Postgres, and a load balancer without first proving where the single server actually hurts. Measure the bottleneck before and after each change.

## Check yourself

Tick each item when you can explain it without notes.

- [ ] I can explain why a stateless HTTP tier scales behind a load balancer while WebSockets need extra care.
- [ ] I can choose between round robin and least connections for this workload and defend the choice.
- [ ] I can trace a message from Alice on app-1 to Bob on app-2 through Postgres and Redis, step by step.
- [ ] I can explain why Redis pub/sub is a doorbell and not a mailbox, and what recovers a missed wake-up.
- [ ] I can describe graceful shutdown for a WebSocket instance and what the load balancer does during it.
- [ ] I can name the metrics I would record in a load test and why p99 and error rate matter more than averages.
- [ ] I can explain the result of killing one app instance under load and why no message is lost.

### Answer guide

1. Stateless HTTP handlers keep no request-specific state between calls, so any instance can serve any request. A WebSocket is pinned to the process holding the socket, and any state kept only in that process, like presence or subscriptions, is invisible to the other instances. Those facts move to Redis and Postgres, and the local map holds only the socket itself.
2. Least connections fits better for WebSockets because each connection is long-lived and clients connect at different times. Round robin is fine for short HTTP requests. With least connections, new sockets go to the instance with the fewest open connections; watch per-instance load because connection count is not the same as traffic.
3. Send lands through the LB on any instance. That instance authenticates Alice, inserts the message in Postgres and gets `server_seq` in one transaction, returns the ack, then publishes a pending event on Bob's Redis channel. The instance subscribed to Bob's channel receives it and pushes to Bob's socket. Bob saves locally and acks through the LB, which updates Postgres. A Redis event on Alice's channel updates her tick; if any wake-up is lost, a fetch recovers the truth.
4. Pub/sub delivers only to current subscribers and stores nothing. The message row in Postgres is durable and is fetched on reconnect. A periodic pending fetch catches wake-ups lost while a socket stayed open. Redis restart or missed publish only delays delivery, it does not lose the message.
5. The instance marks itself not ready, so the balancer stops routing new connections. It closes WebSocket clients with a reconnectable close, lets in-flight HTTP requests finish, waits for the drain window, then closes Redis and Postgres and exits. Clients reconnect with jitter to healthy instances and retry unacked messages from their outboxes.
6. Record throughput, p50/p95/p99 latency for sends, acks, and delivery, error rate, CPU, memory, event loop lag, database connections, and queue or outbox backlog. Averages hide slow tails; p99 shows what the slowest users feel, and error rate shows when the system has started failing rather than just slowing.
7. Sockets on the dead instance close and clients reconnect to survivors. Any message already committed is safe in Postgres. Any message not yet acknowledged stays in the sender's outbox and is retried with the same id. Duplicates that result from ambiguous outcomes are removed by dedupe. Presence keys for the dead instance expire.

When these make sense, return to the course and start the M6 build tasks and experiments.
