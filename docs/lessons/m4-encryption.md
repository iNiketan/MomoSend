# M4 lesson: End-to-end encryption and trust

Until now the server could read every message. That was useful while debugging. M4 changes the trust model: message bodies are encrypted on the sender's device and decrypted only on the recipient's device. The server stores ciphertext it cannot read.

This is the lesson where it is most tempting to invent your own crypto. Do not. Use libsodium's high-level constructions, follow the flow below, and your job is to handle keys, nonces, identity verification, and metadata honestly.

Read primer sections 5 and 7 alongside this lesson.

## What end-to-end encryption protects and what it does not

Start with the threat model. Who are you protecting messages from?

- The server and anyone who can read its database or backups.
- A passive network eavesdropper.
- A malicious relay that forwards messages.

Who are you not protecting against? A compromised phone or browser tab. If malware or a malicious script runs where the plaintext or the private key lives, encryption does not help. Encryption protects data in transit through untrusted infrastructure, not a compromised endpoint.

And what does E2EE not hide? Metadata. The server still sees which device talks to which device, when, how often, and roughly how large each message is. In M4 you keep routing fields readable on purpose so the server can route. That means the server learns a social graph even though it cannot read a word. Write that down in your architecture notes.

## The crypto building blocks, in plain words

You need three ideas.

Symmetric encryption uses one key to both lock and unlock data. Modern symmetric encryption is AEAD, authenticated encryption with associated data. One key gives you confidentiality and tamper detection: if anyone changes the ciphertext or the associated data, decryption fails. The associated data is extra input that is authenticated but not encrypted, which makes it perfect for binding routing fields to the ciphertext. XChaCha20-Poly1305 is a good AEAD from libsodium. Every encryption must use a nonce, a number used once with the same key. Reusing a nonce with the same key breaks confidentiality and often integrity, so generate a fresh random 24-byte nonce for every message with XChaCha20-Poly1305.

Public-key cryptography gives each device two mathematically linked keys. Anything encrypted with the public key can only be decrypted with the private key, and vice versa. Devices can publish public keys freely; private keys never leave the device.

Key exchange turns public keys into a shared secret. Diffie-Hellman lets Alice combine her private key with Bob's public key, and Bob combine his private key with Alice's public key, and both arrive at the same secret value that nobody listening to the public keys can compute. X25519 is the modern curve used by libsodium.

That is enough to send encrypted messages. Alice fetches Bob's public key, computes a shared secret with her private key, derives a symmetric key from it, and encrypts the message with an AEAD. Bob does the same computation from the other side and gets the same symmetric key. The server sees ciphertext and public keys.

Do not implement the algebra yourself. Use libsodium through `libsodium-wrappers`. The library handles constant-time operations, key clamping, and safe defaults. Your mistakes will be in protocol design, not in the math: nonce reuse, skipping verification, or binding the wrong fields.

## Keys on devices and in the directory

Each device creates its keys when it is registered and stores the private key locally. Two common shapes:

- One long-term key-agreement key pair per device, used directly with libsodium's public-key box (`crypto_box_*`). Simplest to start. Safety numbers are derived from the public keys.
- A long-term identity signing key (Ed25519) plus a key-agreement key (X25519) whose public bundle is signed by the identity key. This is closer to how mature messengers work and makes key rotation and verification cleaner. If you choose this, the safety number covers the identity keys, and a device verifies signatures on public bundles before trusting them.

Whichever you choose, write down what is signed by what. "The server gave me this key" is not verification.

The server becomes a key directory: device id to public key bundle. It does not need private keys and must never receive them. The server is also untrusted for correctness: it could hand Alice a fake public key for Bob, substitute its own, and decrypt everything Alice sends. You cannot prevent that on the server side. You detect it on the devices with verification.

## Encrypting one message

Suppose Alice has a private key and Bob's correct public key. Here is one simple protocol for M4:

1. Alice computes a shared secret from her private key and Bob's public key, using X25519 through libsodium.
2. Both sides derive a symmetric key from the shared secret with a key derivation function, including context: a protocol version string, the sender device id, and the recipient device id. Separate labels or separate derivations for Alice-to-Bob and Bob-to-Alice avoid key reuse across directions.
3. Alice generates a fresh random nonce.
4. Alice builds the associated data from the routing fields: message id, sender, recipient, and kind, encoded unambiguously.
5. Alice encrypts the body with XChaCha20-Poly1305 using the symmetric key, nonce, and associated data.
6. Alice sends the envelope with the routing fields in the clear and a body containing the nonce and ciphertext, for example `{"nonce": "...", "ciphertext": "..."}`.
7. Bob receives the envelope, derives the same key, decrypts with the associated data, and checks that the envelope's id, sender, and recipient match what he expects.

Why include associated data? It binds the ciphertext to the routing fields. If someone changes the recipient field to redirect a message, or replays a ciphertext under a different message id, decryption fails. The nonce prevents the same plaintext from producing the same ciphertext twice. The random 24-byte nonce is large enough that collisions are negligible for a long time, as long as the key is unique per device pair and direction.

