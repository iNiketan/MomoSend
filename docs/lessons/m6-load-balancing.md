# M6 lesson: Load balancing and the realtime tier

This is the heart of the system design part of the course. One server becomes several app servers behind a load balancer, shared state moves to Postgres and Redis, and a kill test proves messages still are not lost when an instance dies.

![Scaled architecture: clients, load balancer, three app servers, shared Postgres and Redis, and app-local socket maps](figures/m6-scale-arch.svg)

::: key
**Postgres is the parcel locker. Redis is the doorbell. Sockets live on one app instance.** The mailbox holds the truth; Redis only wakes up the instance holding the recipient's socket.
:::

## 1. Why one server runs out

::: cards
Connection memory | Every WebSocket holds buffers and objects; thousands are fine, millions are not
One writer | SQLite allows one writer at a time; concurrent ack writes queue up
State cannot move | Signaling and presence maps live inside one process; a second server cannot see them
Single point of failure | The process or machine dies and everyone is offline
:::

Scaling horizontally needs most state to live where every instance can reach it. HTTP handlers that read and write Postgres are stateless. WebSockets are stateful: the socket lives in one process, so only the shared facts move out.

## 2. The load balancer in front

Clients know one address: the load balancer. It forwards HTTP and WebSocket traffic to healthy app instances.

::: cards
Layer 4 | Routes TCP/UDP by address and port; fast but blind to paths, headers, cookies, upgrades
Layer 7 | Understands HTTP and WebSocket upgrades, health endpoints, cookies; use HAProxy or Caddy here
Health checks | `/ready` fails while starting or draining; the balancer stops sending new traffic
Readiness caution | Do not fail readiness just because Redis blipped; Redis is optional, Postgres is core
Sticky sessions | Avoid them: keep shared state in Redis and Postgres so any instance can serve any request
LB is a SPOF | One balancer is one more single point of failure; options are paired LBs, DNS, or a managed LB
:::

| Algorithm | Best for | Watch out for |
| --- | --- | --- |
| Round robin | Short, similar HTTP requests | Slow requests or long-lived sockets pile up |
| Least connections | Mixed durations and WebSockets | Busy sockets and idle sockets look alike |
| Weighted round robin | Different machine sizes | Weights ignore real-time load |
| IP hash | Weak affinity without shared state | Clients behind one NAT share a backend |
| Consistent hashing | Stable placement of users or data | Hot keys still concentrate |

::: cards
WebSocket lifetime | Upgraded connection stays on one backend; distribution happens at connect time
Proxy timeouts | Idle timeout must exceed heartbeat interval; e.g. tunnel timeout 1h with 25s pings
Reconnect | Client may land on a different backend; it re-registers presence and subscriptions every connect
Draining | On deploy, stop new connections, tell clients to reconnect, let in-flight work finish
:::

HAProxy's shape for this stack:

