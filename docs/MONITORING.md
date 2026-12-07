# Monitoring & Alerting Spec (Tenderly / OpenZeppelin Defender Monitor)

Companion to `docs/PRIVILEGED-FUNCTIONS.md`. Response playbooks live in `docs/INCIDENT-RUNBOOK.md`. The quoted section names below match its headings.

**Every threshold number in this doc is `PROPOSED — owner must approve`.** Severity: **P1** = page on-call now · **P2** = notify channel, act same day · **P3** = log / dashboard only.

## Rollout priority

| Phase | Contracts | When |
|---|---|---|
| **Launch (DCDN-first)** | DreamCoin (DCDN) on Base (chain 8453), TimelockController, Gnosis Safe, any VestingWallet holding DCDN | **Must be live before DCDN launch** |
| Later | CupidCoin, SparkCoin, ForgeCoin, GuardCoin, StakingVault, TokenEconomyRouter | Enable each section when that contract deploys |

Known addresses: Base Sepolia DCDN v2 `0xc74708521D7c6155c0a79c7786D9faB47283341d` (staging monitors; v1 `0x0602…Bd66` retired 2026-12-07). Mainnet addresses: TBD — fill from `ignition/deployments/chain-8453/deployed_addresses.json` after deploy.

## How the hashes were produced

Signatures were parsed from the event declarations in `contracts/*.sol` and `node_modules/@openzeppelin/contracts` (v5.6.1), cross-checked against the compiled ABIs in `artifacts/` (all matched), and hashed with ethers v6 `id()`. Enum params encode as their ABI type (ForgeCoin `ActivityType` → `uint8`); structs would encode as tuples (no event here takes a struct). Reproduce any row:

```powershell
node -e "const {id}=require('ethers');['Transfer(address,address,uint256)','OwnershipTransferred(address,address)'].forEach(s=>console.log(id(s),s))"
```

DCDN unit conversion (18 decimals): 1 DCDN = `1e18` wei. 50,000 DCDN = `50000000000000000000000`; 189,000 = `189000000000000000000000`; 210,000 = `210000000000000000000000`.

---

## 1. Large transfers — DCDN (LAUNCH)

`Transfer(address,address,uint256)` — topic0 `0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef`

| Alert | Condition | Sev | Action |
|---|---|---|---|
| Whale transfer | `value >= 50,000 DCDN` (**PROPOSED — owner must approve**) | P2 | Identify parties; INCIDENT-RUNBOOK "Large transfer triage" |
| Treasury / devFund outflow | `from ∈ {treasury, devFund, Safe, Timelock}` and `value > 0` | P2 (P1 if `>= 50,000 DCDN`, **PROPOSED**) | Confirm against approved Safe tx; else "Treasury compromise" |
| Approaching max wallet | Post-tx `balanceOf(to) >= 189,000 DCDN` (90% of the 210,000 cap, **PROPOSED**) and `isExcludedFromLimits(to) == false` | P2 | Watchlist address |
| At / over max wallet | Post-tx `balanceOf(to) >= 210,000 DCDN` and `to` **not** excluded | **P1** | Should be impossible for plain transfers (reverts "DreamCoin: exceeds max wallet"); reachable only via mint (`claimLockedRewards` skips the check) or an exclusion being removed from a holder. "Anti-whale bypass" |
| Transfer into excluded address | `isExcludedFromLimits(to) == true` and `value >= 50,000 DCDN` (**PROPOSED**) | P2 | Excluded = treasury, devFund, minters, **and still the deployer EOA** (Sepolia `0xf574a2bae28c3906ec350619ac1bd08be88e04fe`) until cleared |
| Reverted max-wallet attempts | Failed tx with revert string `DreamCoin: exceeds max wallet`, `>= 5` in 10 min (**PROPOSED**) | P3 | Tenderly "failed transaction" alert; bot/sniper signal at launch |

Balance-based rows need a post-tx `balanceOf` read → Tenderly Web3 Action or Defender Action attached to the Transfer monitor.

---

## 2. Owner / admin activity

### 2a. Ownership (all contracts — DCDN at LAUNCH)

