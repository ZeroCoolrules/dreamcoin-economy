# Privileged Functions Inventory

Source of truth: `contracts/*.sol` (production only; `contracts/test/` excluded), OpenZeppelin Contracts **5.6.1** (`node_modules/@openzeppelin/contracts`). Generated 2026-12-05 by reading every contract in full.

> **Line numbers:** `DreamCoin.sol` and `StakingVault.sol` changed after this inventory was drafted (DC-06 Ownable2Step, DC-07 tranche FIFO, SV-06 per-pool accumulator, SV-07 bounds check, named imports). Their `Lxxx` references are approximate, so find functions by name. The **gates and powers listed are current.** New in this branch and **not privileged**: `DreamCoin.claimLockedRewardsUpTo(uint256)` (self-claim). New privileged contracts: `TimelockController` (see GO-LIVE / Ignition `DreamcadianTimelock`), `DreamcadianVestingFactory.createVestingWallet` (`onlyOwner`, holder = Safe; can only *create* grants, never move or claw back tokens).

**Scope rule:** a function is listed if *any* caller restriction applies: `onlyOwner`, a custom modifier (`onlyMinter`, `onlyAuthorized`, `onlyAuthorizedOracle`), an inline `require(msg.sender == …)` / mapping check, or inherited `Ownable` functions. Pure user-self functions (e.g. ForgeCoin guild-leader actions, `cancelSubscription`) are not listed.

**Holder legend:** **T** = Safe 3-of-5 via TimelockController (48h `minDelay`) · **S** = Safe direct (emergency, no delay) · **C** = a specific contract · **Bot** = oracle/keeper bot EOA · **Nobody** = never call / leave empty.

---

## Summary

| Contract | Privileged fns | Has `pause()`? | Highest-risk powers |
|---|---|---|---|
| DreamCoin (DCDN) — **launches first** | 9 | **No** | `addMinter` → minter can reserve the *entire* remaining supply in one `mine()` call; `setExcludedFromLimits` (no event) |
| CupidCoin (CHRB) | 6 | No | `setAllowedTarget` (governance execution allowlist), `cancelProposal` (owner veto), `withdrawETH` |
| SparkCoin (SCTL) | 8 | No | `setTreasury` / `setMerchantRewardsPool` + `distributeAirdrop` → **owner can move any holder's SCTL** (see S-1) |
| ForgeCoin (SMLT) | 10 | No | `setAuthorizedEarner` → earners mint SMLT up to `MAX_SUPPLY`; `setDreamToken` |
| GuardCoin (CSTV) | 18 | No | `distributeYield` (unbounded rebase = de-facto mint), `setCollateralPriceFeed`, oracle-set control |
| StakingVault | 14 | Yes (OZ Pausable) | `updateRewardRate` / `updateAllocPoint` (retroactive, can brick `unstake`), `setTreasury` |
| TokenEconomyRouter | 9 | Yes (OZ Pausable) | `setTreasury` (redirects fees + emergency sweeps), `emergencyWithdraw` (non-pool tokens only) |
| **Total** | **74** | | |

### Functions that can mint, move user funds, or brick

| Effect | Functions |
|---|---|
| **Mint / inflate supply** | DreamCoin `mine` (minter), `addMinter`; ForgeCoin `rewardActivity` (earner), `setAuthorizedEarner`, `setActivityConfig`, `startSeason`; GuardCoin `distributeYield` (rebase raises every balance and `totalSupply()` with no cap) |
| **Move funds the caller does not own** | SparkCoin `distributeAirdrop` (moves from `treasury` with no approval), `setTreasury`/`setMerchantRewardsPool` (re-points those pull sources at *any* address); GuardCoin `bond`/`claimPayouts` pull from `treasury` via allowance (owner-influenced via `setCollateralRatio`/`setCollateralPriceFeed`/`distributeInsurancePayout`); CupidCoin `setAllowedTarget` (a passed proposal can make CupidCoin call an allowlisted target — never allowlist CupidCoin itself, it custodies staked principal + reward pool) |
| **Brick / DoS** | StakingVault `updateAllocPoint` (→ `totalAllocPoints == 0` = division by zero in `_updatePool`), `updateRewardRate` (reserve shortfall → `unstake` reverts); GuardCoin `setPriceStalenessThreshold` (tiny value → `bond`/`requestRedemption` revert "Stale price"), `removeCollateralAsset` (redemptions for that asset blocked); SparkCoin `setTreasury` (if new treasury lacks balance, every fee-bearing transfer reverts on cashback); any `renounceOwnership` |

