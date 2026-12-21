# M2 lesson: Direct P2P and the server's role

In M1 every message went through your server. M2 adds the path that skips it: when Alice and Bob are both online, their browsers open a direct WebRTC data channel and send messages across it. The server stays, but it changes jobs. It becomes the introduction service and the safety net.

Read primer sections 3, 4, and 7 alongside this lesson.

## Why peers cannot simply connect to each other

If both devices were on the same wired LAN with no firewall, Alice could open a TCP connection straight to Bob's address. The real internet is less friendly.

Most devices sit behind NAT on a home router or mobile carrier network. They do not have a public address. The router keeps a table that maps an internal connection, such as `192.168.1.20:51234`, to a public address and port for a short time. Unsolicited traffic from the internet gets dropped because the router has no table entry for it.

Two problems follow:

- Alice does not know Bob's current public address and port.
- Even if she did, Bob's NAT may drop her packet unless Bob's device has already sent something to Alice's address.

There are several NAT behaviors, and they matter for how hard hole punching is:

| NAT behavior, simplified | What it allows |
| --- | --- |
| Full cone | Once one internal address opens a port, any outside sender can reach it |
| Address-restricted cone | An outside address can reach it if the internal host has sent to that address |
| Port-restricted cone | Same, but only to the exact outside address and port that was contacted |
| Symmetric | Every new destination gets a different public port, and only that destination can reply |

Hole punching is the trick that makes direct connections work often enough: both sides discover their public addresses, exchange them through a third party, and send packets at the same time. Alice's outbound packet opens her NAT entry toward Bob's public address, and Bob's outbound packet opens his toward Alice's. With friendly enough NATs, the packets get through. With symmetric NAT on both sides, or a firewall that blocks unknown UDP, they usually do not.

Three tools help WebRTC deal with this:

- STUN is a server that tells a device what its public address and port look like from the outside. It is cheap and stateless per request. Free and public STUN servers exist, and running one is not your job in this course.
- TURN is a relay server that forwards every packet between two peers when direct fails. It costs bandwidth and CPU because every byte goes in and out of it. You can run coturn on your local server as an optional M2 task.
- ICE is the framework inside WebRTC that gathers candidates and tests pairs until one works.

WebRTC handles the hard parts: candidate gathering, connectivity checks, encryption with DTLS, congestion control, and ordering. Your job is signaling, fallback, and deciding what to send when.

## The signaling channel

WebRTC deliberately does not define how two peers exchange connection information. That exchange is signaling, and you build it on the WebSocket the server already knows how to hold.

The pieces of a connection:

- An offer is an SDP blob describing what Alice wants to send: media or data channels, codecs, and security fingerprints.
- An answer is Bob's SDP reply accepting the session.
- ICE candidates are possible network paths. A candidate can be a local address, a public address discovered through STUN, or a TURN relay address. Candidates arrive a few at a time while gathering is still running, which is called trickle ICE.

A full flow looks like this:

```
Alice                    Server                    Bob
  |                        |                        |
  |-- WS: register ------->|                        |
  |                        |<------- WS: register --|
  |-- WS: offer(to Bob) -->|                        |
  |                        |-- WS: offer(from A) -->|  create RTCPeerConnection,
  |                        |                        |  set remote description
  |                        |<-- WS: answer ----------|  create answer
  |<-- WS: answer ---------|                        |
  |-- WS: ice candidate -->|-- WS: ice candidate -->|
  |<-- WS: ice candidate --|<-- WS: ice candidate ---|
  |                        |                        |
  |======== direct DTLS + data channel ============>|
```

Notice what the server did. It forwarded a handful of small text messages by device id, and then it stepped out of the data path. Once the data channel opens, Alice and Bob exchange envelopes directly.

Design the signaling messages explicitly, for example:

| Message | Purpose |
| --- | --- |
| `signal.register` | Tell the server this device's socket is online now |
| `signal.offer` | Deliver an offer to a target device id |
| `signal.answer` | Deliver an answer back |
| `signal.ice` | Deliver one ICE candidate |
| `signal.bye` | Tell the peer the channel is closing so it can clean up timers |

The signaling WebSocket is also the natural place for presence in M5, so keep that in mind when shaping its events.

### Glare and roles