| Event | Signature | topic0 | Sev | Action |
|---|---|---|---|---|
| OwnershipTransferred | `OwnershipTransferred(address,address)` | `0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0` | **P1** (any; `newOwner == 0x0` = renounce) | Verify new owner == Timelock/Safe; else "Admin key compromise" |
| OwnershipTransferStarted (DCDN is Ownable2Step since DC-06; not the deployed Sepolia copy) | `OwnershipTransferStarted(address,address)` | `0x38d16b8cac22d99fc7c124b9cd0de2d3fa1faef420bfe791d8c362d765e22700` | **P1** | Verify pending owner before `acceptOwnership` |

### 2b. Admin events by contract

| Contract | Event signature | topic0 | Sev |
|---|---|---|---|
| **DreamCoin (LAUNCH)** | `MinterAdded(address)` | `0x6ae172837ea30b801fbfcdd4108aa1d5bf8ff775444fd70256b44e6bf3dfc3f6` | **P1** |
| **DreamCoin (LAUNCH)** | `MinterRemoved(address)` | `0xe94479a9f7e1952cc78f2d6baab678adc1b772d936c6583def489e524cb66692` | P2 |
| **DreamCoin (LAUNCH)** | `DevFundUpdated(address)` | `0x76238c711356e13e6b0a381b5c1103783d65515e5fc402cbd2266925fdddb3ef` | **P1** |
| **DreamCoin (LAUNCH)** | `MintingRenounced(address)` | `0xd5807edd20c8010ed67c4c3a417b1ae7c0e00178bc973020ff7b10b71722a543` | **P1** (irreversible — confirm intended) |
| CupidCoin | `QuorumUpdated(uint256)` | `0xf18f88786aae85a652aadb99a82462616489a33370c9bcc7b245906812ef7cd1` | P2 |
| CupidCoin | `AllowedTargetUpdated(address,bool)` | `0xa0a8236a39c9e79c2c39814563a83e040679f95d9a2ca65c8adefbf1ec32ca88` | **P1** (P1+ if `target == CupidCoin`) |
| CupidCoin | `EthWithdrawn(address,uint256)` | `0x8455ae6be5d92f1df1c3c1484388e247a36c7e60d72055ae216dbc258f257d4b` | P2 |
| CupidCoin | `ProposalCanceled(uint256)` | `0x789cf55be980739dad1d0699b93b58e806b51c9d96619bfa8fe0a28abaa7b30c` | P2 (owner veto if `tx.from` = owner path) |
| CupidCoin | `ProposalCreated(uint256,address,string)` | `0x7585f467599d0f008985f231af99293be388626ac16ca59505c2f8f88969cd63` | P2 |
| CupidCoin | `ProposalExecuted(uint256)` | `0x712ae1383f79ac853f8d882153778e0260ef8f03b504e2866e0593e04d2b291f` | P2 |
| SparkCoin | `MerchantTierVerified(address,uint256)` | `0x05c93c4d864a4eecce501f4e077df61a243d7f0e7bbefc7c6470a773498136a0` | P2 |
| SparkCoin | `KeeperAuthorized(address,bool)` | `0xd370523e7a29cc54b0e1e6b66ffeb47a2c0d6e37b090e2da19993c7282da39ac` | P2 |
| ForgeCoin | `SeasonStarted(string,uint256,uint256,uint256)` | `0xabd308819430319ae2296905ddd82ae43c2d2c64fed07da4aa9d048e5460013c` | P2 |
| ForgeCoin | `ConversionRateUpdated(uint256)` | `0x00b22dee8d85ff5215d4c68cdb3f5864f9e51f23b5c76363187afaacab3906e7` | **P1** |
| GuardCoin | `OracleAdded(address)` | `0x0047706786c922d17b39285dc59d696bafea72c0b003d3841ae1202076f4c2e4` | **P1** |
| GuardCoin | `OracleRemoved(address)` | `0x9c8e7d83025bef8a04c664b2f753f64b8814bdb7e27291d7e50935f18cc3c712` | **P1** |
| GuardCoin | `OracleThresholdUpdated(uint256)` | `0xc917344834963f708e4f38762ad03b3a6753664afad250e50da86f23ecf6c3e3` | **P1** |
| GuardCoin | `PriceFeedUpdated(address,address)` | `0xa8abe0398416476db5b05737cd4da3b3cbde5012d978a6a6c3fd49d321753536` | **P1** |
| GuardCoin | `CollateralAdded(address,uint256)` | `0x7dba1be544024070cd5eebfa8bdd80a8b198cea8058c7d3cc1f8dd36e41ab2f7` | P2 |
| GuardCoin | `CollateralRemoved(address)` | `0xd89d2ee68ab04dca0193f48a4aff55e20fa5ec0429a8a8c1c51b8dad6178a593` | **P1** (strands deposits) |
| GuardCoin | `CollateralRatioUpdated(uint256)` | `0xecb5db3eda2c602506d85855bdabdfd0ac10293b9932054f94e78dffbeaf414d` | P2 |
| GuardCoin | `InsurancePayout(uint256,uint256,string)` | `0xc3015e53963eac19ba2ae7c165c2c34b78c5a1137882fb474fab3684273ad89c` | P2 (P1 if > 1 per 24h, **PROPOSED**) |
| GuardCoin | `InsuranceFundDeposit(address,uint256)` | `0xddcfe9dfe3c32186ded358636a3e4607ce4ae9067f5eca4abb958467c50aefe5` | P3 |
| GuardCoin | `YieldDistributed(uint256)` / `Rebase(uint256)` | `0xe8ed0a697f15301f06fd3d30bc896682e7826c5397076a3eda05844cfc356480` / `0xafae32ce2847c13a56ab802c034c27d3c19f1d61be48c424c5df134145cd44d0` | **P1** (unbounded supply increase) |
| GuardCoin | `Approval(address,address,uint256)` where `owner == treasury`, `spender == GuardCoin` | `0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925` | **P1** if `value == 2^256-1` or `> 5,000,000 CSTV` (bonding allocation, **PROPOSED**) — see SLITHER-TRIAGE.md |
| StakingVault | `PoolAdded(address,uint256)` | `0x0c98febfffcec480c66a977e13f14bafdb5199ea9603591a0715b0cabe0c3ae2` | P2 (P1 if `allocPoint == 0`) |
| StakingVault | `RewardTokenAdded(address,uint256)` | `0x68e3e9397770d9dfa88c0953a34e1a70a05416b3895957f5b689787a920791c4` | P2 |
| StakingVault | `BoostApplied(address,uint256)` | `0x41bb54b16ba82493744ff6e451ebfe3b2b49ca827dd83839df16952c2c06ffdd` | P3 (P2 if caller is owner, not boost contract) |
| Router | `PoolCreated(address,address)` | `0x4f2ce4e40f623ca765fc0167a25cb7842ceaafb8d82d3dec26ca0d0e0d2d4896` | P2 |
| Router | `EmergencyWithdraw(address,address,uint256)` | `0xf24ef89f38eadc1bde50701ad6e4d6d11a2dc24f7cf834a486991f3883328504` | **P1** |
| Router | `ProtocolFeeCollected(address,uint256)` | `0x9f01c68c1df72199426e5dc03e009238218bf665f0fd62dc1a25b82c882d581b` | P3 |

