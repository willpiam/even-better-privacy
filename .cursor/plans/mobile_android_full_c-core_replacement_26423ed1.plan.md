---
name: Mobile Android full c-core replacement
overview: Replace the TypeScript core crypto/protocol runtime in the Android mobile app with full c-core via an expanded native module and a Python-style Identity JS facade, then delete the WebView mail-crypto path and stop bundling noble post-quantum and HQC WASM into the APK.
todos:
  - id: android-libebp-core
    content: "Expand ebp-pq into ebp-core: compile full c-core + vendored utf8proc; OpenSSL Argon2id for Android"
    status: completed
  - id: jni-ebp-native-core
    content: Implement EbpNativeCore JNI/Kotlin with opaque identity handles and async heavy ops
    status: completed
  - id: js-identity-facade
    content: Rewrite mobile ebpCore/nativeCore Identity facade; relocate PeerVerification; Metro-block TS core crypto
    status: completed
  - id: remove-webview-mail
    content: Route mail encrypt through native facade; delete MailCryptoHost and mailCryptoBundle pipeline
    status: completed
  - id: verify-device
    content: Update tests; build/install APK; verify onboarding + encrypted send on device
    status: completed
isProject: false
---

# Mobile Android full c-core replacement

## Goal

Make the Android mobile **runtime** (Metro app bundle + APK) use `c-core` for all EBP crypto/protocol work. Do not target iOS. Keep TypeScript `core/` for Deno/CLI/GUI/Server/Jest interop tests; exclude it from the mobile app bundle.

## Architecture

```mermaid
flowchart LR
  subgraph before [Current Android]
    UI1[Screens/Services] --> TSCore[TS core Identity]
    TSCore --> NativePq[EbpNativePq PQ only]
    Mail1[MailSendProvider] --> WebView[MailCryptoHost WebView]
    WebView --> TSBundle[mailCryptoBundle.js]
  end

  subgraph after [Target Android]
    UI2[Screens/Services] --> Facade[JS Identity facade]
    Facade --> EbpCore[EbpNativeCore JNI]
    EbpCore --> Lib[libebp_core.so]
    Mail2[MailSendProvider] --> Facade
  end
```

**Chosen approach (locked):**
- Expand/rename [`mobile/android/ebp-pq/`](mobile/android/ebp-pq/) into **`ebp-core`** (one shared library, one React package).
- Mirror the Python bindings: **opaque `ebp_identity*` handles** (`jlong`) with JSON only at storage/export boundaries ([`python/ebp_core/__init__.py`](python/ebp_core/__init__.py)).
- Keep a **TS-API-compatible `Identity` facade** in mobile so screens/services do not need a wholesale rewrite.
- Heavy ops run **async** on a native worker thread (Promises), not `isBlockingSynchronousMethod`.
- Jest may still import TypeScript `core/` (dev-only). Metro will blocklist `core/` crypto modules from the app bundle.

## Phase 1 — Build full `libebp_core.so` for Android

Update CMake/Gradle in the renamed module (from [`mobile/android/ebp-pq/CMakeLists.txt`](mobile/android/ebp-pq/CMakeLists.txt)):

- Compile all `c-core` sources from [`c-core/Makefile`](c-core/Makefile): `src/*.c`, vendored Jansson, Ryu, full HQC (`vendor/hqc/*.c`), Frodo.
- Keep Prefab OpenSSL `3.6.2-1` (`openssl::crypto`), `c++_shared`, flexible page sizes.
- **Argon2:** change [`c-core/src/ebp_core.c`](c-core/src/ebp_core.c) `ebp_derive_storage_key` to use OpenSSL 3.6 `EVP_KDF` Argon2id when available (same params: 3 passes, 64 MiB, 1 lane, 32-byte out), falling back to `argon2id_hash_raw` on desktop Linux. No Android `-largon2`.
- **utf8proc:** vendor sources under `c-core/vendor/utf8proc/` and compile them into the Android `.so` (needed by mnemonic/HD/JCS/proof/file payload).
- Output shared lib name: `ebp_core` (replace `ebp_pq`).

## Phase 2 — JNI surface (`EbpNativeCore`)

Replace [`EbpNativePqModule.kt`](mobile/android/ebp-pq/src/main/java/com/mobile/ebppq/EbpNativePqModule.kt) / JNI with a broader module modeled on the Python API:

- Identity lifecycle: create / from HD / load-with-key / store-with-key / public export / free
- Sign/verify (purpose-bound), sign-encrypt / decrypt-verify, multi-recipient variants
- Details attach/get, revocation (+ emergency helper already present as Python `Identity.emergency_revocation`), hierarchy
- Helpers: sha256, hex/base64, AES v4 with key, mnemonic, fingerprints, payload parse/armor/build, HQC enable flag, KEM decrypt for unsigned ciphertext
- Return Base64/UTF-8 JSON strings; wipe secret `ByteArray`s in `finally`
- Run CPU-heavy methods on a single-thread or bounded executor; resolve RN Promises
- Keep a small sync `isAvailable()`; delete the PQ-only `NativePq` injection path once Identity ops are native end-to-end
- Update ProGuard consumer rules and [`MainApplication.kt`](mobile/android/app/src/main/java/com/mobile/MainApplication.kt) package registration

**Facade gaps to cover in JS (not missing from C):**
- `identity.encryptionKey.decrypt` → `ebp_kem_decrypt_variant` with algorithm from public data
- `details` Map mutation in signup → attach/get + local public snapshot edits, then persist via store-with-key
- `Identity.fromJSON` / `toJSON` private clone → temporary store-with-key + load-with-key roundtrip (or dedicated native clone if cheap)
- Emergency cert → wrap Python-equivalent `emergency_revocation`

## Phase 3 — Mobile JS facade; stop bundling TS `core/`

- Rewrite [`mobile/src/ebpCore.ts`](mobile/src/ebpCore.ts) (and supporting `mobile/src/nativeCore/*`) as the sole app entry for EBP crypto: `Identity`, payloads, AES, mnemonic, fingerprints, hierarchy/revocation helpers backed by `NativeModules.EbpNativeCore`.
- Leave [`common/`](common/) imports as-is (`PasswordPolicy`, `MailUsername`, `SenderResolution`, etc.).
- Move [`core/PeerVerification.ts`](core/PeerVerification.ts) usage to a **mobile-local** module that calls the native Identity facade + native sha256/canonical JSON (no C port in this pass).
- Replace direct `../../../core/...` imports under `mobile/src/` with facade/`common` imports.
- Metro ([`mobile/metro.config.js`](mobile/metro.config.js)): blocklist app resolution of `core/Sphincs`, `Dilithium`, `Kem`, `FrodoKem`, `Hqc`, `Identity`, noble PQ, `@webpqc/hqc`, and `mailCryptoBundle` generation path.
- Remove runtime deps when unused: `@noble/post-quantum`, `@webpqc/hqc`. Keep `@noble/hashes`/`@noble/ciphers` only if still needed outside EBP protocol (today [`accountStore.ts`](mobile/src/services/mail/accountStore.ts) uses `@noble/ciphers/aes` for mail secrets — migrate that AES-GCM call to native `ebp_aes_*` or quick-crypto AES so noble ciphers can drop too).
- Delete `installNativePqBackend()` from [`mobile/index.js`](mobile/index.js); retire [`mobile/src/services/nativePq.ts`](mobile/src/services/nativePq.ts) and the `core/NativePq` hooks from the mobile path (hooks can remain in TS `core/` for other platforms).

## Phase 4 — Remove WebView mail crypto

- Change [`MailSendProvider.tsx`](mobile/src/components/MailSendProvider.tsx) encrypt path to call the native Identity facade on a Promise (background JNI), reusing unlocked storage key bytes without spinning a WebView.
- Delete [`MailCryptoHost.tsx`](mobile/src/components/MailCryptoHost.tsx), [`mailCryptoEntry.ts`](mobile/src/services/mail/mailCryptoEntry.ts), [`mailCryptoDocument.ts`](mobile/src/services/mail/mailCryptoDocument.ts), `build-mail-crypto.mjs` / `mailCryptoBundle.js` pipeline from the Android send path.
- Keep `encryptMailBody` pure orchestration in TS only if it calls facade Identity methods (no TS core imports).

## Phase 5 — Tests, build, device verification

- Add focused native/JS bridge tests (Jest with mocked `EbpNativeCore`, plus a small Android smoke path).
- Update onboarding/storage/mail tests that assumed TS Identity / `NativePq`.
- `deno test` for any `c-core` Argon2 OpenSSL path changes + existing interop where feasible.
- Build/install with [`./build_mobile_android.sh --install --skip-npm`](build_mobile_android.sh) (respect Android OOM rules), confirm `libebp_core.so` in APK, cold-start, and timed SPHINCS+Frodo onboarding + encrypted send (no WebView crypto).

## Out of scope

- iOS native `c-core`
- Deleting TypeScript `core/` from the repo
- Porting PeerVerification into `c-core` C (facade/TS relocation is enough for mobile)

## Primary files

- Native: `mobile/android/ebp-pq/` → `ebp-core/` (CMake, JNI, Kotlin, Gradle wiring)
- C deps: `c-core/src/ebp_core.c` (OpenSSL Argon2id), `c-core/vendor/utf8proc/`
- JS: `mobile/src/ebpCore.ts`, new `mobile/src/nativeCore/`, mail send provider, Metro config
- Cleanup: WebView mail crypto stack, `nativePq` mobile bridge
