<!--
  CI-MAINTAINED — DO NOT EDIT BY HAND. Published by .github/workflows/ci.yml
  (publish-hash job) on every push to main whose program hash changed.
  The human-readable spec + reproduction guide lives on main at
  docs/PROGRAM-HASH.md.
-->

# Verifiable build — program hash (feeds #140 / G-3)

SHA-256 of the toolchain-reproducible `onchain_academy_pinocchio.so`,
published by CI so the deployed bytes can be independently verified.

```
f9e38ce9aa71a2b33f78a54708a26bbd686cac8b2267b773facfe4fcb86f7dde  onchain_academy_pinocchio.so
```

| Field | Value |
| --- | --- |
| Artifact | `onchain_academy_pinocchio.so` |
| Size (bytes) | `215568` |
| SHA-256 | `f9e38ce9aa71a2b33f78a54708a26bbd686cac8b2267b773facfe4fcb86f7dde` |
| Program ID | `7NeJaSRyb4Wxay3Tcd9bdpD7T3GWYUQSFyrhG8SgwE8V` |
| Solana | `3.1.10` |
| platform-tools | `v1.54` |
| Source commit | `76260b5c3c9797d10d42f5450a6e212c0189f8ec` |
| Build date | `2026-12-01T15:50:23-03:00` |

## Reproduce

```bash
cargo build-sbf --manifest-path onchain-academy/programs/onchain-academy-pinocchio/Cargo.toml --tools-version v1.54
sha256sum onchain-academy/target/deploy/onchain_academy_pinocchio.so
```

## Verify against the deployed program

```bash
solana program dump 7NeJaSRyb4Wxay3Tcd9bdpD7T3GWYUQSFyrhG8SgwE8V onchain.so
sha256sum onchain.so   # must equal the SHA-256 above
```