### 2c. Admin functions that emit NO event — function-call monitors required

Monitor by selector on the target contract. **Caveat:** once owner = Timelock, these arrive as *internal* calls from `TimelockController.execute`. Confirm in staging (Base Sepolia) that your Tenderly / Defender function monitor fires on internal calls — do not assume it. Belt-and-braces: also alert on Timelock `CallScheduled`/`CallExecuted` whose `target` is the contract and whose `data[0:4]` equals the selector (§6).

| Contract | Function | Selector | Sev |
|---|---|---|---|
| **DreamCoin (LAUNCH)** | `setExcludedFromLimits(address,bool)` | `0x36fddb04` | **P1** |
| SparkCoin | `setTreasury(address)` | `0xf0f44260` | **P1** |
| SparkCoin | `setMerchantRewardsPool(address)` | `0x28297c84` | **P1** |
| SparkCoin | `distributeAirdrop(address[],uint256[])` | `0xdd924594` | **P1** (only `Transfer` events from treasury) |
| ForgeCoin | `setAuthorizedEarner(address,bool)` | `0x3550c4e5` | **P1** (grants mint) |
| ForgeCoin | `setDreamToken(address)` | `0xc4188c2d` | **P1** |
| ForgeCoin | `setActivityConfig(uint8,uint256,uint256,bool)` | `0xbdbe79c2` | P2 |
| ForgeCoin | `endSeason()` | `0x3dcdb672` | P3 |
| GuardCoin | `setPriceStalenessThreshold(uint256)` | `0x4915a858` | **P1** |
| GuardCoin | `setCircuitBreakerThreshold(uint256)` | `0x1c6aab15` | **P1** |
| StakingVault | `updateRewardRate(uint256,uint256)` | `0xb32534cf` | **P1** (can cause reserve brick) |
| StakingVault | `updateAllocPoint(address,uint256)` | `0x96f852cf` | **P1** (`totalAllocPoints → 0` bricks) |
| StakingVault | `setRewardTokenActive(uint256,bool)` | `0xd647f635` | P2 |
| StakingVault | `setAuthorizedBoostContract(address,bool)` | `0x2c8a0abd` | P2 |
| StakingVault | `setPerformanceFee(uint256)` | `0x70897b23` | P2 |
| StakingVault | `setTreasury(address)` | `0xf0f44260` | **P1** |
| StakingVault | `removeBoost(address)` | `0x0dbd526a` | P3 |
| Router | `setTreasury(address)` | `0xf0f44260` | **P1** |
| Router | `addSupportedToken(address)` | `0x6d69fcaf` | P2 |
| Router | `removeSupportedToken(address)` | `0x76319190` | P2 |

