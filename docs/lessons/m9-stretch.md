# M9 lesson: Stretch frontiers

After M8 you have a working one-to-one messenger with a direct P2P path, a durable fallback mailbox, receipts, end-to-end encryption, presence, a load-balanced realtime tier, a scaled data story, and production habits. That is already more system than most learning projects ever reach.

M9 is a map, not a task list. Each frontier below could become its own module with the same rhythm as M0 through M8: concepts, build tasks, a design lab, and a teach-back. Pick one that teaches the thing you want to learn next. Do not start six at once.

## How to turn a frontier into a module

For any idea, write four things before coding:

1. Requirements. What user problem does it solve, and which M0 through M8 guarantees must stay true? For example, adding attachments must not break delivery dedupe or E2EE.
2. Design lab. An estimate or failure exercise on paper for a scale larger than your laptop.
3. Smallest build. The thinnest slice that demonstrates the core mechanism, even if it only works between two browser tabs.
4. Teach-back. The two or three questions you must be able to answer without notes.

Then add it as a new file in `docs/lessons/` and a new row in the course table.

## Group chats

A group chat looks like a small change from one-to-one. It changes membership, fan-out, ordering, and key management all at once.

What gets harder:

- Membership. Who is in the group, who can add or remove people, and what happens to messages sent before someone joined. Membership changes need an order, and every device must agree on it.
- Fan-out. One message from Alice must reach every member. The naive approach makes one envelope per recipient, so a 100-member group multiplies storage and delivery by 100. Server-side fan-out can write once and track per-member delivery cursors, at the cost of the server knowing the group structure and the message still being encrypted per member or per group key.
- Ordering. With many senders, per-sender sequences still work for each sender's stream. A single group-wide order needs a sequencer or a server-assigned sequence. Decide whether slight cross-sender disagreement is acceptable as it is in 1:1 chat.
- Encryption. Encrypting separately to each member's key is pairwise fan-out, simple but costly at scale. Sender keys let each member distribute a group key once to the others with pairwise encryption, then encrypt each message once. The modern standard for larger groups is MLS, which handles membership changes and forward secrecy formally. Both are advanced topics; pairwise fan-out is a fine first learning step.
- Hot conversations. A huge group concentrates writes on one conversation and one shard. This is the hot partition problem from M7 made real.

The design lab: estimate storage and delivery work for a 100-member group with 1,000 messages per day, with pairwise copies versus a shared group key. Add one member and describe how they get the group key without reading old messages you do not want them to have.

## Encrypted attachments

Text messages are small. Photos, voice notes, and files are large, and they should not travel inside the JSON envelope or sit in Postgres as base64.

The usual shape:

1. The sender encrypts the file on the device with a fresh random key.
2. The sender uploads the ciphertext blob to a blob store or a simple file endpoint on the server.
3. The sender sends a normal E2EE message whose body contains the blob id, decryption key, file name, size, and content type.
4. The recipient reads the message, fetches the ciphertext blob, decrypts locally, and saves or displays it.

Concepts to learn: chunked uploads and resumable transfers, content addressing by hash, range requests for large media, blob retention and orphan cleanup, bandwidth estimation, and the fact that the server cannot generate thumbnails or scan content it cannot read. Thumbnails and transcoding happen on the client. If each file uses a new random key, the server cannot deduplicate identical files by content hash unless you accept weaker privacy, which is a tradeoff worth understanding.

The design lab: if 10 percent of 100,000 users' 40 daily messages are 1 MB photos, how much blob storage and upload bandwidth per day is that, and where would you store it?

## Push notifications

Web push and mobile push wake a device when the app is not running. On the web, the browser's push service handles delivery. On mobile, Apple Push Notification service and Firebase Cloud Messaging do. Your server sends a small payload to the push service addressed to a device token.

Two questions matter for MomoSend:

- Wake-up or content? A generic "new message" wake-up tells the client to connect and fetch, which preserves E2EE and leaks only timing to the push provider. Including sender name or decrypted content in the push requires the server to know it, which conflicts with E2EE. Real messengers usually send a generic wake-up, or let the sender include an encrypted preview only the device can read, with metadata visible to the push service.
- Token lifecycle. Push tokens expire and rotate. The server stores a token per device, handles failures, and removes dead tokens. Rate and collapse notifications per conversation so a burst does not produce fifty buzzes.

The lab: write a table comparing three payload choices, generic wake-up, sender name only, and full preview, for privacy, battery, and usefulness. Push providers are third parties, so treat them as untrusted infrastructure.

## Multiple devices per account

MomoSend treats each install as one device with one identity. Real messengers let one person use a phone and a laptop under one account.

That introduces:

- An account identity above device identities, linked by a QR code or recovery key. Devices prove they belong to the same account.
- Per-device keys. A message from Alice must go to every device of Bob, and to Alice's other devices as sender copies, otherwise her laptop never shows what her phone sent. Fan-out grows with device count.
- History sync. A newly linked device needs old messages. Options include encrypted device-to-device transfer or an encrypted history backup on the server only the account's keys can open. Forward secrecy and history backups pull in opposite directions, a tradeoff worth studying.
- Device revocation. Removing a lost phone must stop new messages from being encrypted to its key, and other devices need to learn about the change.

The lab: for a conversation between two people with three devices each, count how many encryptions one message needs under pairwise fan-out. Then describe how you would revoke one device.

## Real mobile clients

The web client works in two browser profiles, which is ideal for learning. A real app brings platform constraints:

- Background limits. Mobile operating systems suspend apps and close sockets. A message may only arrive when a push wakes the app or the user opens it.
- Secure key storage. Private keys should live in the device keychain or keystore, not browser local storage, when the platform offers it.
- Packaging choices. A installable PWA is the smallest step, then a WebView wrapper such as Capacitor, then a native or React Native client. Each trades access to native APIs against more platform code.
- Battery, data, and reconnection. Heartbeat intervals, backoff, and push interact. Measure on a real device before trusting assumptions.

The lab: describe how delivery works when the app is closed, and which parts of your current protocol remain unchanged.

## TURN at scale

In M2 TURN was optional. In production it may carry a meaningful share of direct-path traffic. Running coturn or a hosted TURN service teaches:

- Relay fraction measurement and how network types affect it.
- Bandwidth cost: every relayed byte crosses the relay twice, and voice or video multiplies bytes per second by orders of magnitude compared with text.
- Ephemeral credentials. The app server issues short-lived TURN credentials, for example time-limited HMAC credentials from a shared secret, so random internet users cannot use your relay as an open proxy.
- Transport choices. UDP is preferred for latency. TCP and TLS on port 443 get through restrictive firewalls at higher overhead. Relay ports need to be opened on the firewall and load balanced carefully.

The lab: estimate TURN bandwidth for 10,000 concurrent users at 30 percent relay fraction for text, then again if one in ten has a five-minute voice call at 50 kbps each way. The second number is why voice and TURN capacity belong together.

## Federation

Federation lets MomoSend servers run by different people exchange messages, like email or Matrix. User ids gain a server part, such as `alice@momo.example`.

What you would learn:

- Server-to-server authentication using TLS, DNS records, and signed requests.
- Discovery of remote users and key directories across servers.
- Store-and-forward between servers when the recipient's server is temporarily down, with retries and bounce or failure notices.
- Abuse handling across administrative boundaries, which is one of the hardest parts of email's history.
- How E2EE survives federation: servers still just carry ciphertext and public keys; trust in remote key directories is no stronger than before.

Existing protocols such as XMPP and Matrix are worth reading as design references even if you build your own toy version. The lab: trace a message from Alice on server A to Bob on server B when B is offline for an hour, and mark where it is stored along the way.

## Geo distribution

One day the server is not in your room. Multiple regions bring latency and law into the design.

- Users connect to the nearest region, but their mailbox lives somewhere. A user's home region keeps writes simple; remote regions act as caches or read replicas.
- Data residency rules may require messages to stay in a country. That conflicts with global backups and replication.
- Active-active writes in several regions need conflict resolution. CRDTs handle counters and sets; "last writer wins" loses data in subtle ways. Message delivery and read state need careful ordering when replicas diverge.
- Clock assumptions and network partitions get worse. The CAP and PACELC tradeoffs from M7 become daily decisions.

The lab: sketch a two-region MomoSend where each user has a home region, and decide where a message between users in different regions is stored, how it is delivered, and what happens during a transatlantic partition.

## Kubernetes, when it earns its place

You may see Kubernetes in job descriptions and feel you should use it. For this project, Docker Compose teaches the same mental model with less machinery. Kubernetes becomes worth learning when you have many services, many instances, or a need for automated rescheduling and rollout that a single machine cannot provide.

If you do learn it, map it to what you already built: a Deployment is your app container with replicas; a Service is an internal load balancer; an Ingress is your edge proxy; ConfigMaps and Secrets hold configuration; HorizontalPodAutoscaler scales replicas on metrics; StatefulSets are for stateful systems like databases, which usually run better on managed services. Run one small service on a local cluster and watch a pod get killed and rescheduled before you move MomoSend there.

## Picking your next frontier

If you want stronger cryptography, pick MLS or the double ratchet from M4. If you want distributed data, pick multi-device history sync or federation. If you want operations, pick TURN at scale or a multi-region deployment. If you want product engineering, pick attachments or groups.

Whatever you choose, keep the M0 through M8 test suite passing. A new feature that quietly breaks idempotency or loses a message has broken the most valuable thing you built.

## Check yourself

- [ ] I can explain why group chats make fan-out, membership, and key management harder than 1:1 chat.
- [ ] I can describe the encrypted attachment flow and why the server cannot create previews.
- [ ] I can compare push notification payload options for privacy and usefulness.
- [ ] I can explain why multiple devices per account increase encryption fan-out.
- [ ] I can name the tradeoffs of running TURN, federating with another server, or writing in two regions.
- [ ] I can describe how I would scope one frontier into a module with requirements, a lab, a build, and a teach-back.

### Answer guide

1. One message must reach many recipients, so storage and delivery multiply unless you use group keys and smarter fan-out. Membership changes need an agreed order and key distribution. Many senders make ordering and hot conversations harder.
2. Encrypt the file with a random key on the device, upload ciphertext, and send the key and blob id inside an E2EE message. The recipient downloads and decrypts. The server holds only ciphertext, so it cannot inspect content to generate thumbnails or scan it.
3. Generic wake-up: best privacy, less useful preview, client fetches and decrypts. Sender name: leaks metadata to the push provider. Full preview: most useful, conflicts with E2EE unless encrypted for the device. All three make the push provider a third party in your trust model.
4. Every sent message must be encrypted separately for each recipient device plus the sender's other devices, so encryptions grow with device count. Revocation needs other devices to stop encrypting to the removed device.
5. TURN costs bandwidth and needs credentials and firewall planning. Federation adds server-to-server trust, offline forwarding, and abuse handling across domains. Multi-region adds residency, latency, and consistency tradeoffs under partitions.
6. Write requirements that preserve existing guarantees, a design lab at a larger scale, the smallest end-to-end slice that demonstrates the mechanism, and two or three questions you must answer without notes.

You have reached the end of the written course. Go back to the course page and start the next unchecked build task. The lessons will be updated as questions come up during building.
