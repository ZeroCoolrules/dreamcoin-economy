# Audit Scope — Dreamcadian (DCDN) first

Prepared 2026-12-05 for an external auditor. Vendor not chosen yet (**BLOCKED ON OWNER**; options in GO-LIVE-RUNBOOK Phase 3).

## 1. Codebase

| Item | Value |
|---|---|
| Repository | private GitHub repo (owner to grant access). Branch `bob/finish-dcdn` (see BOB-REPORT.md for the commit list) |
| Frozen commit for the audit | **BLOCKED ON OWNER**: tag it after this branch is reviewed and merged |
| Compiler | solc **0.8.24**, optimizer **200 runs**, `evmVersion: cancun`, **`viaIR: true`** (required: stack depth + OZ v5 `mcopy`) |
| Framework | Hardhat 2.29 + hardhat-toolbox 5, ethers v6, Hardhat Ignition |
| Dependencies | OpenZeppelin Contracts **5.6.1** (unmodified) |
| Target chain | **Base** (8453). Testnet: Base Sepolia (84532) |
| Upgradeability | **None.** All contracts are immutable; a fix = redeploy + migration |
| Run | `npm ci && npm test` (420 passing / 1 pending) · `npm run coverage` · `npm run lint` · `npm run gas` |

## 2. Scope

### Tier 1 — DCDN launch (review first; this is what goes to mainnet first, alone)

| File | nSLOC | What it is |
|---|---|---|
| `contracts/DreamCoin.sol` | **214** | DCDN ERC20 + Permit + Burnable, Ownable2Step. 10% pre-mine; rest via `mine()` by minters into 30-day locked tranches (FIFO); 1% burn on transfer; 210k max wallet; halving |
| `contracts/DreamcadianVesting.sol` | **47** | `DreamcadianVestingFactory`: owner-only registry that deploys one vesting wallet per grant |
| `contracts/DreamcadianVestingWallet.sol` | **14** | Thin wrapper: OZ `VestingWalletCliff` (cliff + linear). No custom math |
| `contracts/governance/TimelockImport.sol` | 2 | Import shim so OZ `TimelockController` gets an artifact. OZ code itself is not in scope, **its configuration is** |
| `ignition/modules/DreamcadianSecured.js`, `DreamcadianVesting.js`, `DreamcadianTimelock.js` | — | Deployment ordering, role wiring, handoff (please review as config) |
| **Total Tier 1** | **≈ 277** | |

### Tier 2 — later phases (only once DCDN has holders; can be a separate engagement)

| File | nSLOC |
|---|---|
| `contracts/StakingVault.sol` | 414 |
| `contracts/TokenEconomyRouter.sol` | 473 |
| `contracts/GuardCoin.sol` (Custovyn / CSTV) | 453 |
| `contracts/ForgeCoin.sol` (Smeltara / SMLT) | 383 |
| `contracts/CupidCoin.sol` (Cherubyn / CHRB) | 308 |
| `contracts/SparkCoin.sol` (Scintrel / SCTL) | 301 |
| **Total Tier 2** | **2,332** |

Out of scope: `contracts/test/**` (test doubles), OpenZeppelin library code, `scripts/**`.

nSLOC = non-blank, non-comment source lines (computed 2026-12-05).

## 3. Trust assumptions

| Actor | Trusted for | Can | Cannot |
|---|---|---|---|
| **Owner = TimelockController (48h)**, proposer/executor/canceller = Safe 3-of-5 | DCDN admin | add/remove minters, set dev fund, toggle max-wallet exemptions, renounce minting forever, transfer ownership (2-step) | move or burn anyone's DCDN; pause DCDN (no pause exists); mint directly; claw back locked tranches or vesting |
| **Minter(s)** (`isMinter`) | **Fully trusted for issuance.** Not behind the timelock | `mine(to, miningPower)` with **unbounded** `miningPower` (one call can reserve all remaining ~18.9M) | exceed MAX_SUPPLY (incl. pending locked rewards); get liquid tokens before 30 days |
| **devFund** | receives 2% of each mined reward (locked 30d) | claim its tranches | change its own address |
| **Treasury Safe** | holds the 2.1M pre-mine | fund vesting wallets / LP via plain transfers | — |
| **Vesting beneficiaries** | own their grant | `release()` (anyone can trigger; pays beneficiary), move grant with `transferOwnership` (OZ 1-step) | accelerate vesting |
| **Vesting factory owner (Safe)** | creates grants | `createVestingWallet` | touch any wallet after creation |
| Deployer EOA | only during the Ignition run | everything, until the timelock calls `acceptOwnership()` (≥ 48h after deploy) | — afterwards. `DreamcadianSecured` also removes the deployer's constructor max-wallet exemption |