Action for all §2 P1s: confirm a matching approved Safe/Timelock proposal exists → if not, INCIDENT-RUNBOOK "Admin key compromise".

---

## 3. Pause events (OZ `Pausable` — StakingVault, TokenEconomyRouter only)

DCDN, CHRB, SCTL, SMLT, CSTV have **no** pause.

| Event | Signature | topic0 | Sev | Action |
|---|---|---|---|---|
| Paused | `Paused(address)` | `0x62e78cea01bee320cd4e420270b5ea74000d11b0c9f74754ebdbfc544b05a258` | **P1** | Confirm the incident that triggered it; INCIDENT-RUNBOOK "Pause procedure" |
| Unpaused | `Unpaused(address)` | `0x5db9ee0a495bf2e6ff9c91a7834c1ba4fdd244a5e8aa4e537bd38aeae4b073aa` | P2 | Confirm post-mortem sign-off |

---

## 4. Oracle staleness & circuit breaker (GuardCoin — later)

`priceStalenessThreshold` default **3600 s** (GuardCoin.sol L109); `_readPrice` reverts "Stale price" past it, which blocks `bond()` and `requestRedemption()`. `ORACLE_VOTE_WINDOW` 15 min; breaker trips at `circuitBreakerThreshold` (default 5000 = 50% drop), resets below half that.

| Alert | Source | Condition | Sev |
|---|---|---|---|
| Feed going stale | Off-chain poll of each `collateralAssets(i).priceFeed.latestRoundData().updatedAt` | `now - updatedAt > 0.75 × priceStalenessThreshold` (**PROPOSED**) | P2 |
| Feed stale (user flows blocked) | same | `now - updatedAt > priceStalenessThreshold` | **P1** |
| Invalid price | same | `answer <= 0` | **P1** |
| Oracle-vote liveness | poll `lastPriceCheck()` | `now - lastPriceCheck > 6 h` (**PROPOSED**) | P2 |
| Single-key breaker | poll `oracleThreshold()` / `oracleCount()` | `oracleThreshold < 2` after launch (**PROPOSED** min 2) | P2 |
| `CircuitBreakerTriggered(uint256)` | `0xb93e15598c0191b5e8ad4033b4bfb998a7c8ba85d6b77f9dce086455bd2e8e22` | any | **P1** |
| `CircuitBreakerReset()` | `0x749ce304ab81145be90b787a7777d030c801b4cfd19e6b30df21973a54ec004c` | any | P2 |
| `CircuitBreakerOverrideProposed(bool,uint256)` | `0x1f0317825ec0a8c66b18547c12d5ba8848e274e5115e4bc63e8dc2e16484f9d0` | any | **P1** (2-day window to react) |
| `CircuitBreakerOverrideExecuted(bool)` | `0x120db2f754045f5003cc4412de82efde04d94bd8725973208bee11fc79f3ee34` | any | **P1** |

Action: INCIDENT-RUNBOOK "Oracle failure / circuit breaker".

---

## 5. Supply changes

### 5a. DCDN (LAUNCH)