### Emergency-only functions — should NOT sit behind the 48h timelock

| Function | Why |
|---|---|
| StakingVault `pause()` | Stops new `stake` only (`unstake`/claims stay open) — needs to be instant |
| TokenEconomyRouter `pause()` | Stops `swapExactTokensForTokens` and `addLiquidity` (`removeLiquidity` stays open) |
| StakingVault `setRewardTokenActive(i,false)` | Only owner lever to un-brick `unstake` if a reward reserve runs dry (see SV-1) |
| DreamCoin `removeMinter` | Only lever against a compromised minter (no pause exists); 48h delay is tolerable only because new rewards lock 30 days, but locked tranches **cannot be clawed back** |
| GuardCoin `proposeCircuitBreakerOverride` | Already has its own 2-day `OVERRIDE_TIMELOCK`; a 48h Timelock on top makes it ≥ 4 days |

> **Structural constraint — read before configuring the Timelock.** All seven contracts use OZ `Ownable`: **one** owner per contract. You cannot put `pause()` on "Safe direct" and everything else on "Safe via Timelock" for the same contract. Options: (a) owner = Timelock for contracts with no emergency levers (DCDN qualifies — it has no `pause()`), (b) owner = Safe directly for StakingVault / Router (accept no delay on *all* their admin functions), or (c) a code change adding a separate guardian/pauser role. The "Who should hold it" column below states the *desired* holder; where it says **S** on a contract owned by the Timelock, that desire is not achievable without (b) or (c). Same applies to TimelockController's `CANCELLER_ROLE` — grant it to the Safe so a malicious scheduled call can be cancelled inside the 48h window.

---

## DreamCoin (`contracts/DreamCoin.sol`) — name "Dreamcadian", symbol DCDN — 9 functions

Facts: `MAX_SUPPLY` 21,000,000 DCDN; max wallet = `MAX_SUPPLY * 100 / 10000` = **210,000 DCDN** (checked only on non-mint/non-burn transfers to non-excluded recipients, L285–292); 1% burn on every transfer (L301–307); **no `pause()`**; no blacklist; owner cannot move holder funds.