If both Alice and Bob try to start a connection to each other at the same moment, both create offers and both get confused, a situation called glare. Pick a simple rule for v1: only the device with the lexicographically smaller device id creates the offer when both are online, or the sender initiates and ignores an incoming offer from the peer it is already calling. Whichever rule you pick, write it down and test the simultaneous-send case. A one-line tiebreak prevents an afternoon of debugging.

### Security is not finished here

WebRTC encrypts the data channel with DTLS, so nobody on the network path can read it. But the DTLS fingerprints were exchanged through your signaling server. A malicious signaling server could substitute fingerprints and sit in the middle by pairing Alice with one connection and Bob with another. WebRTC protects against eavesdroppers on the wire, not against the service that introduced the peers.

M4 fixes that at the message layer with device identity keys verified by safety numbers. For M2, note the limit honestly in `docs/architecture.md`.

## The client connection manager

The most important design decision in M2 is to have one place that decides how a message leaves the device. Call it the connection manager. UI code and chat logic call `send(envelope)` on it and never think about WebRTC.

Its state for one peer can be simple:

- idle: no connection attempt in progress.
- connecting: signaling sent, waiting for the data channel to open.
- direct: data channel is open and healthy.
- server: direct is unavailable or unhealthy, so sends go through the mailbox.

When `send(envelope)` is called:

1. Save the envelope to the outbox first. Nothing leaves the device before it exists on disk.
2. If a direct channel is open and healthy, try sending it over the channel and start a delivery ack timer.
3. If there is no channel and the peer might be online, start a connection attempt and wait a short time, a few seconds at most.
4. If the channel opens and the peer acks before the timer, mark the outbox entry delivered.
5. If the attempt fails, times out, or the channel closes, send the same envelope with the same id through the server mailbox.
6. Keep retrying and waiting for acks as in M1. The message leaves the outbox only when a delivery ack arrives, not when the transport says "sent".

Step 5 is a small lie in the usual case and a lifesaver in the bad case. Sending through the server after a failed direct attempt may create a duplicate if the direct copy actually arrived. M1 already made duplicates harmless: Bob dedupes by id and re-acks every copy. That is why reliability work and idempotency were placed before this feature.

### Fallback triggers

| Situation | What the manager does |
| --- | --- |
| Peer is not registered on the signaling server | Send via server mailbox immediately |
| Peer is registered, no data channel within the connect timeout | Abandon the attempt, send via server mailbox |
| ICE fails or stays `disconnected` or `failed` | Close the peer connection, send via server mailbox |
| Data channel open, but no delivery ack within the ack timeout | Keep waiting for the direct ack, and also send via server mailbox |
| Data channel closes mid-session | Switch state to server, resend any unacked messages via mailbox |
| Server itself is unreachable | Existing direct channels keep working. No new connections and no offline delivery until it returns |

The last row is worth dwelling on. Once ICE has finished, the data channel is peer to peer and does not need the signaling WebSocket. If the server goes down, two peers who already have an open channel can keep exchanging messages. They cannot establish new channels or recover offline messages. That is graceful degradation, and it is worth demonstrating in the lab.

The "keep waiting and also send via server" rule is a deliberate belt-and-braces choice. It costs a duplicate envelope in the rare lost-ack case and removes a whole class of stuck-message bugs. You can tune the timers after measuring, but start simple.

### When does the connection close?

Keep a direct channel open while the chat is active or the app is in the foreground. Close it after a period with no traffic and no typing, or when the page is hidden for a while, so mobile devices can sleep and so idle connections do not pile up on peers and TURN servers. When the user sends again, reconnect through signaling. This is a product choice, not a protocol requirement. Write down the idle timeout you choose.

Also set a maximum time for `connecting` so the UI does not show a spinner forever. After the timeout the message goes through the server, and the UI can still say "delivered" without telling the user which path it took.

## What P2P saves and what it costs

Direct delivery saves the server from storing and forwarding bytes between two online devices. It can also lower latency because the path is shorter, and it means the server never sees message content even before M4 if the message never touches the mailbox. In a future with attachments or calls, those savings grow.

It costs complexity. You now have two transports, two kinds of acknowledgements, connection setup time, NAT failures, and mobile devices that suspend in the middle of a handshake. You still need the mailbox for every message that fails. In real products, a large share of connections may end up relayed through TURN, so P2P removes some server load rather than all of it.

A good engineering posture is: P2P is an optimization for delivery latency and server bandwidth. The mailbox is the guarantee.

