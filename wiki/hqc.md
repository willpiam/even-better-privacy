---
title: "HQC — NIST Backup KEM"
type: entity
status: active
last_updated: 2026-05-20
source_count: 1
tags:
  - crypto
  - kem
  - codes
  - nist
  - standards
  - not-implemented
---

# HQC (Hamming Quasi-Cyclic) — NIST Backup KEM

**HQC** is NIST's selected **backup** key-encapsulation mechanism for general encryption, announced March 11, 2025. It is intended to complement—not replace—[[ml-kem|ML-KEM]] (FIPS 203). See [[source-nist-hqc-fifth-pq-encryption]] for the announcement summary.

## Status in EBP

EBP supports **HQC-5 v5.1** behind an experimental setting. Its fingerprints use `ebp_testdh` for ML-DSA and `ebp_testsh` for SLH-DSA. ML-KEM-1024 is the default KEM. [HQC specification](https://pqc-hqc.org/doc/hqc_specifications_v5.1.pdf)

## NIST role and timeline

| Aspect | Detail |
|---|---|
| Primary KEM | ML-KEM (FIPS 203) — remain the recommended migration target |
| Backup KEM | HQC — fallback if ML-KEM is ever broken |
| Math family | Error-correcting codes (vs ML-KEM's structured lattices) |
| Round | Sole round-4 selection for standardization |
| Draft standard | Expected ~2026 (about one year after March 2025 announcement) |
| Final standard | Target **2027** after 90-day public comment |

## Why a second KEM matters (standards context)

NIST's stated goal is **cryptographic diversity** for confidentiality. A code-based standard gives applications an independent option if future cryptanalysis undermines lattice KEMs. EBP offers a similar choice between [[ml-dsa]] and [[slh-dsa]] for signing.

## Relationship to ML-KEM

Both algorithms are **KEMs**—they establish a shared secret for downstream symmetric encryption (in EBP, AES-256-GCM after encapsulation). NIST draft guidance on KEM definitions and secure use appears in SP 800-227 ([[source-nist-hqc-fifth-pq-encryption]] cites the March 2025 draft).

EBP uses the existing encapsulation and AES-GCM envelope for HQC-5. An envelope can carry both HQC and ML-KEM recipients, with each wrapped key using its recipient's KEM.

## Related Pages

- [[source-nist-hqc-fifth-pq-encryption]]
- [[ml-kem]]
- [[source-fips-203]]
- [[message-payload-formats]]
- [[openpgp-pqc]]
- [[cryptographic-algorithm-transitions]]
- [[overview]]

## Sources

- `wiki/raw/NIST Selects HQC as Fifth Algorithm for Post-Quantum Encryption.md` → [[source-nist-hqc-fifth-pq-encryption]]