Mints happen only in the constructor (2,100,000 DCDN pre-mine to treasury) and `claimLockedRewards()`. Per `mine()` call with `miningPower <= 10000`, miner reward ≤ 49 DCDN pre-halving (98% of the 50 DCDN block reward) — anything larger means `miningPower > 10000`.

| Event | Signature | topic0 | Condition | Sev |
|---|---|---|---|---|
| Mint | `Transfer(address,address,uint256)` | `0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef` | `from == 0x0` **without** a `RewardsClaimed` in the same tx | **P1** (should be impossible) |
| Mint | same | same | `from == 0x0`, `value >= 10,000 DCDN` (**PROPOSED**) | P2 |
| BlockMined | `BlockMined(address,uint256,uint256)` | `0xfa067c77ed46ee3b681f9953a2c5a911a1c9a609235a10948d6387ae03a2497e` | `amount > currentBlockReward × 0.98` (i.e. `> 49 DCDN` pre-halving) | **P1** |
| BlockMined | same | same | `> 100` calls / hour (**PROPOSED**) — halving counts calls, not blocks | P2 |
| RewardsLocked | `RewardsLocked(address,uint256,uint256)` | `0xb4603da56f779dc7d5a4cac192483dfd64ab453c0a4bb04c2b3964ca67d5a11d` | `amount >= 1,000 DCDN` (**PROPOSED**) — 30-day lock is the detection window; tranches cannot be clawed back | **P1** |
| RewardsClaimed | `RewardsClaimed(address,uint256)` | `0xfc30cddea38e2bf4d6ea7d3f9ed3b6ad7f176419f4963bd81318067a4aee73fe` | `amount >= 10,000 DCDN` (**PROPOSED**) | P2 |
| HalvingOccurred | `HalvingOccurred(uint256,uint256)` | `0xde141711fef892cdaea55f1f6a85e241382fcefc69efdb496eff235992a18ed4` | any | P2 |
| MintingRenounced | `MintingRenounced(address)` | `0xd5807edd20c8010ed67c4c3a417b1ae7c0e00178bc973020ff7b10b71722a543` | any | **P1** |
| `pendingLockedRewards()` growth | poll (Defender Action / Tenderly Web3 Action) | `+ >= 5,000 DCDN` in 24 h (**PROPOSED**), or `remainingSupply()` drops `>= 1%` of `MAX_SUPPLY` (210,000 DCDN) in 24 h | **P1** |
| Burn tally | `Transfer` with `to == 0x0` / `totalBurned()` | dashboard only | P3 |

Action: INCIDENT-RUNBOOK "Unexpected mint / compromised minter" (lever = `removeMinter` via Timelock; already-locked tranches remain claimable after 30 days).

### 5b. Other tokens (later)

| Contract | Signal | Signature | topic0 | Sev |
|---|---|---|---|---|
| ForgeCoin | Mint via earner | `ActivityRewarded(address,uint8,uint256,uint256)` (`uint8` = `ActivityType` enum) | `0x62342680a27617d3f90cd55b5f4f4e7fd67ed79b547e98ec24055e69a6894774` | P3; P1 if total minted `> 500,000 SMLT` / 24 h (**PROPOSED**) |
| ForgeCoin | Achievement | `AchievementUnlocked(address,uint256)` | `0xecfcf3a608fefe3b6ea7d5efc965cfc3ad0043767f8618944c737253329892d7` | P3 |
| GuardCoin | Rebase | `Rebase(uint256)` | `0xafae32ce2847c13a56ab802c034c27d3c19f1d61be48c424c5df134145cd44d0` | **P1** |
| GuardCoin | Bond paid from treasury | `Bonded(address,uint256,uint256,uint256)` | `0xc579ae8f1f1c8088cfef60c0d3a6a4c68b47eae33a2546e5c1fa54a3d82e6829` | P3; P2 if `allowance(treasury, GuardCoin) < 10%` of initial (**PROPOSED**) |
| CupidCoin | Reward pool | poll `rewardPool()` | — | P2 at `< 5%` of 30,000,000 CHRB (**PROPOSED**) |
| SparkCoin | Cashback/merchant sources | poll `balanceOf(treasury)`, `balanceOf(merchantRewardsPool)` | — | **P1** if near 0 — fee-bearing transfers revert when cashback/reward legs fail |
| All ERC20s | Mint / burn | `Transfer` with `from == 0x0` / `to == 0x0` | `0xddf252ad…b3ef` | P3 dashboard |

