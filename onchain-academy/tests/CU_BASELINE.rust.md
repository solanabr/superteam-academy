# Per-instruction Compute-Unit (CU) Baseline — Rust differential harness (#141 / G-4)

Captured by the litesvm 0.12 (Agave 3.x) Rust harness (`tests/differential/tests/cu_budget.rs`) against a release SBF build of
the pinocchio program. Deterministic and crash-free on the CI runner — the
drift gate enforces it in the `Integration (pinocchio · LiteSVM)` job.

Regenerate: `CU_BASELINE_REGEN=1 cargo test --manifest-path tests/differential/Cargo.toml --test cu_budget`.

| Instruction                 |    CU |
| --------------------------- | ----: |
| initialize                  | 18782 |
| update_config (pause)       |   720 |
| update_config (resume)      |   718 |
| create_course               |  4622 |
| update_course               |  2863 |
| register_minter             |  4321 |
| update_minter               |  2606 |
| revoke_minter               |  2628 |
| enroll                      |  8982 |
| complete_lesson             |  7703 |
| finalize_course             |  8438 |
| reward_xp                   |  6105 |
| close_enrollment            |  4524 |
| create_achievement_type     | 11108 |
| award_achievement           | 36445 |
| deactivate_achievement_type |  2930 |
| issue_credential            | 31135 |
| upgrade_credential          | 37009 |
| close_course                |  8680 |
| propose_authority           |  6937 |
| accept_authority            |  2418 |

**Measured 21 transactions across all 20 instructions.** `update_config` is
measured for both pause and resume; every other instruction contributes one row.
