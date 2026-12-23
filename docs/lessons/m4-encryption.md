# M4 lesson: End-to-end encryption and trust

The server could read every message so far. M4 changes that: bodies are encrypted on the sender's device and decrypted only on the recipient's device. The server still routes envelopes, but it stores bytes it cannot open.

![Alice encrypts on her device, the server stores opaque ciphertext, Bob decrypts on his device, and both derive the same key with X25519](figures/m4-encrypt-decrypt.svg)

::: key
**Use libsodium's high-level constructions and never invent crypto.** Your job is handling keys, nonces, verification, and metadata honestly.
:::

## 1. What E2EE protects, and what it does not

::: cards
Protected | Message content on the server, in its database, in backups, and on the network
Not protected | A compromised or rooted phone; malware sees plaintext and keys
Still visible | Who talks to whom, when, how often, message size, IP addresses
:::

Start every encryption design with a threat model. Encryption protects data passing through untrusted infrastructure, not a compromised endpoint. Metadata leaks even when content does not.

## 2. Encrypting one message

::: flow
1. Shared secret | X25519: Alice's private key + Bob's public key equals Bob's private + Alice's public
2. Derive a key | KDF with context: protocol version, sender id, recipient id, direction
3. Fresh nonce | 24 random bytes for XChaCha20-Poly1305; never reuse a nonce with one key
4. AEAD encrypt | Put message id, sender, recipient, and kind in associated data
5. Envelope | Routing fields stay readable; body becomes `{ nonce, ciphertext }`
:::

```json
{
  "id": "msg-8",
  "from": "device-alice",
  "to": "device-bob",
  "sent_at": 1766000000200,
  "kind": "message",
  "body": { "nonce": "+3mQ...", "ciphertext": "8Kd1..." }
}
```

::: cards
Associated data | Authenticated but not encrypted; changing the recipient or id makes decryption fail
Tamper detection | AEAD fails to open modified ciphertext instead of returning garbage
Offline delivery | Alice encrypts to Bob's published key; the mailbox stores ciphertext
Nonce rule | Random 24-byte nonce per message; reusing one with a key breaks the cipher
Key storage | Private key in Android Keystore-backed storage; never in logs or unencrypted backups
:::

::: warn
**Do not hand-roll crypto.** Use `crypto_box_*` or a proper KDF plus XChaCha20-Poly1305, generate keys and nonces with libsodium, keep private keys out of logs, and choose one encoding such as base64 for JSON.
:::

## 3. Trust: the server could lie about keys

A malicious server can answer Alice's lookup for Bob's key with its own key. Alice encrypts to the server, the server reads the message and re-encrypts a copy to Bob. Nothing looks wrong unless Alice and Bob verify each other's keys out of band.

![Normal key directory with matching safety numbers versus a malicious server swapping Bob's key, producing different safety numbers](figures/m4-mitm.svg)

::: flow
1. First contact | Store the peer's public key, mark unverified, show the safety number
2. Compare out of band | Both devices hash both identity keys into the same digit groups
3. Mark verified | Same digits mean no key was substituted
4. Key changes later | Show a strong warning and re-verify; never silently replace a stored key
:::

::: key
**Trust on first use stops later attackers, not a server that lies from the start.** Only comparing safety numbers through a channel the server does not control closes the gap.
:::

## 4. Forward secrecy, metadata, and product costs

::: cards
Static long-term keys | No forward secrecy: a stolen private key plus recorded ciphertext decrypts the past
Forward secrecy | Fresh keys per message, old keys deleted; compromise does not expose history
Prekeys + double ratchet | Signed prekeys start an async session while offline; the ratchet advances keys. Stretch goal after baseline works
:::

::: cards
Server-side search | Gone; search moves to the client
Previews and scans | Client-side only; the server cannot read content
Notifications | Generic wake-up, or content decrypted on device
Recovery and multi-device | Harder: a lost private key cannot be recovered by the server; each device needs its own keys
:::

::: lab
**Design lab.** List what the server knows, what a malicious server can tamper with, and what breaks detection. Estimate key lookups for 10 million users and decide whether a directory cache is justified and how a rotated key invalidates it. Finish with three features you give up or make harder.
:::

::: warn
**Common mistakes.** Nonce reuse. Encrypting only the body while leaving sensitive data in routing fields. Trusting server-provided keys with no verification. Skipping key-change warnings. Logging plaintext or keys. Treating E2EE as protection from a compromised device.
:::

## Check yourself

- [ ] I can describe who E2EE protects against, who it does not, and which metadata still leaks to the server.
- [ ] I can explain why a nonce must never repeat with the same key, and what associated data is for.
- [ ] I can trace how Alice and Bob derive the same symmetric key without ever sending it.
- [ ] I can explain the man-in-the-middle attack on a key directory and how a safety number detects it.
- [ ] I can explain forward secrecy and why static long-term keys do not provide it.
- [ ] I can name three product features that become harder after E2EE.

::: answer
1. Protects content from the server, database readers, and network eavesdroppers. Does not protect a compromised endpoint. Metadata such as who, when, sizes, and IPs stays visible.
2. Reusing a nonce with one key leaks plaintext relationships and breaks authenticity. Associated data is authenticated but not encrypted, so changing routing fields makes decryption fail.
3. Alice combines her private key with Bob's public key; Bob combines his private with Alice's public. Diffie-Hellman gives both the same secret, which a KDF turns into the AEAD key.
4. The server returns its own key for Bob. Alice encrypts to the wrong key; the server reads and re-encrypts. Safety numbers derive from the real keys, so the substituted key makes Alice's and Bob's digits differ.
5. Forward secrecy keeps past messages safe after a key compromise because per-message keys were deleted. Static keys encrypt every offline message to the same public key forever.
6. Server-side search, server-generated previews or content scans, message content in push payloads, account recovery without the key, and easy multi-device support.
:::
