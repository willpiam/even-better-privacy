---
title: "EBP Mobile Component"
type: component
status: active
last_updated: 2026-12-01
source_count: 7
tags:
  - component
  - mobile
  - react-native
---

# Mobile Component

EBP includes a mobile application built with React Native (`mobile/`). The goal is full feature parity with the [[component-gui|GUI]].

## Current Status

The mobile app implements **Parity v1** with the GUI (wallet, HD, native mail, hierarchy). Finish-line Waves 1–2 closed remaining identity/crypto/mail control gaps on Android (2026-09-09). See [[analysis-mobile-parity-roadmap]] and [[analysis-gui-mobile-parity-deltas]].

**Intentional non-parity:** OAuth email out of scope (manual IMAP/SMTP); Downloads/`~/Downloads` desktop-only (Share on device). Chrome email extension removed (not a live component).

Crypto UI parity (2026-09-09): include-salt on Sign Message/File, verify-with-public-keys, decrypt/fingerprint paste, decrypt-file Share. Pure helpers in `mobile/src/services/signVerifyLogic.ts`; Deno tests in `test/mobile-signVerify_parity_test.ts`. Maestro: `sign-verify.yaml`, `verify-public-keys.yaml`.

Identity UI parity (2026-09-09): random-key create, HD change/overwrite, selective public export, opaque add-detail, per-action server override. Helpers in `mobile/src/services/identity.ts`; Maestro `create-random.yaml`.

Mail UI parity (2026-09-09): folder/search/page/limit, help screen, HTML WebView, attachments, multi-recipient. Maestro: `mail-help.yaml` (no live mailbox). Remaining untested paths (file pickers, live IMAP): [[analysis-mobile-testing-and-gui-gaps]].

Android release installs go through `build_mobile_android.sh`. Stop leftover `/tmp/cursor-sandbox-cache` Gradle daemons first. The script pins `GRADLE_USER_HOME` back to `~/.gradle` so a sandboxed build does not start a second daemon and OOM-kill Cursor before `adb install` ([[analysis-mobile-android-build-oom]]).

**Get started** (`OnboardingWizardScreen`): creates an [[ebp-hd]] identity and a managed mailbox via `services/mail/ebpSignup.ts`, or attaches a mailbox to the current identity. A 409 offers restore. Maestro: `mobile/e2e/onboarding.yaml` and `mobile/e2e/onboarding-existing.yaml`. See [[analysis-ebp-managed-email-onboarding]] and [[analysis-mobile-pqpost-readiness]].

Compose uses one To field with a chip per address (`RecipientChipsField`). Identity unlock is once per session (`services/unlockSession.ts`, default 15 idle minutes, Lock now in Settings). Encrypted sends refuse attachments. Restore and delete for a managed mailbox are on Mail accounts. Sent mail is the IMAP `\Sent` mailbox: each send APPENDs a copy, and encrypted mail includes the sender so they can decrypt it.

Mail is the messaging surface. The Chat tab was removed on 2026-11-10. See [[analysis-pqpost-chat-channel]].

## Architecture

- **React Native** with TypeScript (`.tsx` / `.ts` files).
- **Android crypto runs in `c-core`** (2026-12-01). `mobile/android/ebp-core/` builds `libebp_core.so` (all `c-core` sources, vendored Jansson/Ryu/HQC/FrodoKEM/utf8proc, Prefab OpenSSL 3.6 with OpenSSL Argon2id). One JNI entry point takes JSON ops; private keys stay in native memory behind opaque identity handles (32-slot LRU, 30-minute idle TTL). Heavy ops run on a 2-thread native executor and resolve Promises.
- `mobile/src/ebpCore.ts` is the only app entry for EBP crypto. It re-exports the async `Identity` facade in `mobile/src/nativeCore/` plus pure wire helpers from `core/` (payload parsing, fingerprints, canonical JSON). Peer verification lives in `mobile/src/services/peerVerificationCore.ts`.
- `mobile/metro.config.js` blocks the TypeScript crypto modules (`core/Identity`, `Sphincs`, `Dilithium`, `Kyber`, `Kem`, `FrodoKem`, `Hqc`, `AES`, `MultiRecipientCipher`, `Hd`, `Mnemonic`, `NativePq`, `PeerVerification`), `@noble/post-quantum`, `@noble/ciphers` and `@webpqc/hqc` from the app bundle. Those packages are dev-only for Jest.
- Mail encryption calls the native facade directly. The earlier WebView mail-crypto runtime (`MailCryptoHost`, `mailCryptoBundle.js`) was removed.
- Jest maps `nativeCore/ebpNativeCoreModule` to `mobile/jest/ebpNativeCoreReference.ts`, which answers the same JSON ops with TypeScript `core/`.
- iOS is not wired to `c-core`.
- App-local storage under `DocumentDirectory/ebp/` (not `~/.ebp/`); see [[analysis-gui-mobile-parity-deltas]].
- Contact normalization (`mobile/src/services/contacts.ts`) strips revoked details from server responses ([[analysis-sync-revoked-details-bug]]).
- Compose resolves To addresses against saved contacts first, then the key
  server when exactly one verified `email` detail matches
  ([[analysis-mobile-compose-recipient-resolve]], [[analysis-pqpost-recipient-identity]]).
- Reply from message view prefills compose and, for EBP mail after decrypt, encrypts to the signer identity ([[analysis-mobile-mail-reply]]).

## Parity

See [[analysis-gui-mobile-parity-deltas]] (checklist) and [[analysis-mobile-parity-roadmap]] (phases). Mail stack documented in `mobile/MAIL.md`. Android Maestro E2E: [[analysis-mobile-e2e-framework]] (`deno task test:e2e:mobile`).

## Related Pages

- [[analysis-gui-mobile-parity-deltas]]
- [[analysis-mobile-parity-roadmap]]
- [[analysis-mobile-e2e-framework]]
- [[analysis-mobile-imap-smtp-inbox-empty]]
- [[analysis-mobile-compose-recipient-resolve]]
- [[analysis-mobile-encrypted-mail-reader-ux]]
- [[analysis-mobile-mail-reply]]
- [[analysis-ebp-managed-email-onboarding]]
- [[analysis-pqpost-chat-channel]]
- [[analysis-mobile-android-build-oom]]
- [[component-gui]]
- [[component-cli]]
- [[identity-model]]
- [[analysis-sync-revoked-details-bug]]
- [[overview]]

## Sources

- `ReadMe.md`
- `mobile/MAIL.md`
- `mobile/e2e/README.md`
- [[analysis-mobile-e2e-framework]]
