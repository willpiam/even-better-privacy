# EBP: Even Better Privacy

![logo](./assets/tiny-logo.png)

EBP is a self-declared successor to PGP, built from the ground up to be
quantum-secure.

This repository contains the reference implementation of EBP. Its purpose is to
demonstrate the architecture, protocols, and intended usage model of the system
rather than to serve as a production-hardened security solution.

Project page: [pqpost.com](https://pqpost.com/)

## Installation

All released application files will come with an EBP signature from
[ebpdk1st5530ljl5cktk44spfkczql42nvkhlsc8j7s92x4yqn7r72yd3s8z6n0d](https://keys.pqpost.com/api/v1/identity/ebpdk1st5530ljl5cktk44spfkczql42nvkhlsc8j7s92x4yqn7r72yd3s8z6n0d)

### For Linux

On x86-64 Linux with `curl`, paste this command into your terminal as your
desktop user.

```sh
sh -c 'script=$(curl -qfsSL --proto =https --proto-redir =https https://pqpost.com/install-linux.sh) && exec sh -c "$script"'
```

Once it finishes, open **Even Better Privacy** from your applications menu. The
[installer source](./website/install-linux.sh) checks the AppImage's SHA-256
digest and extracts the app so it can launch without FUSE or `sudo`.
The desktop build uses glibc and the OpenGL ES runtime (`libGLESv2.so.2`).

You can also download the AppImage and its EBP signature from the
[releases page](https://github.com/willpiam/even-better-privacy/releases).

### For Mac

- Navigate to
  [the releases page](https://github.com/willpiam/even-better-privacy/releases)
- Locate the latest release and click the "Assets" dropdown
- Select the `.dmg` file and download it
- Run the file, drag the image of the fox into the applications icon
- EBP is now installed on your mac and can be run like any other application

### For Windows

- Navigate to
  [the releases page](https://github.com/willpiam/even-better-privacy/releases)
- Locate the latest release and click the "Assets" dropdown
- Select and download the `.msi` file
- Run the `.msi` file and follow the wizard to install EBP on your system
- Launch EBP like any other windows program. It can be found by searching for
  "EBP"

### From Source (Linux, Windows, & Mac)

If you are comfortable with the CLI and or would like to contribute to this
codebase you will likely want to run ebp from source. Even without experience
using the CLI this should be pretty simple. This is likely the most reliable way
to get EBP up and running on your system.

1. Install [Deno](https://deno.land/)
2. Clone this repository
3. Run tests to verify everything works: `deno task test:core`

#### Quick Start (CLI + PQPost)

Run `deno task cli signup` to [create a PQPost address and identity](#create-a-pqpost-address-and-identity).
Have a private place ready to record the 24 recovery words and path.

#### Quick Start (GUI + Public Server)

1. Run `deno task gui`
2. navigate to [http://localhost:8787](http://localhost:8787) (or wherever the
   terminal points you to) in your browser
3. click on settings
4. Set _server url_ to https://keys.pqpost.com

### Build locally

If you wish to create your own build file you should be able to do so fairly
easily.

- install Node + NPM, Rust + Cargo, and Deno
- run the shell script for your OS (`build_desktop_mac.sh`,
  `build_desktop_windows.sh`, or `build_desktop_linux.sh`)

If all goes well this should result in an executable file... EBP.AppImage on
Linux, __ on Mac, or __ on Windows.

## Native Email

The EBP GUI includes a built-in interface for sending and receiving email. It
connects directly over standard SMTP and IMAP protocols, making it compatible
with password-authenticated mail providers. Create an `@pqpost.com` account for
the managed mail experience, or configure IMAP/SMTP credentials manually.

### Proton Native Email

Proton users must install and run Proton Mail Bridge to use EBP Native Email.

### Testing Native Email

Add two test email accounts two the dotenv file in order to test email
functionality in the e2e test suite.

```ini
TEST_EMAIL_ONE=""
TEST_EMAIL_ONE_PWORD=""
TEST_EMAIL_ONE_SMTP_PORT="465"
TEST_EMAIL_ONE_SMTP_HOST=""
TEST_EMAIL_ONE_IMAP_PORT="993"
TEST_EMAIL_ONE_IMAP_HOST=""

TEST_EMAIL_TWO=""
TEST_EMAIL_TWO_PWORD=""
TEST_EMAIL_TWO_SMTP_PORT="465"
TEST_EMAIL_TWO_SMTP_HOST=""
TEST_EMAIL_TWO_IMAP_PORT="993"
TEST_EMAIL_TWO_IMAP_HOST=""
```

## Environment Configuration

If you intend to run your own key server you will need to create a `.env` file
in the project root (the same folder as this `ReadMe.md`). Example:

```ini
DB_TYPE=psql # options include sqlite | psql

# postgres database connection details
PG_HOST=localhost
PG_PORT=5432
PG_USER=postgres
PG_PASSWORD=postgres
PG_DATABASE=ebp
PG_POOL_SIZE=5

SMTP_HOST=smtp.example.com
SMTP_PORT=465
SMTP_USER=<sender email address>
SMTP_PASS="sender email password here"
SMTP_FROM=<sender email address>
SMTP_SECURE=true

PUBLIC_BASE_URL=<base url of ebp key server>
```

## Supported Crypto-Systems

EBP uses NIST post-quantum standards and ISO/IEC FrodoKEM, and offers
experimental HQC-5 while standardization is pending. [NIST post-quantum cryptography project](https://csrc.nist.gov/projects/post-quantum-cryptography) · [ISO/IEC FrodoKEM specification](https://www.iso.org/standard/86890.html)

### Signing

#### Hash Based

- SLH-DSA (SPHINCS+)

#### Lattice Based

- ML-DSA (Dilithium)
- FN-DSA (Falcon) (Planned)

### Encrypting

- ML-KEM (Kyber)
- FrodoKEM
- HQC-5 (experimental)

| Name                      | Varient Used      | Public Key Size | Purpose |
| ------------------------- | ----------------- | --------------- | ------- |
| ML-KEM (Kyber)            | ML-KEM-1024       | 1,568 bytes     | KEM     |
| FrodoKEM                  | FrodoKEM-1344-SHAKE | 21,520 bytes  | KEM     |
| Experimental HQC         | HQC-5 v5.1        | 7,237 bytes     | KEM     |
| SLH-DSA (SPHINCS+)        | SLH-DSA SHA2-256s | 64 bytes        | Auth    |
| ML-DSA (Dilithium)        | ml_dsa87          | 2,592 bytes     | Auth    |
| FN-DSA (Falcon) (Planned) | NA                | NA              | Auth    |

#### FrodoKEM

Select FrodoKEM when creating an identity, or use `ebp generate <name>
--encryption frodokem --signing sphincs`. EBP supports the salted
FrodoKEM-1344-SHAKE variant at security level 5. HD creation and recovery
use the `dilithium-frodokem` and `sphincs-frodokem` profiles. Record the
profile with the recovery path. [EBP-HD specification](docs/ebp-hd-spec.md)

#### Experimental HQC

PQPost signup lets you choose ML-DSA (Dilithium) or SLH-DSA (SPHINCS+) for
signing, and ML-KEM-1024, FrodoKEM-1344-SHAKE, or HQC-5 for key encapsulation.
Enable **Allow experimental HQC** in desktop or mobile settings to select
HQC-5. Its profiles use `ebp_testdh` and `ebp_testsh` fingerprints and can
register hosted email only at `test.pqpost.com`. These test accounts may be
removed when HQC changes. In the CLI, `ebp settings no-lattices on` selects
SPHINCS+ and HQC-5 for new identities.

The wire variant `hqc_5_v5_1` pins the HQC team's November 2026 v5.1
specification while NIST standardization is pending. Key servers accept these
experimental profiles by default. Set `EBP_ENABLE_HQC=false` to pause new
experimental registrations. [Experimental mailbox retirement](docs/pqpost-privacy-operations.md#experimental-hqc-mailboxes)
[HQC specification](https://pqc-hqc.org/doc/hqc_specifications_v5.1.pdf), [NIST selection](https://csrc.nist.gov/news/2025/hqc-announced-as-a-4th-round-selection)

The TypeScript clients use `@webpqc/hqc` 0.0.1 for deterministic key
generation and synchronous KEM operations after initialization. It runs on
Deno and JavaScript clients without a native or WebAssembly dependency. The
package reports passing the HQC team's known-answer tests and has yet to
receive an audit. The C/Python core vendors the portable HQC team's reference
v5.1.0 implementation and uses the same 32-byte private seed format.
The released liboqs 0.16.0 and its JavaScript wrapper target earlier HQC
revisions. liboqs main added v5.1 support after that release.
[TypeScript package](https://jsr.io/@webpqc/hqc), [Reference implementation](https://gitlab.com/pqc-hqc/hqc/-/tree/v5.1.0), [liboqs release](https://github.com/open-quantum-safe/liboqs/releases/tag/0.16.0), [liboqs-js](https://github.com/open-quantum-safe/liboqs-js), [liboqs v5.1 update](https://github.com/open-quantum-safe/liboqs/pull/2692)

## Scheme

Unlike RSA or ECC, the new post quantum schemes support either encryption or
message signing but not both in the same scheme. Therefore we insist signing and
encryption (or rather KEM) keys never appear in isolation but always come in
pairs; a signing key and an encryption key. The resulting object is called an
Identity. The fingerprint of an identity is the hash of the two keys.

### A Note On KEMs

At the moment we treat KEMs like regular asymmetric encryption. When we send an
encrypted message to an identity we always generate a fresh AES key and use it
to encrypt the message, then we encapsulate the AES key with the recipients KEM
key, then we send the encapsulated key along with the ciphertext to the
recipient. Responses are encrypted with a new AES key, not the one initially
provided by the first sender.

I am open to changing this in the future. This approach has been easiest for me,
and I don’t see changing it as a priority. It’s straightforward and versatile,
but I do acknowledge it is less efficient than it could be.”

## How It Works

1. Generate an identity (creates a signing key + encryption key pair)
2. Share your public identity with others (fingerprint + public keys)
3. Import contacts' public identities
4. Sign messages — recipients verify using your public signing key
5. Encrypt messages — recipients decrypt using their private encryption key

## Revocation System

EBP supports revocation of both details and entire identities. All revocations
require a valid signature from the identity being revoked, ensuring that only
the key holder can revoke their own data.

### Revocation Types

#### Detail Revocation

Remove a specific detail (like an email or name) from an identity. Use this
when:

- Information has changed (new email address)
- Information was entered incorrectly
- You no longer want that information associated with your identity

```bash
# Revoke a detail locally
ebp revoke-detail email --reason "Changed email address"

# Revoke and push to server
ebp revoke-detail email --reason "Changed email address" --push
```

#### Identity Revocation

Mark an entire identity as compromised or invalid. **This is irreversible.** Use
this when:

- Your private key has been compromised
- You're migrating to a new identity
- The identity should no longer be trusted

```bash
# Revoke identity (requires --force confirmation)
ebp revoke --reason "Key compromised" --force

# Revoke and push to server
ebp revoke --reason "Key compromised" --force --push
```

### Emergency Revocation Certificates

You can pre-generate an emergency revocation certificate when creating an
identity. This certificate can be stored securely (e.g., printed and kept in a
safe) and used later if your private key is compromised—even if you lose access
to the key itself.

```bash
# Generate identity with emergency certificate
ebp generate --revocation-cert --revocation-output emergency-revoke.json

# Generate emergency certificate for existing identity
ebp generate-revocation-cert --output emergency-revoke.json
```

**Important**: Store emergency certificates securely. Anyone with this
certificate can revoke your identity.

### How Revocations Work

1. **Signed Certificates**: Each revocation creates a signed certificate
   containing:
   - Type (detail or identity)
   - Identity fingerprint
   - Monotonically increasing nonce (prevents replay attacks)
   - Timestamp
   - Optional reason
   - Target path (for detail revocations)
   - Cryptographic signature

2. **Verification**: Anyone can verify a revocation certificate using the
   identity's public signing key. The server validates signatures before
   accepting revocations.

3. **Nonce Protection**: Revocation nonces must be strictly increasing,
   preventing attackers from replaying old revocation certificates. Emergency
   certificates use nonce 0 and can be used once.

4. **Server Integration**: When pushed to a server, revocations are stored and
   returned with identity queries. Clients should check revocation status when
   importing contacts.

### Checking Revocation Status

When fetching an identity from the server, the response includes:

- `revoked`: Boolean indicating if the identity is revoked
- `revocationCertificate`: The hex-encoded certificate if revoked
- `revokedDetails`: Array of detail paths that have been revoked

Applications should warn users when interacting with revoked identities or
details.

## Tests

Run each of these to ensure everything is working

Core tests

    deno task test:core

CLI Tests

    deno task test:cli-utils

_More CLI tests could be useful_

Server tests

    deno task test:server

GUI backend tests

    deno task test:gui-backend

E2E GUI tests (Playwright)

    npm ci
    npx playwright install --with-deps

In your `.env` file set

```
DB_TYPE=sqlite
```

Then run the tests (this will auto-start the GUI local backend):

    deno task test:e2e

To run end to end tests using postgres for the database

```
DB_TYPE=psql
```

then run

    deno task test:e2e:psql

## Fingerprint (Merkle Root + Bech32)

EBP fingerprints use:

- a merkle root of the two public keys (signing leaf + encryption leaf)
- bech32 encoding with an HRP for the signing and encryption scheme pair

We use a merkle tree of the two keys as a fingerprint because it allows the
fingerprint to be verified without both keys. This could be useful in cases
where data costs are high and both keys are not required.

Current prefixes:

- `ebpdk1...` for Dilithium + Kyber identities
- `ebpsk1...` for SPHINCS+ + Kyber identities
- `ebpdf1...` for Dilithium + FrodoKEM identities
- `ebpsf1...` for SPHINCS+ + FrodoKEM identities

## CLI

**Note:** Where this section talks about a program called `ebp`, you will
instead use `deno task cli`

The `ebp` CLI manages post-quantum identities and secure messaging. You can
generate multiple identities (stored under `~/.ebp/<name>.identity.json`),
switch between them, inspect fingerprints and details, exchange signed/encrypted
messages with contacts, and encrypt/decrypt full file payloads.

Private identity files use Argon2id and metadata-bound AES-GCM (AES format v4).
Identity storage v3 authenticates the complete public snapshot, including details,
revocations, counters, and HD provenance. Storage v2 remains readable for recovery
and is upgraded on the next save; its public metadata was not authenticated.
Keep a trusted backup when recovering a v2 file. Older AES formats are unsupported.
See the [legacy inventory](docs/legacy-inventory.md)
for the removed compatibility paths and current formats retained.

- create a PQPost mailbox and publish a new identity (`ebp signup [username]`)
- recover an existing mailbox (`ebp recover-mailbox [username]`)
- create and switch identities (`ebp generate [name]`, `ebp identities`,
  `ebp use <name>`)
- view identity info and attached details (`ebp info`, `ebp details`)
- export public identities for sharing (`ebp export-public`)
- import contacts and list them (`ebp import`, `ebp contacts`)
- sign messages (`ebp sign`) and verify (`ebp verify`)
- encrypt and decrypt for peers (`ebp encrypt`, `ebp decrypt`)
- encrypt and decrypt files (`ebp encrypt-file`, `ebp decrypt-file`)
- publish identities to the server and fetch contacts (`ebp server <url>`,
  `ebp publish`, `ebp fetch <fingerprint>`)
- push attached details to the server when adding them
  (`ebp detail <path> <value> --push`)
- create deterministic HD identities from an `ebp-hd-v1` mnemonic using BIP39
  English words (`ebp hd generate-mnemonic`, `ebp hd new-identity <name>`,
  `ebp hd discover`)

### Create a PQPost address and identity

```sh
deno task cli signup
```

Choose a username or supply it directly, for example
`deno task cli signup quicksender@pqpost.com`. PQPost currently offers names
of 9–30 characters. The command checks availability on your configured key
server, defaulting to [keys.pqpost.com](https://keys.pqpost.com).

1. Choose **plaintext** to make your address searchable by username, or
   **opaque** to publish its hash. Someone who knows or guesses the exact
   address can still look it up. The provider can read ordinary email.
   Review the [privacy policy](https://pqpost.com/privacy) and accept the
   mailbox terms when prompted.
2. Set an identity password. If you already have saved mail credentials in
   this home, use the password that unlocks them. Write down the 24 recovery
   words and derivation path and keep them private and offline.
3. Confirm the requested word. EBP saves the encrypted identity, publishes
   its public keys and registers the signed address. It selects the new
   identity and saves the full address locally with an encrypted mail
   password for the desktop app. Add `--show-mail-password` during signup
   to see the separate IMAP/SMTP password for another mail client.

The local identity name defaults to the username. Use `--name work` to
choose a different one. Signup never replaces existing keys. If
signup stops after saving the keys, retry with the same home and server
using `deno task cli signup quicksender --identity work` (substitute the
saved name). If the mailbox already exists, use `ebp recover-mailbox
quicksender --identity work` with the same home and server.

For scripts, specify `--opaque` or `--plaintext` and, when required,
`--accept-terms <version>` after reviewing that version. Supply the identity
password on standard input, repeating it on a second line for a new
identity. Outside an interactive terminal, new identities also require
`--recovery-output <new-file>`. This creates a **plaintext** JSON backup of
the secret words and path with owner-only permissions on Unix. Move it to
secure offline storage.

### Recover an existing PQPost mailbox

Restore the **original** identity from your encrypted identity file or its
recovery words and path (see EBP-HD below). Do not generate a new identity.

```sh
deno task cli recover-mailbox --identity work
# Optional: bind the reset to a known exact address
deno task cli recover-mailbox quicksender --identity work
```

This explicitly rotates the IMAP/SMTP password, which can sign other devices
out. Use the same key server and home as before (override with `--server`
and `--home` if needed). The command prompts for the identity password; it
must also unlock any existing encrypted mail credentials. Scripts may supply
the password on standard input, one line. The current identity is used if
`--identity` is omitted.

No username is needed for an opaque address or an identity restored without
its details: the original identity signs a domain-scoped reset proof, and the
server returns its actual mailbox address. Recovery does not publish identity
keys, change address visibility, or save the transient proof into the identity.
The returned address is saved locally in the desktop mail account metadata;
the new password is encrypted in the existing mail credential store. Existing
accounts with that address are reused. Use `--show-mail-password` only on a
terminal if you need to configure another mail client.

If the reset succeeds remotely but the local save fails, fix the storage
problem and rerun recovery (it rotates the password again). If the outcome of
a reset is unknown because the connection was lost, retry with the same
identity and server. Avoid concurrent mailbox edits in the desktop app while
recovering; local account metadata and encrypted credentials are separate
files. Recovery cannot restore a deleted mailbox or use a revoked identity.

### EBP-HD deterministic identities

EBP-HD is an opt-in deterministic identity system that conforms to `ebp-hd-v1`.
It uses the BIP39 English mnemonic format (wordlist, checksum, and 11-bit
grouping), but EBP's own PBKDF2 salt means the same phrase does not produce a
Bitcoin-wallet seed. A mnemonic produces a master seed; paths like
`m/ebp'/dilithium'/0'/0/0` derive normal EBP identities with the same signing,
encryption, fingerprint, storage, and revocation behavior as randomly generated
identities. Existing non-HD identities remain unchanged.

Useful commands:

```sh
deno task cli hd generate-mnemonic
deno task cli hd verify-mnemonic --mnemonic "<24 BIP39 English words>"
deno task cli hd new-identity work --account 0 --profile dilithium --mnemonic "<24 BIP39 English words>"
deno task cli hd derive --path "m/ebp'/sphincs'/0'/0/0" --out recovery --mnemonic "<24 BIP39 English words>"
deno task cli hd discover --account 0 --profile dilithium --mnemonic "<24 BIP39 English words>"
```

Keep the mnemonic offline and private. The GUI also exposes HD onboarding from
the Identities page and does not persist the master seed.

## GUI

- All the features of the CLI but in a graphical format
- Interfaces with the same file system — the GUI and CLI are two interfaces to
  the same data

### How to Run the GUI

1. Run the local backend: `deno task gui:local-backend`
2. Navigate to [localhost:8787](http://localhost:8787/)

## Support Development

If you find EBP useful, consider supporting the project:

| Network           | Address/Handle                                                                    | Link                                                                                                          |
| ----------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Ethereum (& more) | `williamdoyle.eth`                                                                | https://app.ens.domains/williamdoyle.eth                                                                      |
| Bitcoin           | `bc1q6crw4wy7jecs05f4ytz68n6evuzlu7k3cnu7zy`                                      | https://blockchair.com/bitcoin/address/bc1q6crw4wy7jecs05f4ytz68n6evuzlu7k3cnu7zy                             |
| Cardano           | `$wildoy`                                                                         | https://handle.me/wildoy                                                                                      |
| QRL               | `Q02070028dc6ca5f722f9646171cee25eff5d178907d0e05a7c343eeba77ef138fcc0da9a0074db` | https://explorer.theqrl.org/a/Q02070028dc6ca5f722f9646171cee25eff5d178907d0e05a7c343eeba77ef138fcc0da9a0074db |

## Privacy

See [PRIVACY.md](PRIVACY.md) for the project privacy policy.

## License

MIT — see [LICENSE](LICENSE) for details.

## Upcomming Features

- ENS Support
  - Add support for EBP fingerprints to ENS. This means contributing a small bit
    of code to the ENS project. I've already tried to do this with QRL but my
    pull request was never merged.
    https://github.com/ensdomains/address-encoder/pull/386 . This step is not
    required to make the system work well with ENS but it will make it a bit
    nicer for the user. Infact this could be a last step.
  - Add support for searching ENS names for EBP fingerprints. Then look up the
    fingerprint on the EBP server
  - Add a provision so that a user can add an ENS name to their EBP identity as
    a detail but the server must check that the users fingerprint has already
    been added to the ENS name
- Better db interface layer
  - abstract on EBP actions instead of the db connection
  - this will allow us to have different SQL for the sqlite and psql
    implementations. It would also allow use to easily implement non-sql
    connections.
- email: enable ebp interface when a user directly replies to an email
- email: select multiple recipients. Encrypt with same AES key. Send json object
  with one encrypted message and an object mapping the recipients fingerprint to
  a copy of the AES key encapsulated just for that recipient.

```json
{
  "encapsulated_key_map": {
    "<recipient fingerprint>": "<ciphertext>"
  },
  "ciphertext": "<AES ciphertext of M + Sm, where M is a message and Sm is a signature on that message>"
}
```

- Support expiry dates for identities
- Endorse other EBP identities as your own (two-way binding)
- hashed details
  - hashed email endorsement
    - take hash of your email address
    - sign hash
    - send hash & email address & signature to public key server
    - server sends email for you to confirm your email
    - server never makes unhashed email public. Perhaps even deletes raw email
      address after the user has confirmed it.
    - users who receive signed emails from you can still confrim that the email
      address is associated with the provided EBP identity.
    - reduce your exposure to spam
- Support identity hierarchy
  - parent can revoke the relationship
  - one pattern might look like this:

```mermaid
graph TD
    M[Master Identity] -->|endorses| C[Cold Identity]
    C -->|endorses| H[Hot Key]
```

- when adding a detail to an identity I want to take the input to a details path
  as a drop down with the first option being "custom" so users can provide thair
  own details path
- tighten up `core`
- tighten up `gui/local-backend`
- create full inventory and plan for hardening
- mobile application
  - Parity v1 with GUI shipped (wallet, EBP-HD, native mail); see `mobile/MAIL.md` and `wiki/analysis-mobile-parity-roadmap.md`
- advanced email features
  - search the inbox
  - write and save drafts (encrypted with the same pin/password)
  - render emails: images, layout, font, everything
    - what is usually used? HTML? Markdown?
  - scheduled send
  - more traditional "email inbox" layout for the email page
-

## Questions & Answers

**Do you support Hybrid crypto**

No. EBP is not intended as a transitory protocol.