## 4. Known issues — please do not re-report; do check our fixes

### 4a. Fixed in this branch (please review the fix)

| ID | Contract | Issue | Fix | Tests |
|---|---|---|---|---|
| **DC-07** (High) | DreamCoin | `mine()` re-scanned *all* pending tranches of `to` and `devFund` (`_earliestUnlock`): **~4.8k gas per unclaimed tranche**. The dev fund gets one tranche per `mine()` and can't claim for 30 days → ~3.5k mines in 30 days push `mine()` past a 16.7M per-tx gas cap → **issuance halts permanently** | FIFO with head index (tranches are appended in maturity order because the lock period is constant); O(1) `_earliestUnlock`; new bounded `claimLockedRewardsUpTo(n)` | `test/coverage/DreamCoin.branches.test.js` "DC-07" (gas flat at 5 vs 300 tranches, chunked claims, ordering invariant) + all original DC-01…05 tests unchanged |
| **DC-06** (Medium) | DreamCoin | 1-step `Ownable`: a typo'd `transferOwnership` loses admin forever | OZ `Ownable2Step` | `test/DreamcadianGovernance.test.js` |
| **SV-06** (High, multi-pool) | StakingVault | One reward accumulator per reward token **shared by all pools**, each pool adding `reward/pool.totalStaked` → cross-pool leakage; 2 equal pools paid **1.5x** the emission (drains reserve) | `poolAccRewardPerShare[pool][rewardIdx]`; old field kept as informational aggregate | `test/coverage/StakingVault.branches.test.js` "SV-06" (equal + asymmetric 3-pool) |
| **SV-07** (Low) | StakingVault | `pendingRewards()` panicked (0x32) on a bad index | `require(stakeIndex < length, "Bad index")` | same file, "SV-07" |

### 4b. Open, known, NOT fixed (decisions or redesign needed)

| ID | Contract | Issue | Status |
|---|---|---|---|
| K-1 | DreamCoin × StakingVault/Router | **DCDN is fee-on-transfer** (1% burned from the recipient). StakingVault and Router credit the full `amount`, so they are **insolvent from the first DCDN deposit**. Reproduced on a Base Sepolia fork: `scripts/user-journey.js` (vault holds 198, owes 200). Also: Uniswap v3 / Aerodrome CL don't support FoT tokens | Do not list DCDN in StakingVault/Router until they credit `balanceAfter - balanceBefore`. DEX choice **BLOCKED ON OWNER** |
| K-2 | DreamCoin | `miningPower` unbounded (minter = mint-all key) | Proposal E-1 in ALLOCATION.md, owner decision |
| K-3 | DreamCoin | Halving counts `mine()` calls, not time; at full power the 18.9M is exhausted after 378k calls, before the first halving (1,051,200) | Proposal E-3, owner decision |
| K-4 | DreamCoin | Burns lower `totalSupply()` and re-open mint headroom: MAX_SUPPLY caps outstanding supply, not cumulative issuance | Proposal E-2, owner decision. Test: "burn re-opens headroom" |
| K-5 | DreamCoin | After 65 halvings (reward = 1 wei) the next boundary's halving would make reward 0 → that `mine()` reverts → `blocksMined` can never pass it → issuance stops with supply left. Practically unreachable (~68M calls) | Documented by test |
| K-6 | DreamCoin | `removeMinter` leaves `isExcludedFromLimits[minter] = true`; constructor exempts the deployer | Runbook calls `setExcludedFromLimits(x,false)`; `DreamcadianSecured` clears the deployer |
| K-7 | DreamCoin | Mints (`claimLockedRewards`) skip the 210k max-wallet check, so a miner can exceed the cap through claims | By design? Owner to confirm |
| K-8 | GuardCoin | `bond()`/`claimPayouts()` pull CSTV from `treasury` via `transferFrom` (Slither arbitrary-send-erc20 ×2) | By design (GC-08); treasury must approve only the bonding allocation, never MaxUint. **Review requested (§5c)** |
| K-9 | all | Slither: 32 findings triaged | `SLITHER-TRIAGE.md` |
| K-10 | all | Solhint: 272 → 0 (fixed or triaged inline) | `SOLHINT-TRIAGE.md` |