| Function (full signature) | Gate | What it does | Prod holder | Risk if misused |
|---|---|---|---|---|
| `mine(address to, uint256 miningPower) external returns (uint256)` L140 | `onlyMinter` (`isMinter[msg.sender]`, "DreamCoin: not authorized to mint") | Reserves `currentBlockReward * miningPower / 10000` as a 30-day locked tranche for `to` (98%) and `devFund` (2%); increments `pendingLockedRewards` | C (audited staking/game contract only) | **Mint.** `miningPower` is unbounded; reward is only capped at remaining headroom (L156–158), so one call can reserve all ~18.9M unminted DCDN. Halving counts `mine()` calls (`blocksMined % 1_051_200`, L238), not blocks — call spam accelerates halvings |
| `setDevFund(address _newDevFund) external` L340 | `onlyOwner` | Changes recipient of future 2% dev share. Emits `DevFundUpdated`. Existing tranches stay with the old address | T | Redirects 2% of all future emissions. New devFund is **not** auto-excluded from limits (irrelevant for mints, matters for later transfers in) |
| `addMinter(address _minter) external` L346 | `onlyOwner`; reverts "DreamCoin: minting renounced" after renounce | `isMinter = true` **and** `isExcludedFromLimits = true`. Emits `MinterAdded` | T | **Highest DCDN risk** — grants unlimited-to-cap mint (see `mine`) |
| `removeMinter(address _minter) external` L355 | `onlyOwner` | `isMinter = false`. Emits `MinterRemoved` | T (want S — see constraint) | Does **not** clear `isExcludedFromLimits` (removed minter keeps anti-whale exemption); does **not** cancel already-locked tranches |
| `setExcludedFromLimits(address account, bool excluded) external` L360 | `onlyOwner` | Toggles anti-whale exemption. **Emits no event** | T | Exempt address can exceed 210,000 DCDN. Un-excluding a whale does not shrink its balance. **Open item:** constructor set `isExcludedFromLimits[deployer] = true` (L125) and ownership handoff never clears it — on Base Sepolia deployer EOA `0xf574a2bae28c3906ec350619ac1bd08be88e04fe` is still exempt. Clear it (`setExcludedFromLimits(deployer,false)`) as part of the mainnet handoff |
| `renounceMinterRights() external` L369 | `onlyOwner`; "DreamCoin: already renounced" | Permanently sets `mintingRenounced`; blocks `mine` and `addMinter` forever. Emits `MintingRenounced` | T | Irreversible. Existing locked tranches remain claimable (`claimLockedRewards` still mints) |
| `transferOwnership(address newOwner) public` (OZ `Ownable2Step`, **DC-06**) | `onlyOwner` | **Nominates** `newOwner` as `pendingOwner()`; the current owner keeps full control until acceptance. Emits `OwnershipTransferStarted`. Re-calling replaces the nominee | T | A wrong nominee can no longer take control or brick admin; it can simply be re-nominated. **The deployed Base Sepolia contract is still 1-step** (redeploy needed) |
| `acceptOwnership() public` (OZ `Ownable2Step`, **DC-06**) | `msg.sender == pendingOwner()`, else `OwnableUnauthorizedAccount` | Completes the handoff. Emits `OwnershipTransferred` | The nominee (the Timelock, via a scheduled call) | None beyond the nomination itself |
| `renounceOwnership() public` (OZ `Ownable`) | `onlyOwner` | Owner → `address(0)`; also clears any `pendingOwner` | Nobody (unless after `renounceMinterRights` and a deliberate decision) | Freezes minter set: a later-compromised minter could **never** be removed |

---

## CupidCoin (`contracts/CupidCoin.sol`) — Cherubyn / CHRB — 6 functions

| Function (full signature) | Gate | What it does | Prod holder | Risk if misused |
|---|---|---|---|---|
| `cancelProposal(uint256 proposalId) external` L416 | inline `msg.sender == p.proposer \|\| msg.sender == owner()` ("Unauthorized") | Cancels any non-executed proposal. Emits `ProposalCanceled` | Proposer (self) / T for owner veto | Owner veto over governance. Note: no existence check — cancels unused IDs too |
| `setQuorumBps(uint256 newQuorumBps) external` L450 | `onlyOwner`; `MIN_QUORUM_BPS 100` ≤ x ≤ `MAX_QUORUM_BPS 5000` ("CupidCoin: quorum out of bounds") | Quorum = `quorumBps` of `sqrt(totalSupply())`, floor `sqrt(30,000e18)`. Emits `QuorumUpdated` | T | Raise to 50% → governance can't pass; lower to 1% → easier capture |
| `setAllowedTarget(address target, bool allowed) external` L457 | `onlyOwner`; non-zero | Allowlist of contracts proposals may call (checked at propose and execute). Emits `AllowedTargetUpdated` | T | **Allowlisting CupidCoin itself (or any token it holds) lets a passed proposal transfer the contract's CHRB = staked principal + reward pool.** Execute also forwards `values` ETH from contract balance |
| `withdrawETH(address payable to) external` L467 | `onlyOwner`; non-zero, balance > 0 | Sends **entire** ETH balance to `to`. Emits `EthWithdrawn` | T | Takes ETH that pending proposals may rely on for `values` |
| `transferOwnership(address)` (OZ) | `onlyOwner` | as DCDN | T | as DCDN |
| `renounceOwnership()` (OZ) | `onlyOwner` | Owner → 0 | Nobody | Allowlist + quorum frozen forever |

---

## SparkCoin (`contracts/SparkCoin.sol`) — Scintrel / SCTL — 8 functions