```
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

## 3. Shared state: the fan-out path

![Redis pub/sub is a doorbell and Postgres is a parcel locker that holds messages until fetched](figures/m6-doorbell.svg)

Watch Alice on app-1 send to Bob on app-2. The send may land on any instance; the ack may land on another.

![Fan-out sequence: POST to app-1, Postgres commit, Redis publish, wake-up to app-2, push to Bob, ack back to Postgres](figures/m6-fanout.svg)

::: cards
Postgres | Source of truth: devices, messages, receipts; shared by every instance
Redis presence | `SET presence:<device> <instance> EX 60`; heartbeats refresh TTL; dead keys expire
Redis pub/sub | Channel per device, e.g. `notify:bob`; each instance subscribes for its local sockets
App-local map | `deviceId → WebSocket`; only this process can push to its own sockets
Missing the ring | Pub/sub drops events for offline subscribers; reconnect fetch and a slow periodic poll recover them
:::

::: flow
1. Connect | Authenticate socket, add to local map, subscribe to `notify:<device>`, set presence key
2. Send | Any instance commits the row to Postgres and returns 201
3. Ring | That instance publishes a small event to the recipient channel, only after commit
4. Push | The instance holding Bob's socket receives it and pushes a notice
5. Ack | Bob saves, acks through the LB; Postgres updates; an event wakes Alice's socket
:::

On disconnect, the instance removes the socket from its local map, unsubscribes when no local socket remains for that device, and deletes the presence key it owns.

::: key
**Redis only makes delivery fast.** If a wake-up is lost while Bob stays connected, his next pending fetch from Postgres finds the message. Never let a failed Redis publish turn a successful send into a 500.
:::

## 4. Postgres and connection pools

::: flow
1. Keep the schema | Same devices and messages tables, now in Postgres
2. Allocate sequence | Use an identity column or sequence and `RETURNING` inside the insert
3. Stay idempotent | `ON CONFLICT (id) DO NOTHING`, then select and return the row
4. Pool per instance | A modest pool per app server; release connections before slow work
5. Run old tests | M1 and M3 suites must pass against Postgres unchanged
:::

::: warn
**Pool math.** Postgres creates a process per connection and defaults to about 100 connections. Three instances × pool of 10 = 30, fine. Twenty instances × pool of 20 = 400, refused. Add PgBouncer only when many instances need multiplexing.
:::

## 5. Graceful shutdown and rolling restarts

::: flow
1. SIGTERM | Mark `shuttingDown`; `/ready` returns 503 so the LB stops new traffic
2. Tell sockets | Close WebSockets with a restart code so clients reconnect elsewhere
3. Drain | Wait out the balancer's drain window; let in-flight HTTP requests finish
4. Close | Unsubscribe, delete owned presence keys, close Redis and the Postgres pool
5. Exit | Give Docker a 20 to 30s stop grace period so none of this is cut short
:::

::: cards
Rolling deploy | Restart one instance at a time; wait until it is ready before touching the next
Unplanned crash | Sockets drop abruptly; clients reconnect with jitter; presence keys expire by TTL
Why safe | Outbox and mailbox live on clients and in Postgres, not in the dead process
:::

## 6. Load testing and the five experiments

![Load test chart: p99 latency climbs while p50 still looks fine, until the saturation knee](figures/m6-loadtest.svg)

::: cards
Measure | Throughput, p50/p95/p99 for send/ack/delivery, error rate, CPU, memory, event-loop lag, DB connections, outbox age
Realistic mix | Many idle and active WebSockets, sends, fetches, acks, occasional reconnects
Method | Ramp until latency or errors rise faster than throughput; that knee is practical capacity
Correctness | Every message id either exists once in Postgres and the inbox or is still pending in an outbox
:::

```js
// k6 shape: ramp virtual users, hold, ramp down, fail on errors or slow p99
export const options = {
  stages: [{ duration: "30s", target: 100 }, { duration: "2m", target: 100 }, { duration: "30s", target: 0 }],
  thresholds: { http_req_failed: ["rate<0.01"], http_req_duration: ["p(99)<300"] },
};
```

| Experiment | What to observe |
| --- | --- |
| A · round robin vs least connections | Per-instance load under mixed short HTTP and long WebSockets |
| B · kill an app instance under load | Reconnect time, error rate, zero lost message ids |
| C · kill the instance holding a socket mid-send | Which layer saved the message: Postgres commit or client outbox |
| D · two users on different instances, stop Redis | Message still stored; delivered on catch-up or periodic poll |
| E · restart all clients, with and without jitter | Connection attempts per second; how fast clients return |

## 7. Failure scenarios and sizing

| What fails | What users see | What protects the data |
| --- | --- | --- |
| One app instance | Sockets drop briefly, clients reconnect elsewhere | Outbox retries, Postgres rows, dedupe |
| Redis | Presence stale, push pauses; sends and acks still work | Mailbox, reconnect fetch, periodic poll |
| Load balancer | Total outage until it returns | Nothing at this tier; LB is a SPOF |
| Postgres primary | Sends and acks fail; clients queue and retry | Client outbox, backups, failover in M7/M8 |

::: cards
10k connections · 1k msg/s | ~500 MB connection state on 2 or 3 apps; one Postgres handles writes; Redis easy; LB is the weak spot
1M connections · ~14k msg/s peak | ~50 GB socket state across a fleet; 33k heartbeats/s in Redis; DB needs replicas, partitions, more nodes
Every number needs assumptions | Include runtime overhead and control messages; write them down
:::

::: lab
**Design lab.** Size the tier on paper for 10,000 connections at 1,000 msg/s and for 1,000,000 connections. Pick LB count, app pool size, Postgres sizing, Redis usage, and memory per connection. Then draw the failure sequence for one app instance dying, Redis restarting, and Postgres going read-only: user impact, data loss, detection, recovery.
:::

::: warn
**Common mistakes.** Keeping presence or subscriptions in process memory behind an LB. Treating Redis pub/sub as a queue. Publishing before the Postgres commit. Failing readiness when Redis blips. Forgetting to re-subscribe after a Redis reconnect. Proxy idle timeout shorter than the heartbeat. Shutdown grace period too short. Reporting only average latency from a load test.
:::

## Check yourself

- [ ] I can explain why a stateless HTTP tier scales behind a load balancer while WebSockets need extra care.
- [ ] I can choose between round robin and least connections for this workload and defend the choice.
- [ ] I can trace a message from Alice on app-1 to Bob on app-2 through Postgres and Redis, step by step.
- [ ] I can explain why Redis pub/sub is a doorbell and not a mailbox, and what recovers a missed wake-up.
- [ ] I can describe graceful shutdown for a WebSocket instance and what the load balancer does during it.
- [ ] I can name the metrics I would record in a load test and why p99 and error rate matter more than averages.
- [ ] I can explain the result of killing one app instance under load and why no message is lost.

::: answer
1. Stateless handlers keep no request state, so any instance serves any request. A WebSocket stays on the process holding it; presence and subscriptions move to Redis so other instances can reach it through pub/sub.
2. Least connections fits long-lived sockets better; round robin is fine for short HTTP requests. Connection count is not traffic, so watch per-instance load too.
3. The LB sends the POST to any instance. It commits the row and `server_seq` in Postgres, returns 201, then publishes a pending event on Bob's Redis channel. The instance subscribed to that channel pushes to Bob's socket. Bob saves and acks via the LB; Postgres updates; another event updates Alice.
4. Pub/sub delivers only to current subscribers and stores nothing. The row stays in Postgres and is fetched on reconnect or by a slow periodic poll. Losing a ring delays delivery, it does not lose the message.
5. `/ready` fails first so the balancer stops new traffic. The instance closes sockets with a reconnect hint, lets in-flight requests finish, waits the drain window, then closes Redis and Postgres and exits. Clients reconnect to survivors and retry unacked messages.
6. Throughput, p50/p95/p99, error rate, CPU, memory, event-loop lag, DB connections, outbox age. Averages hide slow tails; p99 shows what slow users feel and error rate shows when the system starts failing.
7. Sockets on the dead instance close; clients reconnect with jitter. Committed messages are already in Postgres. Unacked messages stay in sender outboxes and retry with the same id. Dedupe removes duplicates. Presence keys expire.
:::