## Signaling and the server's connection state

On a single server in M2, the signaling registry is a plain map in memory:

```
Map<deviceId, WebSocket>
```

When a device registers its WebSocket, store the mapping. When the socket closes, remove the mapping if it still points to that socket. When forwarding an offer to Bob, look up his socket and send; if no socket exists, tell Alice the peer is offline so her manager goes straight to the server path.

This map is stateful and tied to one process. Remember it in M5 and M6: behind a load balancer, Alice's offer may land on app-1 while Bob's socket lives on app-2. That is exactly the problem Redis pub/sub solves in M6. For now a map is enough and easy to debug.

## Measuring direct versus relayed

You will want to know how often traffic actually goes direct.

In Chrome, open `chrome://webrtc-internals` while connected and look at the selected candidate pair. Its local and remote candidate types tell you whether traffic is using host, server-reflexive, or relay candidates. In Firefox the equivalent is `about:webrtc`.

Log one line when a channel opens: peer id, time to open, selected candidate pair types. Do not log candidate IP addresses in production, because they are personal network information.

For the design lab, take pessimistic numbers. If 30 percent of 10,000 concurrent users need TURN, and each sends one 1 KB message every 10 seconds plus receipts, that is about 1,000 user messages per second, 300 of them relayed. Each relayed message crosses TURN twice, once in and once out, so about 600 KB per second before protocol overhead and control messages. At this toy scale that is nothing. At millions of users, or with voice and video, relay bandwidth becomes a real cost line. Write down your assumptions and the result.

## Debugging checklist

When a direct channel will not open, check in this order:

1. Are both devices registered in the signaling map? Log the map size and lookups.
2. Did the offer reach the peer and did an answer come back? Log each signaling message type and id, not its full SDP.
3. Did both sides call `setRemoteDescription` before adding candidates that arrived early? Queue early candidates until the remote description is set.
4. Did ICE gathering complete? Look at candidate types in the browser's internals page.
5. Is one side waiting for the other to create a data channel? Agree in advance who creates it. With negotiated channels, both sides can create it; without negotiation, the offerer creates it and the answerer listens for `ondatachannel`.
6. Did ICE go to `failed` or stay `disconnected`? That is the cue to fall back and, if curious, to try TURN.
7. Did the channel open but messages stall? Check your ack timer and whether the channel's `bufferedAmount` is draining.

Add one timeout log at each fallback decision so you can see which trigger fired. This is the first place where debugging needs logs more than a debugger.

## Check yourself

Tick each item when you can explain it without notes.

- [ ] I can explain why two devices behind NAT usually cannot connect without signaling, STUN, and sometimes TURN.
- [ ] I can describe what the server does during signaling and what it stops doing once the data channel opens.
- [ ] I can name the fallback triggers in the connection manager and what happens to the message in each case.
- [ ] I can explain why sending the same message over both direct and server paths is safe.
- [ ] I can say what still works and what breaks when the server goes down while a direct channel is already open.
- [ ] I can explain why WebRTC's built-in encryption does not yet protect against a malicious signaling server.

### Answer guide

1. Devices behind NAT do not have a public, reachable address, and NATs drop unsolicited inbound packets. Signaling lets them exchange connection descriptions, STUN discovers public addresses, and hole punching opens NAT mappings when the NAT types allow it. Symmetric NAT or strict firewalls often require TURN relaying.
2. During signaling the server forwards offer, answer, and ICE candidates between devices by id. Once connected, messages travel over the direct data channel and bypass the server. The server remains for new connections, presence, and fallback delivery.
3. No registered peer, connect timeout, ICE failure, lost delivery ack, or channel close all lead to the server mailbox path with the same message id. The outbox keeps the message until a delivery ack arrives.
4. Both copies share the same message id. The recipient has already stored messages keyed by id in M1, so the second copy is ignored, and the recipient re-acks every copy so the sender can clear its outbox.
5. Existing data channels keep working because their connection is already established and only the signaling WebSocket was lost. New direct connections and mailbox sends or fetches stop until the server returns.
6. WebRTC DTLS fingerprints were exchanged through the signaling server. A malicious server could substitute fingerprints and place itself in the middle. Binding messages to device identity keys verified out of band, which M4 adds, closes that gap.

When these make sense, return to the course and start the M2 build tasks.