| Function (full signature) | Gate | What it does | Prod holder | Risk if misused |
|---|---|---|---|---|
| `processSubscription(address subscriber, uint256 subId) external` L352 | inline: subscriber, `sub.merchant`, or `authorizedKeepers[msg.sender]` ("SparkCoin: not authorized to process this subscription") | Pulls a due payment from subscriber (no allowance needed) | Bot (keeper) | Keeper can only trigger already-due payments; timing grief only |
| `verifyMerchantTier(address merchant, uint256 tier) external` L265 | `onlyOwner`; registered, `tier <= 3` | Sets merchant tier (up to Platinum 3x reward multiplier). Emits `MerchantTierVerified` | T | Inflates merchant rewards paid from `merchantRewardsPool` |
| `setTreasury(address _treasury) external` L509 | `onlyOwner`; non-zero | Changes fee sink **and cashback source**. **No event** | T | **S-1:** cashback (L445) and `distributeAirdrop` (L532) use internal `_transfer(treasury, …)` with **no allowance**. Pointing `treasury` at any holder lets the owner move that holder's SCTL. If new treasury balance < cashback, every fee-bearing transfer reverts |
| `setMerchantRewardsPool(address _pool) external` L514 | `onlyOwner`; non-zero | Changes merchant-reward source. **No event** | T | Same as S-1: rewards pulled via `_transfer(merchantRewardsPool, …)` (L454) without allowance; empty pool → transfers to registered merchants revert |
| `setAuthorizedKeeper(address keeper, bool authorized) external` L523 | `onlyOwner`; non-zero | Keeper allowlist. Emits `KeeperAuthorized` | T | Low |
| `distributeAirdrop(address[] calldata recipients, uint256[] calldata amounts) external` L529 | `onlyOwner`; lengths match | `_transfer(treasury, r[i], a[i])` — no approval from treasury, no length cap, no dedicated event (only `Transfer`) | T | **Moves treasury funds at will**; combined with `setTreasury` = arbitrary-holder drain |
| `transferOwnership(address)` (OZ) | `onlyOwner` | | T | |
| `renounceOwnership()` (OZ) | `onlyOwner` | | Nobody | Treasury/pool frozen; if they deplete, transfers brick permanently |

---

## ForgeCoin (`contracts/ForgeCoin.sol`) — Smeltara / SMLT — 10 functions

Constructor makes **`_treasury` an authorized earner** (L188) as well as `_initialEarningContract`.

| Function (full signature) | Gate | What it does | Prod holder | Risk if misused |
|---|---|---|---|---|
| `rewardActivity(address user, ActivityType activity, uint256 units) external returns (uint256)` L209 | `onlyAuthorized` (`authorizedEarners`, "ForgeCoin: unauthorized") | **`_mint`s** SMLT to `user`; capped per user at `DAILY_EARN_CAP` 1,000 SMLT/day, `MAX_MULTIPLIER` 5x, and `MAX_SUPPLY` | C (earning contract). Remove treasury from earners | **Mint.** Per-user cap only — a compromised earner can mint 1,000/day to unlimited fresh addresses until `MAX_SUPPLY` |
| `unlockAchievement(address user, uint256 achievementId) external` L305 | `onlyAuthorized`; id 1–31 | Sets achievement bit (+5–25% reward) | C | Reward boost |
| `startSeason(string calldata name, uint256 duration, uint256 multiplier) external` L573 | `onlyOwner`; `multiplier` 100–500 ("Multiplier 1x-5x"), `duration` ≤ 90 days | Seasonal multiplier (still capped by 5x total). Emits `SeasonStarted` | T | Emission spike up to 5x |
| `endSeason() external` L592 | `onlyOwner` | `currentSeason.active = false`. **No event** | T | Low |
| `setDreamToken(address _dreamToken) external` L598 | `onlyOwner`; non-zero | Token paid by `claimConversion`. **No event** | T | Changes the asset owed on *already-queued* conversions (amount fixed, token not) |
| `setConversionRate(uint256 _rate) external` L603 | `onlyOwner`; `> 0` | SMLT per DCDN for new requests. Emits `ConversionRateUpdated` | T | Rate 1 → DCDN payout 100x the default |
| `setActivityConfig(ActivityType activity, uint256 baseReward, uint256 maxDailyUnits, bool active) external` L609 | `onlyOwner`; **no bounds** | Reward per unit / daily units / on-off. **No event** | T | Raises emissions (still per-user 1,000/day); `maxDailyUnits = 0` makes that activity revert "Zero reward" |
| `setAuthorizedEarner(address earner, bool authorized) external` L618 | `onlyOwner`; non-zero | Earner allowlist. **No event** | T | **Grants mint rights** |
| `transferOwnership(address)` (OZ) | `onlyOwner` | | T | |
| `renounceOwnership()` (OZ) | `onlyOwner` | | Nobody | Earner set frozen |