What the server sees after M4:

```json
{
  "id": "msg-8",
  "from": "device-alice-7f3a",
  "to": "device-bob-91c2",
  "sent_at": 1766000000200,
  "kind": "message",
  "body": { "nonce": "+3mQ...", "ciphertext": "8Kd1..." }
}
```

The server still deduplicates by id, routes by recipient, and stores the row. Nothing else in M1 through M3 changes. This is the payoff of splitting envelope from body in M0.

Encrypt every message kind that carries user content. Delivery acks and receipts can stay in the clear for v1 because they only contain ids, or you can encrypt them too once the session works. Typing indicators do not need encryption beyond the transport, but they should not leak more than necessary.

### Offline delivery already works this way

Bob is offline, so there is no session to establish interactively. Alice encrypts directly to Bob's published public key and puts the ciphertext in the mailbox. The server stores data it cannot open. When Bob returns, he fetches, derives the same key from his private key and Alice's public key, and decrypts.

Static keys make this simple, and they come with a known limit: no forward secrecy. If Bob's private key is stolen next year, and the attacker recorded the mailbox or extracted stored ciphertexts, they can decrypt everything encrypted to that key in the past. One-time prekeys and a ratchet, discussed later, are how real messengers address that.

## The man in the middle

Your server is operated by you today, but the protocol should not rely on the server being honest. The attack is simple.

1. Alice asks the server for Bob's public key.
2. A malicious server replies with a public key it controls, not Bob's.
3. Alice encrypts the message to that key. The server decrypts it, reads it, and can re-encrypt a copy to Bob's real key and forward it. Neither Alice nor Bob notices anything in the message flow.

No amount of clever encryption prevents this if Alice has no other way to check which key belongs to Bob. The fix is verification out of band: a code derived from both devices' identity keys that Alice and Bob compare through a channel the server does not control, such as meeting in person or a phone call.

A safety number works like this:

1. Take both devices' public identity keys, sorted in a fixed order so both sides compute the same value.
2. Hash them together with a domain-separated hash, for example `BLAKE2b("MomoSend safety number v1" || keyA || keyB)`.
3. Render the hash as groups of decimal digits, for example twelve groups of five digits. Digits are easy to compare and read aloud.
4. Both apps show the same safety number if they have the same view of each other's keys.

If the server swapped in a different key, Alice's computed safety number and Bob's computed safety number differ. When they compare, the attack is visible. Even a shortened rendering, say 8 groups, has enough entropy for manual comparison.

The verification flow:

- On first contact, store Bob's public key and mark it as unverified, alongside the safety number.
- Show a warning on the first chat: "Verify Bob's safety number to be sure this chat is private."
- Provide a way to mark a device verified after comparing the number out of band.
- If Bob's key changes later, show a strong warning and require re-verification. A key change is either a legitimate new device or an attack.
- Never silently replace a stored key without telling the user.

Trust on first use, or TOFU, means accepting the first key seen and remembering it. It stops a passive attacker who shows up later but does not stop a server that lies from the start. Verified safety numbers are what turn TOFU into real protection against a malicious directory.

For the lab, actually perform the attack. Temporarily make the server return Alice's own generated key as Bob's key, or swap Bob's published key for a fresh one. Watch Alice encrypt to the wrong key, watch Bob fail to decrypt, and watch the safety numbers differ. Then restore the correct key. Having seen it once, you will design key handling more carefully.

## Forward secrecy and post-compromise security

Two properties define modern secure messaging beyond basic E2EE.

Forward secrecy means that if a device's long-term private key is compromised later, past messages stay safe. A new key is used for each message or small group of messages, and old keys are deleted. An attacker who steals the current key cannot go back and decrypt old ciphertexts.

Post-compromise security means that after a compromise, the conversation can recover once new keys are exchanged. If an attacker gets one ratchet state, they lose access again once the devices perform a fresh key exchange that the attacker cannot observe.

Static long-term keys have neither property. Every offline message is encrypted to the same public key forever. The standard design for asynchronous messaging combines:

- Prekeys. The device uploads a signed medium-term prekey and a batch of one-time prekeys to the directory. A sender takes one prekey bundle to derive an initial shared secret for the first message, even while the recipient is offline. The server removes a one-time prekey after handing it out.
- A ratchet, specifically a double ratchet, which advances symmetric keys with every message and performs new Diffie-Hellman exchanges as replies arrive. Old message keys are deleted after use.

This is the core of the Signal protocol and similar designs. It is real work to implement correctly. The course marks it as a stretch for M4, only after static-key encryption, offline delivery, and key verification all work and are tested.

## Metadata and product costs

Write down what the server knows after M4:

- Which device ids exchange messages, how often, and at what times.
- Message ids, sizes (approximate content length), and delivery states.
- Device IP addresses and online patterns, through HTTP and WebSocket connections.
- Public keys and device registrations.
- Whether messages go through the mailbox or the direct path. Direct messages bypass the server for content, though signaling and mailbox fallback still reveal some activity.

Mitigations you could study later: padding messages to hide size, hiding sender identity from the server so it cannot build a social graph (sealed sender), routing through a TURN server that only sees encrypted packets, and minimizing retained logs. Each adds complexity and makes abuse prevention or diagnostics harder.

E2EE also changes what the product can do on the server:

- The server cannot search message text, build link previews from content, or scan content for spam or malware. Search, if wanted, moves to the client.
- Push notifications can still say "new message from Alice" if metadata is acceptable, or nothing at all. They cannot include the body unless the client decrypts first.
- Account recovery gets harder. If Bob loses his private key and has no backup, nobody can decrypt his messages. The server cannot help. Decide the backup story explicitly.
- Multi-device is harder because each device has its own keys. That is M9 territory.

None of these are reasons to skip E2EE. They are costs to state honestly in the design doc.

## Practical libsodium notes

- Use `sodium.ready` before any crypto call. The wrapper library loads WebAssembly asynchronously.
- Generate keys with `crypto_box_keypair()` or `crypto_kx_keypair()` / `crypto_sign_keypair()`, depending on the design you picked. Generate nonces with `randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES)`.
- Prefer one clear high-level path over mixing primitives. Either use `crypto_box_easy` / `crypto_box_open_easy` with its 24-byte nonce, or derive a key with a proper KDF and use XChaCha20-Poly1305 with associated data. Do not hand-roll your own derivation from raw hash outputs.
- Encode keys, nonces, and ciphertext as base64 or hex for JSON transport. Pick one encoding and stick to it.
- Compare values in constant time only where libsodium provides it; for UI-level things like message ids, normal comparison is fine.
- Keep private keys out of logs, error messages, URLs, and analytics.
- In a browser, store private keys in IndexedDB for the learning build and note that any script on the same origin can read them. A production client would use hardware-backed or non-extractable keys where available.

## Design lab guide

For the M4 design lab, write a short document with three parts.

First, a table of knowledge:

| Data | Server knows it | Server can tamper with it | Protected by |
| --- | --- | --- | --- |
| Message content | No, only ciphertext | Can drop or replace ciphertext, detection causes decrypt failure | AEAD, keys |
| Message id, sender, recipient | Yes | Can change routing fields, but associated data makes decryption fail or mismatch | Associated data, checks |
| Public keys | Yes | Can substitute keys, detected by safety number comparison | Out-of-band verification |
| Social graph and timing | Yes | No | Not protected in this version |

Second, the key lookup estimate. If every offline message needs the recipient's public key, lookups happen at send time. Keys change rarely. Estimate lookups per second at 10 million users and decide whether caching the directory is justified, and how a changed key invalidates the cache. This connects directly to M7.

Third, the product tradeoffs. List three features you give up or make harder with E2EE and decide whether you accept each one. Server-side search, content-based spam filtering, and reading message content in push notifications are good candidates.

## Check yourself

Tick each item when you can explain it without notes.

- [ ] I can describe who E2EE protects against, who it does not, and which metadata still leaks to the server.
- [ ] I can explain why a nonce must never repeat with the same key, and what associated data is for.
- [ ] I can trace how Alice and Bob derive the same symmetric key without ever sending it.
- [ ] I can explain the man-in-the-middle attack on a key directory and how a safety number detects it.
- [ ] I can explain forward secrecy and why static long-term keys do not provide it.
- [ ] I can name three product features that become harder after E2EE.

### Answer guide

1. It protects content from the server, database readers, and network eavesdroppers. It does not protect against a compromised endpoint. Metadata such as who talks to whom, when, message sizes, and IP addresses remains visible to the infrastructure.
2. Reusing a nonce with the same key leaks relationships between plaintexts and can break authenticity. Associated data is authenticated but not encrypted, so changing routing fields such as recipient or message id makes decryption fail.
3. Alice combines her private key with Bob's public key; Bob combines his private key with Alice's public key. Diffie-Hellman gives the same shared secret to both. A KDF turns it into a symmetric key, and the AEAD uses it with a fresh nonce.
4. A malicious server gives Alice its own key while claiming it is Bob's. Alice encrypts to the wrong key, and the server can read and re-encrypt. Safety numbers are derived from both devices' real public keys; if a key was substituted, Alice and Bob compute different numbers and notice when they compare out of band.
5. Forward secrecy means past messages stay safe if a long-term key is compromised later, because per-message keys were deleted. Static keys encrypt every offline message to the same public key forever, so a stolen private key plus recorded ciphertexts reveals the history.
6. Server-side search, server-generated link previews or content scans, message content in push notifications, account recovery without the key, and easy multi-device support all become harder or move to the client.

When these feel solid, return to the course and start the M4 build tasks.
