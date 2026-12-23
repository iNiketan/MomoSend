# M9 lesson: Stretch frontiers

After M8 you have a real 1:1 messenger: direct P2P, durable mailbox, receipts, E2EE, presence, a load-balanced realtime tier, and production habits. M9 is a map of what could come next. Pick one frontier and turn it into its own module.

![Map of frontiers around MomoSend after M8: more people, more bytes, more places, more reach](figures/m9-frontiers-map.svg)

::: key
**Keep the M0 to M8 promises alive.** A new feature that quietly breaks idempotency, ordering, or E2EE has broken the most valuable thing you built.
:::

## How to turn a frontier into a module

::: flow
1. Requirements | What user problem, and which existing guarantees must stay true
2. Design lab | Estimate or failure exercise at a larger scale than your laptop
3. Smallest build | Thinnest slice that shows the core mechanism, even between two test devices
4. Teach-back | Two or three questions you can answer without notes
:::

## What gets harder in each frontier

::: cards
Group chats | Fan-out grows with members; membership changes need order; many senders need ordering and group keys
Encrypted attachments | Large files leave the JSON envelope; encrypt file with a key, store ciphertext in blobs, put key only inside the E2EE message
Push notifications | FCM is a third party; generic wake-up protects content, rich previews leak metadata
Multiple devices | Account identity above devices; per-device keys; sender copies; history sync; device revocation
Voice and video calls | Opus/VP8 over WebRTC; camera and mic permissions, audio routing, and far heavier TURN load
TURN at scale | Relay bandwidth costs real money; short-lived credentials; UDP, TCP, and TLS on 443
Federation | Server-to-server trust, remote key lookup, offline forwarding between servers, cross-domain abuse
Geo distribution | Home region per user, residency law, partitions, conflict resolution with CRDTs or worse
Kubernetes | Earn it after manual deploys hurt; map Deployment, Service, Ingress, HPA to what you built
:::

## Groups and multi-device fan-out

::: cards
Pairwise fan-out | Encrypt once per recipient device; simple and works with your M4 keys; cost grows with members × devices
Sender keys | Each member distributes one group key pairwise, then encrypts each message once
MLS | Modern group key agreement with formal membership and forward secrecy; advanced
Hot conversation | One big group concentrates writes on one shard; the M7 hot partition problem in real life
Three devices each | One message needs encryption for every recipient device plus the sender's own other devices
:::

::: lab
**Group lab.** Estimate delivery work for a 100-member group sending 1,000 messages a day, pairwise versus one group key. Then add a new member and explain how they get the key without reading messages you want to hide from them.
:::

## Encrypted attachments

![Attachment flow: upload ciphertext to a blob store, send the key only inside the E2EE message, recipient fetches and decrypts](figures/m9-attachment-flow.svg)

::: cards
Upload | Encrypt the file on the device with a random key; upload ciphertext and get a blob id
Message | Normal E2EE body carries blob id, key, file name, size, and type
Download | Recipient reads the message, fetches ciphertext, decrypts locally
Server limits | Cannot make thumbnails, transcode, or scan content; thumbnails are client-side
Orphan cleanup | Blobs whose message never arrives need a TTL or garbage collection
:::

## Push, calls, TURN, federation, geo

::: cards
Push wake-up choices | Generic wake-up: best privacy, client fetches and decrypts. Sender name: leaks metadata. Full preview: conflicts with E2EE. Providers are untrusted infrastructure
TURN credential safety | Issue short-lived HMAC credentials from the app server so strangers cannot use your relay as an open proxy
TURN math | Every relayed byte crosses twice; voice and video multiply bytes per second by orders of magnitude over text
Android background reality | Doze and background limits suspend sockets; delivery may wait for an FCM push or the user opening the app
Federation | User ids like `alice@server`; TLS and DNS between servers; retries and bounce notices; E2EE still only ciphertext
Two regions | Users connect nearby, mailboxes have a home region; residency law can conflict with global backups; partitions get worse
:::

::: lab
**Pick-one lab.** If you want stronger crypto, take the double ratchet or MLS. If you want distributed data, take multi-device history sync or federation. If you want operations, take TURN at scale or two regions. If you want product work, take attachments or groups. Write requirements, a lab, a thin build, and a teach-back for your choice.
:::

::: warn
**Common mistakes.** Starting three frontiers at once. Building the feature before writing which existing guarantees it must preserve. Skipping the scale estimate because it is "just an extra feature". Leaving the M0 to M8 test suite unrun while refactoring shared code.
:::

## Check yourself

- [ ] I can explain why group chats make fan-out, membership, and key management harder than 1:1 chat.
- [ ] I can describe the encrypted attachment flow and why the server cannot create previews.
- [ ] I can compare push notification payload options for privacy and usefulness.
- [ ] I can explain why multiple devices per account increase encryption fan-out.
- [ ] I can name the tradeoffs of running TURN, federating with another server, or writing in two regions.
- [ ] I can describe how I would scope one frontier into a module with requirements, a lab, a build, and a teach-back.

::: answer
1. One message must reach many recipients, so storage and delivery multiply unless group keys share work. Membership changes need an agreed order and key distribution. Many senders complicate ordering and create hot conversations.
2. Encrypt the file with a random key on the device, upload ciphertext, and put the key and blob id inside the E2EE message. The recipient downloads and decrypts. The server only holds ciphertext, so it cannot inspect content.
3. Generic wake-up keeps content private and the client fetches. Sender name leaks metadata to the provider. A full preview is useful but conflicts with E2EE unless encrypted for the device. Push providers are third parties.
4. A message is encrypted separately for each recipient device and for the sender's other devices, so encryptions grow with device count. Revocation means other devices must stop using the removed key.
5. TURN costs bandwidth and needs credentials and firewall rules. Federation adds inter-server trust, store-and-forward, and abuse handling. Multi-region adds residency, latency, and consistency tradeoffs during partitions.
6. Write requirements that preserve M0 to M8 guarantees, a larger-scale design lab, the thinnest end-to-end slice, and two or three questions you can answer without notes.
:::

You have reached the end of the written course. Go back to the course page and start the next unchecked build task. The lessons get updated as questions come up while building.