---

## GuardCoin (`contracts/GuardCoin.sol`) — Custovyn / CSTV — 18 functions

Facts: all 10M CSTV minted in constructor (50% + 15% + 10% to `treasury`, 25% to the contract). `treasury` has **no setter**. `bond()` (L310) and `claimPayouts()` (L428) pull CSTV from `treasury` via `transferFrom` — **treasury must approve GuardCoin only the bonding allocation, never `MaxUint`** (SLITHER-TRIAGE.md). Both draw on the *same* allowance.

| Function (full signature) | Gate | What it does | Prod holder | Risk if misused |
|---|---|---|---|---|
| `checkCircuitBreaker(uint256 currentPrice) external` L460 | `onlyAuthorizedOracle` (`isOracle`, "GuardCoin: not oracle") | Vote; at `oracleThreshold` matching votes within 15 min, trips breaker (drop ≥ threshold → ratio 300%, `bond` blocked) or resets (drop < threshold/2) | Bot (≥ 3 independent oracle bots) | Constructor bootstraps **1 oracle, threshold 1** → a single key controls the breaker until `addOracle`/`setOracleThreshold` |
| `distributeInsurancePayout(uint256 amount, string calldata reason) external` L384 | `onlyOwner`; `amount <= insuranceFundBalance * 20%` ("Exceeds max payout") | Accrues reward-per-share; holders later claim from **treasury** allowance | T | 20% cap is per call, **no cooldown** — repeated calls drain the counter geometrically and consume the treasury allowance |
| `proposeCircuitBreakerOverride(bool activate) external` L505 | `onlyOwner` | Arms override, ETA = now + 2 days. Emits `CircuitBreakerOverrideProposed` | S (see constraint) | Re-proposing resets ETA; no cancel function |
| `executeCircuitBreakerOverride() external` L512 | `onlyOwner`; "No override pending", "Timelock active" | Applies override. Emits `CircuitBreakerOverrideExecuted` (+ Triggered/Reset) | S | Forces ratio 300%/200% |
| `addOracle(address oracle_) external` L531 | `onlyOwner` | Adds oracle. Emits `OracleAdded` | T | Oracle-set capture |
| `removeOracle(address oracle_) external` L539 | `onlyOwner`; `oracleCount - 1 >= oracleThreshold` ("Would break threshold") | Emits `OracleRemoved` | T | |
| `setOracleThreshold(uint256 threshold) external` L547 | `onlyOwner`; `0 < t <= oracleCount` | Emits `OracleThresholdUpdated` | T | Threshold 1 = single-key breaker |
| `distributeYield(uint256 yieldAmount) external` L559 | `onlyOwner`; `> 0` | Raises `index` → **every balance and `totalSupply()` grow**. Emits `YieldDistributed`, `Rebase` | T | **De-facto unlimited mint**: no cap, `totalSupply()` can exceed `MAX_SUPPLY`; no backing check |
| `addCollateralAsset(address token, uint256 weight, address priceFeed) external` L610 | `onlyOwner`; non-zero, not added | Emits `CollateralAdded`, `PriceFeedUpdated` | T | Bad token/feed → mispriced bonds. (`weight` is stored but unused in valuation) |
| `removeCollateralAsset(uint256 index_) external` L642 | `onlyOwner` | Swap-and-pop. Emits `CollateralRemoved` | T | **Brick:** deposits of that asset can no longer be redeemed (`requestRedemption` → "Invalid collateral"); no owner withdraw path either |
| `setCollateralRatio(uint256 ratio) external` L658 | `onlyOwner`; 15000–30000 ("Out of range") | Emits `CollateralRatioUpdated` | T | Sets CSTV-per-collateral for bonds **and** collateral-per-CSTV for redemptions (300% = redeemers get 3x value) |
| `setCollateralPriceFeed(address token, address priceFeed) external` L664 | `onlyOwner`; known token, non-zero | Emits `PriceFeedUpdated` | T | **Malicious feed = drain** (cheap bonds from treasury / over-paid redemptions) |
| `setPriceStalenessThreshold(uint256 seconds_) external` L673 | `onlyOwner`; `> 0`, **no upper bound** | Default 1 hour. **No event** | T | Huge → staleness check disabled; tiny → bond/redeem brick |
| `setOracle(address _oracle) external` L778 | `onlyOwner`; non-zero | Legacy alias of `addOracle` (adds, never replaces). Emits `OracleAdded` if new | T | Misleading name — does not remove the old oracle |
| `setCircuitBreakerThreshold(uint256 threshold) external` L787 | `onlyOwner`; `0 < t <= 8000` ("0-80%") | Default 5000 (50% drop). **No event** | T | 80% → breaker effectively never trips |
| `depositToInsuranceFund(uint256 amount) external` L800 | inline `msg.sender == owner() \|\| msg.sender == treasury` ("GuardCoin: not authorized") | Pulls CSTV into contract, `insuranceFundBalance += amount` | T / treasury Safe | Raises payout cap. Note: CSTV held by the contract (25% genesis + deposits) has **no outflow path** — payouts come from treasury |
| `transferOwnership(address)` (OZ) | `onlyOwner` | | T | |
| `renounceOwnership()` (OZ) | `onlyOwner` | | Nobody | Breaker override + oracle set frozen |

