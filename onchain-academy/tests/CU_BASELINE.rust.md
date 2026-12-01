# Per-instruction Compute-Unit (CU) Baseline — Rust differential harness (#141 / G-4)

Captured by the litesvm 0.12 (Agave 3.x) Rust harness (`tests/differential/tests/cu_budget.rs`) against a release SBF build of
the pinocchio program. Deterministic and crash-free on the CI runner — the
drift gate enforces it in the `Integration (pinocchio · LiteSVM)` job.

Regenerate: `CU_BASELINE_REGEN=1 cargo test --manifest-path tests/differential/Cargo.toml --test cu_budget`.

| Instruction                 |    CU |
| --------------------------- | ----: |
| initialize                  | 18780 |
| update_config (pause)       |   729 |
| update_config (resume)      |   727 |
| create_course               |  4620 |
| update_course               |  2860 |
| register_minter             |  4325 |
| update_minter               |  2608 |
| revoke_minter               |  2628 |
| enroll                      |  8975 |
| complete_lesson             |  7698 |
| finalize_course             |  8431 |
| reward_xp                   |  6107 |
| close_enrollment            |  4519 |
| create_achievement_type     | 11106 |
| award_achievement           | 36458 |
| deactivate_achievement_type |  2926 |
| issue_credential            | 31130 |
| upgrade_credential          | 37004 |
| close_course                |  8677 |

**Measured 19 transactions across all 18 instructions.** `update_config` is
measured for both pause and resume; every other instruction contributes one row.