Internal review also reported these Tier 2 items. They are **unverified**; please confirm or reject:
- SparkCoin: the owner can re-point `treasury` / `merchantRewardsPool`, and those are drawn from with internal `_transfer` (no allowance), so the owner can move any holder's SCTL.
- GuardCoin: `distributeYield` raises the rebase index with no cap, so `totalSupply()` can exceed `MAX_SUPPLY`.
- TokenEconomyRouter: the protocol fee is counted both in reserves and in `accruedProtocolFees`, while `collectProtocolFees` is permissionless.
- StakingVault: `updateAllocPoint` / `addPool(…, 0)` can make `totalAllocPoints == 0`, which divides by zero in `_updatePool`.
- ForgeCoin: the 45% genesis reserve is never spent.

Details in `docs/PRIVILEGED-FUNCTIONS.md`.

## 5. Areas we specifically want reviewed

### 5a. Divide-before-multiply in reward math (Slither: 16 instances, triaged as dust)
- `StakingVault._updatePool`: `reward = elapsed * rate`, then `reward * allocPoint / totalAllocPoints`, then `acc += reward * 1e18 / totalStaked`. The truncation happens before the 1e18 scaling. Is the per-update dust bounded, and can a griefer amplify it by poking `_updatePool` every block (stake/claim of a tiny position)?
- `StakingVault._claimRewards` / `pendingRewards`: `amount * acc / 1e18` → `* effectiveMultiplier / 10000` → fee `* performanceFee / 10000`. Does `pendingRewards()` always equal what a claim pays in the same block?
- `StakingVault.unstake` penalty: `timeProgress = elapsed * 1e4 / lockDuration`, then `amount * 2500 * (1e4 - progress) / 1e8`.
- `DreamCoin.mine`: `reward = currentBlockReward * miningPower / 1e4`, then `devShare = reward * 200 / 1e4` (rounds to 0 below 50 wei, tested).
- Also confirm the SV-06 fix: rounding dust per pool (our asymmetric 3-pool test sees ≤ 10 wei).

### 5b. Read-only reentrancy on views used by integrators
- StakingVault `pendingRewards`, `getAPY`, `getUserStakes` and Router reserve/price views (`getAmountOut`, TWAP) read state that is mid-update while an external token call is in flight (`_safeTransfer*` happens before some state writes in `unstake`, after in others). All state-changing entry points are `nonReentrant` (tested with a re-entrant token for stake/unstake/claimRewards/claimAllRewards/depositRewards), but **views aren't guarded**. Can a hook-bearing token (ERC777-style) make a third-party integrator read an inconsistent price/pending value?
- DreamCoin has no external calls in `mine`/`claimLockedRewards`; confirm `_update`'s auto-burn guard (`_burning` flag) can't be abused.

### 5c. GuardCoin treasury approval pattern
`bond()` and `claimPayouts()` do `IERC20(address(this)).safeTransferFrom(treasury, msg.sender, amount)`. The safety argument rests entirely
on the treasury's allowance to GuardCoin. Please assess: allowance sizing vs `setCollateralRatio` / `setCollateralPriceFeed` /
`distributeInsurancePayout` (owner levers that change how much is pulled); the shared allowance between bonds and payouts;
and whether a payout can be front-run to exhaust the allowance.

### 5d. DCDN-specific
- **DC-07 FIFO correctness:** the invariant "each user's tranche array is sorted by `unlockTime`" depends on `REWARD_LOCK_PERIOD` being constant and `block.timestamp` monotonic. Any path that breaks it? Is `claimLockedRewardsUpTo` correct at the boundaries (`maxTranches` ≥ remaining, `head == length`, re-use after full drain)?
- `pendingLockedRewards` accounting under partial claims (DC-01 invariant: `totalSupply() + pendingLockedRewards <= MAX_SUPPLY`).
- Interaction of the 1% burn with ERC20Permit / `transferFrom` paths and with the max-wallet pre-check (DC-04).
- Ignition `DreamcadianSecured`: ordering (exclusions before handoff), the window between deploy and the timelock's `acceptOwnership` (deployer still owner for ≥ 48h).

## 6. Deliverables we expect
Report with severity per finding → we fix with a regression test per finding → **fix review** by the same auditor → public report.