---

## StakingVault (`contracts/StakingVault.sol`) — 14 functions

Facts: OZ `Pausable` — `whenNotPaused` only on `stake` (L160). No owner path to withdraw principal or reward reserves. `_claimRewards` **reverts** "Insufficient reward reserve" (L371, L382) and `unstake` calls it first (L232) → a dry reserve **locks principal** (SV-1). Fixed in this branch (not privileged, but relevant for the reward-rate admin levers): **SV-06**, where rewards are now accounted per pool (they previously leaked across pools: 2 equal pools paid 1.5x emission), and **SV-07** (`pendingRewards` bad index → "Bad index").

| Function (full signature) | Gate | What it does | Prod holder | Risk if misused |
|---|---|---|---|---|
| `applyBoost(address user, uint256 multiplier) external` L522 | inline `authorizedBoostContracts[msg.sender] \|\| msg.sender == owner()` ("Unauthorized"); 10000–20000 ("1x-2x range") | Emits `BoostApplied` | C (boost contract) | Up to 2x rewards for chosen users; faster reserve drain |
| `removeBoost(address user) external` L530 | same inline check | Resets to 1x. **No event** | C | Low |
| `addPool(address stakeToken, uint256 allocPoint) external` L537 | `onlyOwner`; non-zero, not active | Emits `PoolAdded` | T | First pool with `allocPoint 0` → div-by-zero in `_updatePool`. No way to deactivate a pool afterwards |
| `updateAllocPoint(address stakeToken, uint256 newAllocPoint) external` L556 | `onlyOwner`; pool active | **No event**; does **not** call `_updatePool` first (retroactive) | T | `totalAllocPoints → 0` = **brick** of stake/unstake/claim while reward tokens are active |
| `addRewardToken(address token, uint256 rewardPerSecond) external` L563 | `onlyOwner`; non-zero, not added | Emits `RewardTokenAdded` | T | Unfunded token → claims/unstake revert (SV-1) |
| `updateRewardRate(uint256 rewardIndex, uint256 newRate) external` L583 | `onlyOwner`; valid index | **No event**; not settled first (retroactive) | T | Rate > funded reserve → SV-1 brick |
| `setRewardTokenActive(uint256 rewardIndex, bool active) external` L588 | `onlyOwner`; valid index | **No event** | **S** (emergency un-brick) | Deactivation forfeits accrual while inactive |
| `setAuthorizedBoostContract(address contract_, bool authorized) external` L593 | `onlyOwner`; **no zero check** | **No event** | T | Grants boost power |
| `setPerformanceFee(uint256 fee) external` L597 | `onlyOwner`; `fee <= 2000` ("Max 20%") | Default 500 (5%). **No event** | T | Up to 20% of rewards to treasury |
| `setTreasury(address _treasury) external` L602 | `onlyOwner`; non-zero | Penalty + fee sink. **No event** | T | Redirects early-exit penalties (≤ 25%) and fees |
| `pause() external` L622 | `onlyOwner` | OZ `_pause` (stake only). Emits `Paused` | **S** | Low (exits stay open) |
| `unpause() external` L626 | `onlyOwner` | Emits `Unpaused` | T (or S) | |
| `transferOwnership(address)` (OZ) | `onlyOwner` | | T / S per constraint | |
| `renounceOwnership()` (OZ) | `onlyOwner` | | Nobody | No un-brick lever ever again |