---

## 6. TimelockController (OZ v5.6.1) — LAUNCH (owns DCDN)

Role hashes: `PROPOSER_ROLE` `0xb09aa5aeb3702cfd50b6b62bc4532604938f21248a27a1d5ca736082b6819cc1` · `EXECUTOR_ROLE` `0xd8aa0f3194971a2a116679f7c2090f6939c8d4e01a2a8d7e41d55e5351469e63` · `CANCELLER_ROLE` `0xfd643c72710c63c0180259aba6b2d05451e3591a24e58b62239378085726f783` · `DEFAULT_ADMIN_ROLE` `0x00…00`.

| Event | Signature | topic0 | Condition / Sev | Action |
|---|---|---|---|---|
| CallScheduled | `CallScheduled(bytes32,uint256,address,uint256,bytes,bytes32,uint256)` | `0x4cf4410cc57040e44862ef0f45f3dd5a5e02db8eb8add648d4b0e236f1d07dca` | Any: **P2**. **P1** if `data[0:4]` ∈ {`transferOwnership` `0xf2fde38b`, `renounceOwnership` `0x715018a6`, `addMinter` `0x983b2d56`, `setExcludedFromLimits` `0x36fddb04`, `setDevFund` `0xae4db919`, `renounceMinterRights` `0x70e9749a`, Timelock `updateDelay`, `grantRole`, `revokeRole`} or not matching a known Safe proposal | Verify vs Safe queue; cancel within 48h if unknown ("Malicious timelock proposal") |
| CallExecuted | `CallExecuted(bytes32,uint256,address,uint256,bytes)` | `0xc2617efa69bab66782fa219543714338489c4e9e178271560a91b82c3f612b58` | P2 | Confirm expected effect |
| CallSalt | `CallSalt(bytes32,bytes32)` | `0x20fda5fd27a1ea7bf5b9567f143ac5470bb059374a27e8f67cb44f946f6d0387` | P3 | — |
| Cancelled | `Cancelled(bytes32)` | `0xbaa1eb22f2a492ba1a5fea61b8df4d27c6c8b5f3971e63bb58fa14ff72eedb70` | P2 | Confirm who cancelled & why |
| MinDelayChange | `MinDelayChange(uint256,uint256)` | `0x11c24f4ead16507c69ac467fbd5e4eed5fb5c699626d2cc6d66421df253886d5` | **P1** (any; P1+ if `newDuration < 172800`) | — |
| RoleGranted | `RoleGranted(bytes32,address,address)` | `0x2f8788117e7eff1d82e926ec794901d17c78024a50270940304540a733656f0d` | **P1** | Expect only at deploy |
| RoleRevoked | `RoleRevoked(bytes32,address,address)` | `0xf6391f5c32d9c69d2a47ea670b442974b53935d1edc7fd64eb21e047a839171b` | **P1** (expected once: deployer renouncing admin) | — |
| RoleAdminChanged | `RoleAdminChanged(bytes32,bytes32,bytes32)` | `0xbd79b86ffe0ab8e8776151514217cd7cacd52c909f66475c3af44e129f0b00ff` | **P1** | — |

Also watch the Safe itself (Safe UI/Tenderly Safe integration): owner/threshold changes = **P1**.

---

## 7. Vesting (OZ `VestingWallet`)

| Event | Signature | topic0 | Sev |
|---|---|---|---|
| ERC20Released | `ERC20Released(address,uint256)` | `0xc0e523490dd523c33b1878c9eb14ff46991e3f5b2cd33710918618f2a39cba1b` | P2 (DCDN wallets at LAUNCH); P3 others |
| EtherReleased | `EtherReleased(uint256)` | `0xda9d4e5f101b8b9b1c5b76d0c5a9f7923571acfc02376aa076b75a8c080c956b` | P3 |
| OwnershipTransferred on the wallet (= beneficiary change; VestingWallet is `Ownable` in OZ 5) | `OwnershipTransferred(address,address)` | `0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0` | **P1** |

Also alert P2 on any DCDN `Transfer` *out* of a vesting wallet's beneficiary `>= 50,000 DCDN` (**PROPOSED**) — unlocked team tokens hitting the market. Vesting wallets holding > 210,000 DCDN must be in `isExcludedFromLimits` or funding transfers revert.

---

## 8. StakingVault reward-reserve depletion (later)

