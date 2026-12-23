# 0001: Android-only client

## Context

MomoSend was first sketched as a web app with two browser profiles acting as two devices. The project is now moving to a mobile app. Testing will happen on Android phones with friends, and iOS builds need macOS, Xcode, and an Apple Developer account, which adds cost and friction without helping the system design learning goals.

## Decision

Build the client exclusively for Android and drop iOS. Use React Native with an Expo development build in TypeScript as the proposed default, confirmed in the stack ADR (`0002-stack.md`). Use SQLite for local data, Android Keystore-backed secure storage for tokens and keys, `react-native-webrtc` for data channels, and FCM as the only push option. Distribute test builds as sideloaded APKs or preview install links.

## Alternatives considered

- Cross-platform iOS and Android: rejected. iOS tooling and accounts are not worth the extra surface for this learning project.
- Web app or PWA: rejected. The user wants a real mobile app and its background, storage, and push constraints.
- Native Kotlin: still fits Android-only. Compare it with React Native in the stack ADR.

## Consequences

- Development only needs Android Studio, the Android SDK, adb, and Android test phones.
- No Apple accounts, Xcode, TestFlight, or APNs work.
- Docs and lessons use Android wording: FCM wake-ups, Keystore, airplane mode, background limits.
- iOS support would be a new project if it ever returns.