---

## TokenEconomyRouter (`contracts/TokenEconomyRouter.sol`) — 9 functions

Facts: OZ `Pausable` — `whenNotPaused` on `addLiquidity` (L250) and `swapExactTokensForTokens` (L370); `removeLiquidity` always open. `collectProtocolFees` (L692) is **permissionless** (pays `treasury`). No function can set `pool.active = false`.

| Function (full signature) | Gate | What it does | Prod holder | Risk if misused |
|---|---|---|---|---|
| `createPool(address token0, address token1) external returns (bool)` L198 | `onlyOwner`; both supported, new pair | Emits `PoolCreated`; marks both as `isPoolToken` | T | Low |
| `addSupportedToken(address token) external` L703 | `onlyOwner`; non-zero, new | **No event** | T | Fee-on-transfer tokens (DCDN 1% burn, CHRB 0.5%, SCTL fee) break reserve accounting |
| `removeSupportedToken(address token) external` L711 | `onlyOwner` | **No event**; existing pools keep trading | T | Cosmetic only — misleading as an emergency lever |
| `setTreasury(address _treasury) external` L716 | `onlyOwner`; non-zero | **No event** | T | Redirects all future protocol fees and `emergencyWithdraw` output |
| `pause() external` L721 | `onlyOwner` | Emits `Paused` | **S** | Low |
| `unpause() external` L725 | `onlyOwner` | Emits `Unpaused` | T (or S) | |
| `emergencyWithdraw(address token, uint256 amount) external` L806 | `onlyOwner` + `whenPaused`; `!isPoolToken[token]` ("Cannot withdraw pool token") | Sends stray non-pool token to `treasury`. Emits `EmergencyWithdraw` | S | Cannot touch pool tokens; combined with `setTreasury` can route strays anywhere |
| `transferOwnership(address)` (OZ) | `onlyOwner` | | T / S per constraint | |
| `renounceOwnership()` (OZ) | `onlyOwner` | | Nobody | No pause ever again |

---

## Open items / ambiguities

1. **DCDN deployer exemption** — clear `isExcludedFromLimits[deployer]` at handoff (Sepolia: `0xf574a2bae28c3906ec350619ac1bd08be88e04fe` still exempt). Also review exemptions inherited by removed minters.
2. **Contracts that must hold > 210,000 DCDN** (StakingVault, Router, ForgeCoin conversion float, Safe/Timelock if they custody DCDN) need `setExcludedFromLimits(x,true)`; all of them also receive 1% less than sent (burn on recipient), which StakingVault/Router do not account for.
3. **Single-owner constraint** vs. "emergency direct" — needs a decision (see Summary).
4. ForgeCoin's 45% genesis reserve minted to `address(this)` (L183) has no function that spends it; `rewardActivity` mints fresh supply instead. Intentional? Confirm with tokenomics owner.
5. `SparkCoin.FeeReduced` event is declared but never emitted.
6. **Base Sepolia DCDN state differs from `ignition/parameters/baseSepolia.json`** (read-only check, 2026-12-05).
   `owner()` is `0xd8cb95124fbc5611Ad834ac3efDff85048FA0724`, a 171-byte contract (Safe-proxy-sized), set by
   `finalOwner` EOA `0x8567…A912` in tx `0x75c7c2c2bff82d47735b429b162d5f00b99f588cbb5299a0dacf6f28ab146d0c`
   (block 47,503,841). The full 2.1M pre-mine was moved from the treasury EOA to EOA `0xD76D7E9BD2537B140183Ca34A08c25ba1AC0f598`
   (now limit-exempt) in tx `0x991e5e3f3ee45ff76d60146201c3509b84d75725a17babefda786c4a08d00f99`. **Owner to confirm both were intended.**