`_claimRewards` reverts "Insufficient reward reserve" when `rewardReserves[token] < pending`, and `unstake()` claims first → **a dry reserve locks user principal** (StakingVault.sol L232, L371, L382).

| Alert | Source | Condition | Sev | Action |
|---|---|---|---|---|
| Runway low | poll `rewardReserves(token)` ÷ (`rewardPerSecond × multiplier headroom`) per active reward token | `< 14 days` (**PROPOSED**) | P2 | Top up via `depositRewards` |
| Runway critical | same | `< 3 days` (**PROPOSED**) | **P1** | Top up or `setRewardTokenActive(i,false)` |
| Users blocked | Tenderly failed-tx alert, revert string `Insufficient reward reserve` | any | **P1** | INCIDENT-RUNBOOK "Staking funds stuck" |
| Reserve funded | `RewardsDeposited(address,uint256,uint256)` `0x6e8a19c7bcac2f8ca75d80a333a2cfffd851001c55ba805c58cc66c70d92bd74` | any | P3 | — |
| Claims | `RewardClaimed(address,address,address,uint256)` `0x2422cac5e23c46c890fdcf42d0c64757409df6832174df639337558f09d99c68` | single claim `> 1%` of reserve (**PROPOSED**) | P2 | — |
| Compounds | `RewardCompounded(address,address,uint256)` `0xbd5e0a4393e9fb29cebf96b3a9934a294bb77885f13377306693fd508588c53c` | dashboard | P3 | — |
| Rate / alloc changes | §2c selectors `0xb32534cf`, `0x96f852cf` | any | **P1** | Re-compute runway immediately |

Note: if DCDN is staked, the vault receives 1% less than it credits (DCDN burns on recipient) — add a P2 invariant check `DCDN.balanceOf(vault) >= Σ pool.totalStaked + rewardReserves[DCDN]`.

---

## Appendix — remaining event topics (P3 / dashboards)

