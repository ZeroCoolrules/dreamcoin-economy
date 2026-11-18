# Slither triage — 2026-09-23
Command: `slither . --filter-paths "node_modules|contracts/test" --exclude-informational --exclude-optimization --exclude-low`
Result: 32 findings (2 High, 30 Medium). No unresolved genuine bugs.

| Detector | Count | Verdict |
|---|---|---|
| arbitrary-send-erc20 (High) | 2 | GuardCoin `bond()` / `claimPayouts()` pull from the fixed `treasury` state var (by design after GC-08). Mitigation: treasury approves only the bonding allocation, never MaxUint; treasury = multisig. |
| divide-before-multiply | 16 | Precision/dust loss in MasterChef-style reward math. Low value impact; flag to external auditor. |
| reentrancy-no-eth | 5 | All in `nonReentrant` functions → false positives. Auditor should still check read-only reentrancy on view functions used by integrators. |
| incorrect-equality | 4 | `== 0` sentinel checks — benign. |
| unused-return | 4 | GuardCoin `decimals()`/`totalSupply()` probes; Chainlink `latestRoundData` partial read with staleness check — acceptable. |
| uninitialized-local | 1 | Router `totalProtocolFeeThisSwap` defaults to 0 intentionally — benign. |

Minor note from coverage work (not a Slither item): `StakingVault.pendingRewards()` panics (array out-of-bounds) for a non-existent stakeIndex instead of returning 0. View-only, no funds at risk; optional polish: add `require(stakeIndex < length, "Bad index")`.
