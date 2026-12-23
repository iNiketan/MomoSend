# M2 lesson: Direct P2P and the server's role

M2 adds a second route: when both peers are online, their Android apps open a direct WebRTC data channel (`react-native-webrtc`) and messages skip your server. The server does not disappear. It becomes the introduction service and the safety net.

![Two home networks behind NAT routers, with STUN for address discovery and TURN for relay when direct fails](figures/m2-nat.svg)

::: key
**P2P is an optimization. The mailbox is the guarantee.** Direct delivery saves server bandwidth and latency when it works. When it fails, the same message falls back to the server.
:::

## 1. Why peers cannot simply connect

Home routers use NAT and drop unsolicited inbound packets. Two devices usually do not know each other's public address, and even if they did, the routers may block the first packet.

::: cards
STUN | Tells a device its public address and port as seen from outside
TURN | A relay that forwards every packet when direct fails; costs bandwidth
ICE | The WebRTC framework that gathers candidates and tests pairs until one works
:::

| NAT behavior | What it allows |
| --- | --- |
| Full cone | Any outside sender can reach an opened port |
| Address-restricted | Only addresses the internal host contacted first |
| Port-restricted | Only the exact outside address and port contacted |
| Symmetric | A new public port per destination; hole punching often fails |

## 2. Signaling: the server introduces peers

WebRTC does not define how peers exchange connection details. You build that on the WebSocket from M1.

![Sequence: Alice and Bob register, exchange offer, answer and ICE candidates through the server, then messages go direct](figures/m2-signaling-flow.svg)

::: cards
Offer and answer | SDP blobs describing what each side wants to send, plus security fingerprints
ICE candidates | Possible network paths: local, public via STUN, or relay via TURN; they trickle in
Glare rule | If both start at once, the smaller device id offers, or ignore the losing offer
Still trust the server | DTLS protects the wire, but the signaling server exchanged the fingerprints; M4 fixes identity
:::

## 3. One send path, two routes

Put every transport decision in one place: the client connection manager. Chat code calls `send(envelope)` and never thinks about WebRTC.

![Fallback flow: try the direct channel, wait for a delivery ack, otherwise send the same message id through the server mailbox](figures/m2-fallback.svg)

| Trigger | What the manager does |
| --- | --- |
| Peer not registered | Send via server mailbox immediately |
| No direct channel within the connect timeout | Abandon the attempt, send via server |
| ICE failed or disconnected | Close the peer connection, send via server |
| Direct ack late or channel closed mid-session | Also send the same id via server; keep retrying until acked |

::: key
**Persist first, and reuse the same id on both routes.** A late direct copy plus a server copy is harmless: Bob dedupes by id and re-acks every copy. That is why M1 and M3 come before this feature.
:::

::: cards
Direct is open, then Bob puts the phone to sleep | No ack; timeout triggers the server fallback
Server goes down while a direct channel is open | Direct messages keep flowing; new connections and offline delivery stop
Keep channels open | Close idle channels after a timeout so devices can sleep
:::

## 4. What P2P saves and what it costs

::: cards
Saves | Server bandwidth and storage for messages between online peers; sometimes lower latency
Costs | NAT failures, connection setup time, two transports, two ack paths, mobile devices that suspend mid-handshake
Still relayed | With strict NAT or firewalls, some share of connections ends up through TURN; P2P reduces server load, not eliminates it
:::

::: try
**Look at the path.** Log the selected candidate pair types from `RTCPeerConnection.getStats()` when the Android data channel opens. They tell you whether traffic goes direct or relayed. Then run coturn and force a relay to compare.
:::

::: lab
**Design lab.** Suppose 30 percent of 10,000 concurrent users need TURN, and each sends one 1 KB message every 10 seconds plus receipts. That is about 1,000 messages/s, 300 relayed. Every relayed message crosses TURN twice, so roughly 600 KB/s before overhead and control messages. Write down your assumptions and what changes for voice or video.
:::

::: warn
**Common mistakes.** Calling a direct channel "sent" before an ack. Forgetting the fallback when the channel is open but the peer stops acking. Assuming signaling sockets and data channels die together. Forgetting that WebRTC does not yet verify device identity against a malicious signaling server. Not testing simultaneous send.
:::

## Check yourself

- [ ] I can explain why two devices behind NAT usually cannot connect without signaling, STUN, and sometimes TURN.
- [ ] I can describe what the server does during signaling and what it stops doing once the data channel opens.
- [ ] I can name the fallback triggers in the connection manager and what happens to the message in each case.
- [ ] I can explain why sending the same message over both direct and server paths is safe.
- [ ] I can say what still works and what breaks when the server goes down while a direct channel is already open.
- [ ] I can explain why WebRTC's built-in encryption does not yet protect against a malicious signaling server.

::: answer
1. NAT hides private devices and drops unsolicited inbound packets. Signaling exchanges connection descriptions, STUN reveals public addresses, hole punching opens mappings when NATs allow it, and TURN relays when they do not.
2. The server forwards offer, answer, and ICE candidates by device id. Once the channel opens, messages travel peer to peer and bypass the server. The server remains for new connections and fallback delivery.
3. No registered peer, connect timeout, ICE failure, no ack, or a channel close all lead to the mailbox with the same message id. The outbox keeps retrying until a delivery ack arrives.
4. Both copies share the id; the receiver's inbox is keyed by id and re-acks each copy, and the server also dedupes. The second copy is ignored.
5. Existing direct channels keep working because they no longer need the signaling socket. New direct connections and all mailbox activity stop until the server returns.
6. DTLS fingerprints were exchanged through the signaling server, so a malicious server could substitute them and sit in the middle. M4's device identity keys and safety numbers close that gap.
:::