| Contract | Signature | topic0 |
|---|---|---|
| All ERC20s | `Approval(address,address,uint256)` | `0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925` |
| All ERC20Permit | `EIP712DomainChanged()` | `0x0a6387c9ea3628b88a633bb4f3b151770f70085117a15f9bf3787cda53f13d31` |
| CupidCoin (ERC20Votes) | `DelegateChanged(address,address,address)` | `0x3134e8a2e6d97e929a7e54011ea5485d7d196dd5f0ba4d4ef95803e8e3fc257f` |
| CupidCoin (ERC20Votes) | `DelegateVotesChanged(address,uint256,uint256)` | `0xdec2bacdd2f05b59de34da9b523dff8be42e5e38e818c82fdb0bae774387a724` |
| CupidCoin | `Staked(address,uint256,uint256)` | `0x1449c6dd7851abc30abf37f57715f492010519147cc2652fbc38202c18a6ee90` |
| CupidCoin | `Unstaked(address,uint256,uint256)` | `0x7fc4727e062e336010f2c282598ef5f14facb3de68cf8195c2f23e1454b2b74e` |
| CupidCoin | `RewardClaimed(address,uint256)` | `0x106f923f993c2149d49b4255ff723acafa1f2d94393f561d3eda32ae348f7241` |
| CupidCoin | `VoteCast(uint256,address,bool,uint256)` | `0xcbdf6214089cba887ecbf35a0b6a734589959c9763342c756bb2a80ca2bc9f6e` |
| SparkCoin | `MerchantRegistered(address,uint256)` | `0x331b591cc0983cd9d399b50dbfa864f253f25c72e8eb5e3dec66264028a81298` |
| SparkCoin | `MerchantTierUpgraded(address,uint256)` | `0xd3c9db7c539188e25a3fe3af6856ce3049ca57eed6572cc3691759ef39cc0d34` |
| SparkCoin | `CashbackIssued(address,uint256,uint256)` | `0xf239ade070d5aecd5ed9631873a614aee83238cfb4ab7a1c282cb9d45e84db74` |
| SparkCoin | `MerchantRewardIssued(address,uint256,uint256)` | `0xcd6a0f75e58686b5caabd369372275f1b1457eae025add925f3b9135a2916005` |
| SparkCoin | `SubscriptionCreated(address,uint256,address,uint256)` | `0x2175d4b354c51bfa95a2778b9b4303595634d6a23d4fe0af3b6339f67ea7e2d1` |
| SparkCoin | `SubscriptionPaid(address,uint256,uint256)` | `0x6cd9d6bebf8cc2076dd424f83deb0559d8774d1c44178b4f676f9d50709fb1be` |
| SparkCoin | `SubscriptionFeeCharged(address,uint256,uint256,uint256,uint256)` | `0x5dcf5e7716fc2a80d454294bc47cc0b8c9a0fcdc495c808784649f18db4e1c56` |
| SparkCoin | `SubscriptionCanceled(address,uint256)` | `0x75703d723c382baf9126c0b27310a322412b9e2bbaf52e74afcf50b107a7905f` |
| SparkCoin | `BatchTransfer(address,uint256,uint256)` | `0x762d9d59f4cdcadad8125dfd5b9228c3f3710c17cd800b7e446f4bacba81a69f` |
| SparkCoin | `FeeReduced(address,uint256,uint256,uint256)` — declared, **never emitted** | `0xe57e02222e51f4b427f63e4b900aa6c07de010c4de6fc1cc7b4976daacfd3722` |
| ForgeCoin | `ConversionRequested(address,uint256,uint256,uint256)` | `0x34cf7edb588cdd2ebdda0eefdfea78163db496d4838f66277459781677623134` |
| ForgeCoin | `ConversionClaimed(address,uint256)` | `0xab039e40574df72f9a4350eb72c1ff64b028a8c27315d3fc27ded80b69c8abac` |
| ForgeCoin | `GuildCreated(uint256,string,address)` | `0x904702839547953faeb50d3bb98f52a1cdc21495c9717693baa55f24132e7201` |
| ForgeCoin | `GuildJoined(uint256,address)` | `0x9b79c5def735df34db48ded3e6b3440d0a8af1c85e7592123a4e33545a210317` |
| ForgeCoin | `GuildLeft(uint256,address)` | `0x8bb4a0512d2153ed35b7843b49b85422ecbcb1aa967a5c47beffb83d814fc790` |
| ForgeCoin | `GuildLeadershipTransferred(uint256,address,address)` | `0xcd688241e3cf12b48a92f464091e8432be2cb365011f37fd5535c6efee26c7d5` |
| ForgeCoin | `GuildDisbanded(uint256)` | `0xfe4f73e5beb149d32e89ae481aad80068b09d926189fe9a04824cd638af80469` |
| GuardCoin | `RedemptionRequested(address,address,uint256,uint256)` | `0x7d528c987b0f2890a799c1ea969946d039ab632beb136074586dfbcf72f5bdcc` |
| GuardCoin | `RedemptionFulfilled(address,address,uint256)` | `0x5d53cbc33a7907bbb994a766d82168f839ba122ca9937504d37dc3230e77c833` |
| GuardCoin | `PayoutClaimed(address,uint256)` | `0xec68461f5d4cc45c89e914cb8826a966c73dd35e5f97815ece0a01ffa4a025a6` |
| StakingVault | `Staked(address,address,uint256,uint256,uint256)` | `0xad3fa07f4195b47e64892eb944ecbfc253384053c119852bb2bcae484c2fcb69` |
| StakingVault | `Unstaked(address,address,uint256,uint256,uint256)` | `0x9ad65b6c7ddab48c57c60229304ab9d8a7726f680d2319c0704c705eb3f8c635` |
| StakingVault | `StakeSlotPruned(address,address,uint256)` | `0x1879f1a9c617c3b0ca146632c764c09b8a1a8c727ce078557c42374590b1183e` |
| Router | `Swap(address,address,address,uint256,uint256,uint256)` | `0xd6d34547c69c5ee3d2667625c188acf1006abb93e0ee7cf03925c67cf7760413` |
| Router | `LiquidityAdded(address,address,address,uint256,uint256,uint256)` | `0x43c967b388d3a4ccad3f7ab80167852e322e5a3fde9893f530252281b2ae8b70` |
| Router | `LiquidityRemoved(address,address,address,uint256,uint256,uint256)` | `0xd765e08eef31c0983ecca03ecd166297ac485ecd5dd69e291c848f0a020333c1` |
| Router | `PriceUpdated(address,address,uint256)` | `0xb71c154260e8508e211e2ace194becba2c6d7e727c3ed292fe4787458969cd10` |
