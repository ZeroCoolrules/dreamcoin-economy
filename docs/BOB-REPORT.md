# bob/finish-dcdn — Final Report (2026-12-05)

**TL;DR**
- All 8 tasks done. Suite: **420 passing / 1 pending / 0 failing** (was 366). Lint: **0 warnings**. Coverage up on every contract touched.
- Found and fixed two High bugs:
  - **DC-07:** DCDN `mine()` gas grew without bound, which could permanently halt issuance.
  - **SV-06:** StakingVault leaked rewards across pools, paying 1.5x emission with two pools.
- Found but did **not** fix (needs owner decisions):
  - **DCDN is fee-on-transfer.** StakingVault and Router are insolvent with it, and Uniswap v3 / Aerodrome CL pools won't work.
  - **The Base Sepolia deployment no longer matches its params.** Ownership and the whole pre-mine moved after the deploy.
- **No git:** the working copy had no `.git` directory and git isn't installed, so I couldn't create the branch, commit, or open the draft PR. §1 gives the exact commit plan instead.

---

## 1. Tasks completed and commit plan

There are no commit hashes: this machine has no git and the folder is not a clone (see BLOCKED ON OWNER #1).
Apply as these commits, in order, on `bob/finish-dcdn` from `main@6e57700`:

| # | Commit message | Files |
|---|---|---|
| 1a | `fix(StakingVault): SV-07 pendingRewards reverts "Bad index" instead of panicking` | `contracts/StakingVault.sol` (bounds check), `test/coverage/StakingVault.branches.test.js` (SV-07 block) |
| 1b | `test: raise DreamCoin/StakingVault branch coverage; fix(StakingVault): SV-06 per-pool reward accounting` | `contracts/StakingVault.sol` (`poolAccRewardPerShare`), `contracts/test/StakingVaultReentrantERC20.sol`, `contracts/test/StakingVaultNoReturnERC20.sol`, `test/coverage/StakingVault.branches.test.js`, `test/coverage/DreamCoin.branches.test.js`, `coverage-final.txt`, `coverage-final.2026-09-23.txt` |
| 1c | `chore: add solhint (recommended), named imports, triage` | `.solhint.json`, `.solhintignore`, `SOLHINT-TRIAGE.md`, import lines + `SH-xx` markers in all 7 production contracts, `package.json`/`package-lock.json` (solhint 5.0.5) |
| 1d | `chore: hardhat-gas-reporter + >500k flagger` | `hardhat.config.js` (`gasReporter` key only; compiler settings untouched), `scripts/gas-report.js`, `gas-report.txt` |
| 1e | `chore: npm scripts` | `package.json` |
| 2 | `feat: DreamcadianVesting (OZ VestingWalletCliff wrapper + factory) + Ignition module` | `contracts/DreamcadianVestingWallet.sol`, `contracts/DreamcadianVesting.sol`, `ignition/modules/DreamcadianVesting.js`, `test/DreamcadianVesting.test.js`, `ignition/parameters/local.json`, `ignition/parameters/baseSepolia.example.json`, `ignition/parameters/vesting-funding.example.json`, `scripts/vesting-funding-batch.js`, `.gitignore` |
| 3 | `docs: PROPOSED DCDN allocation table` | `docs/ALLOCATION.md` |
| 4 | `feat: TimelockController + Safe wiring; DreamCoin Ownable2Step (DC-06); fix DC-07 tranche FIFO` | `contracts/DreamCoin.sol`, `contracts/governance/TimelockImport.sol`, `ignition/modules/DreamcadianTimelock.js`, `ignition/modules/DreamcadianSecured.js`, `ignition/modules/Dreamcadian.js` (comment only), `test/DreamcadianGovernance.test.js`, DC-07 block in `test/coverage/DreamCoin.branches.test.js` |
| 5 | `feat(scripts): verify/smoke for Base Sepolia, fork user journey` | `scripts/verify-sepolia.js`, `scripts/smoke-sepolia.js`, `scripts/user-journey.js` |
| 6 | `docs: privileged functions, incident runbook, monitoring, addresses` | `docs/PRIVILEGED-FUNCTIONS.md`, `docs/INCIDENT-RUNBOOK.md`, `docs/MONITORING.md`, `docs/ADDRESSES.md` |
| 7 | `docs: audit scope` | `docs/AUDIT-SCOPE.md` |
| 8 | `docs: runbook status, README, report` | `GO-LIVE-RUNBOOK.md`, `README.md`, `docs/BOB-REPORT.md` |

Not touched: `ignition/deployments/chain-84532/**` (all files still dated 2026-11-18), compiler settings, any `.env`.
No transaction was sent on any network. Base Sepolia was only *read* (`eth_call`/logs on the public RPC) and *forked locally*.

## 2. Results

### Tests: 420 passing / 1 pending / 0 failing (+54)
| New file | Tests | Covers |
|---|---|---|
| `test/DreamcadianVesting.test.js` | 15 | factory access control and registry, cliff, linear, partial claims, top-ups, beneficiary transfer, ETH, real DCDN (1% burn, 210k cap) |
| `test/DreamcadianGovernance.test.js` | 14 | Ownable2Step; the `DreamcadianSecured` Ignition module end to end; every DCDN owner function reverts for deployer/Safe/stranger after handoff and only succeeds via schedule → 48h → execute; cancel; minDelay floor; `updateDelay` self-only |
| `test/coverage/StakingVault.branches.test.js` | 15 | SV-07, re-entrancy on 5 entry points, boosts, fee=0, inactive token, USDT-style tokens, SV-06 |
| `test/coverage/DreamCoin.branches.test.js` | 10 | halving actually firing (previously untested) and its tail, dust dev share, burn re-opens headroom, DC-07 |

No existing test was modified, skipped or weakened. The 1 pending test is the pre-existing SparkCoin one.

### Coverage (production contracts, `npm run coverage`)
| Contract | Lines (before → after) | Branches (before → after) |
|---|---|---|
| **DreamCoin.sol** | 93.69 → **100** | 82.86 → **91.67** |
| **StakingVault.sol** | 99.02 → 99.04 | 83.33 → **92.86** |
| DreamcadianVesting.sol / VestingWallet.sol (new) | 100 / 100 | 100 / 100 |
| CupidCoin / SparkCoin / ForgeCoin / GuardCoin / Router | unchanged (96.91 / 97.76 / 99.45 / 100 / 98.68) | unchanged |
| **All production** | 98.30 → **98.88** | 87.61 → **89.82** (functions 100) |

DreamCoin's remaining uncovered branches are unreachable and listed in the header of `DreamCoin.branches.test.js`:
- `nonReentrant` else-arms on `mine()` and `claimLockedRewards()`, which make no external calls to re-enter from.
- The `minerReward > 0` else-arm.
- The claim-time cap re-check.
- The `currentBlockReward > 0` else-arm.

### Gas hotspots (`npm run gas` → `gas-report.txt`)
| Function | Max gas | Note |
|---|---|---|
| `TokenEconomyRouter.swapExactTokensForTokens` | **504,131** | **Only user-facing function > 500k.** Multi-hop route + TWAP ring-buffer writes; average 214k |
| `DreamcadianVestingFactory.createVestingWallet` | 662,648 | Admin only (deploys a contract); informational |
| `StakingVault.stake` / `unstake` / `claimRewards` | 380k / 351k / 373k | Scales with the number of reward tokens |
| `DreamCoin.mine` | 314k (avg 183k) | **Was unbounded** before DC-07: +4.8k gas per unclaimed tranche (≈ 4M at 800 tranches) |

## 3. Production contract changes and why

| ID | Contract | Change | Why |
|---|---|---|---|
| SV-07 | StakingVault | `require(stakeIndex < length, "Bad index")` in `pendingRewards` | Task 1a |
| **SV-06** | StakingVault | Per-pool reward accumulator `poolAccRewardPerShare[pool][i]` | **Bug found while writing coverage tests:** a single accumulator shared across pools paid 1.5x emission with 2 equal pools (test proved it before the fix). Global field still updated (informational) so the existing monotonicity test keeps its meaning |
| **DC-06** | DreamCoin | `Ownable` → `Ownable2Step` | Task 4: a typo'd 1-step handoff was unrecoverable (README warned about it). **Testnet deploy must be redeployed** to get it |
| **DC-07** | DreamCoin | Tranche FIFO (head index): O(1) `_earliestUnlock`; `getRewardTranches` returns pending only (oldest first); new `claimLockedRewardsUpTo(n)` | **Bug found via the gas report:** `mine()` looped over every pending tranche of `to` and the dev fund. About 3.5k mines in 30 days would exceed a 16.7M per-tx gas cap and halt issuance permanently. All original DC-01…05 tests pass unchanged |
| SH-09 | all 7 | Named imports (`import {X} from …`) + `Nonces` import in CupidCoin | Solhint `no-global-import`; compile-checked, no behaviour change |
| SH-xx | 6 contracts | `// solhint-disable-next-line <rule>` comments with triage IDs | Lint triage, comments only |

None of these change economics (supply, pre-mine, fees, halving, wallet limits). Economic issues found are written up as **proposals** in `docs/ALLOCATION.md` §3 (E-1…E-4), not implemented.

## 4. Findings that need a decision (not fixed)

1. **K-1: DCDN is fee-on-transfer (1% burn on receipt).**
   - StakingVault and Router credit the full amount, so they are **insolvent from the first DCDN deposit**. Reproduced on a Base Sepolia fork (`npm run journey:fork`).
   - Uniswap v3 and Aerodrome Slipstream don't support fee-on-transfer tokens.
   - Fix options: balance-delta accounting in vault/router, or an exemption mechanism for system contracts (economics change → owner).
2. **E-1…E-4 (ALLOCATION.md):**
   - `miningPower` is uncapped: the minter key is effectively a mint-everything key.
   - The halving is per `mine()` call and is never reached at full power.
   - Burns re-open mint headroom.
   - The deployer stays limit-exempt.
3. **Testnet state ≠ `baseSepolia.json`** (read-only checks):
   - `owner()` is `0xd8cb…0724`, a 171-byte contract that looks like a Safe proxy.
   - The full 2.1M pre-mine was sent from the treasury EOA to EOA `0xD76D…f598`.
   - Tx hashes are in `docs/ADDRESSES.md`. Please confirm both were intended; `npm run smoke:sepolia` fails the owner check until you do (set `EXPECTED_OWNER`).
4. **Single-owner constraint:** StakingVault and Router `pause()` can't be both instant (Safe) and behind the 48h timelock. Choose one, or add a guardian role.
5. **Unverified Tier 2 items** from the internal privileged-function review (SparkCoin owner pull, GuardCoin uncapped `distributeYield`, Router fee double-count, `totalAllocPoints == 0`). Listed in AUDIT-SCOPE §4b for the auditor.

## 5. BLOCKED ON OWNER

| # | Needed | For |
|---|---|---|
| 1 | **Git access**: this folder isn't a clone and git isn't installed. Create `bob/finish-dcdn` from `main@6e57700`, apply §1, push, open the draft PR (paste this file as the description) | branch, commits, PR |
| 2 | **Safe 3-of-5 address + signers** (mainnet and testnet) | `DreamcadianTimelock.safe`, `DreamcadianVesting.finalOwner` (placeholder is `0x…dEaD`) |
| 3 | **Treasury Safe address**; devFund; minter contract/address for mainnet | `DreamcadianSecured` params |
| 4 | **Allocation approval**: every number in `docs/ALLOCATION.md`, per-person team/advisor amounts and addresses, TGE date (`vestingStart`), gross-up for 1% burn yes/no | vesting params, `vesting-funding.example.json` |
| 5 | Decisions on **E-1…E-4** and **K-1** (each except E-4 needs a redeploy) | before audit freeze |
| 6 | Confirm the **testnet owner change** and **pre-mine move** were intended | `docs/ADDRESSES.md` |
| 7 | **`BASESCAN_API_KEY`** in the environment (never committed) | `npm run verify:sepolia` |
| 8 | Deployer key + explicit go-ahead for a **Base Sepolia redeploy** of `DreamcadianSecured` (new deployment id) | testing DC-06/07 + timelock + vesting on testnet |
| 9 | **Audit vendor** choice and budget; bug-bounty platform | Phase 3 |
| 10 | **Legal** opinion (staking-yield language) | Phase 4 |
| 11 | DEX venue that supports fee-on-transfer, initial price, LP lock | Phase 7 |
| 12 | Incident contact sheet (IC, signers, comms) | `docs/INCIDENT-RUNBOOK.md` §0 |
| 13 | Tenderly / Defender account; confirm the PROPOSED alert thresholds | `docs/MONITORING.md` |
| 14 | Re-run **Slither** on this branch (not installed here; Python 3.15 is present) | update `SLITHER-TRIAGE.md` |
| 15 | Approve the `npm audit` follow-up (60 advisories in dev tooling, untouched) | hygiene |

## 6. What I'd do next with more time

1. Fix K-1: balance-delta accounting in StakingVault (`received = balanceAfter - balanceBefore`) and Router, plus tests with DCDN as stake and reward token.
2. Implement E-1 (cap `miningPower`) and E-2 (`totalMinted` cap) behind owner approval, then redeploy DCDN to Base Sepolia with `DreamcadianSecured` and run the journey against the *real* testnet deployment (needs a key + go-ahead).
3. Add a guardian (pauser) role to StakingVault/Router so emergency pause can be instant while the rest sits behind the timelock.
4. Re-run Slither; add Foundry invariant/fuzz tests (DC-01 supply invariant, DC-07 ordering, SV-06 Σpaid ≤ emitted).
5. Verify the Tier 2 internal-review items and write failing tests for any that hold.
6. Replace the hand-rolled `_safeTransfer` helpers with OZ SafeERC20 and move to custom errors post-audit (SH-01, SH-07).
