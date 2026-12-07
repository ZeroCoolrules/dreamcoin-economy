# Dreamcadian (DCDN) — Supply & Allocation (DRAFT)

> **STATUS: PROPOSED — owner must approve. Nothing in this file is decided.**
> Every number below marked **PROPOSED** is a starting point for discussion, drafted 2026-12-05.
> The only figures that are *facts* are the ones enforced by `contracts/DreamCoin.sol` and are marked **ON-CHAIN**.

---

## 1. What the contract enforces (ON-CHAIN, not up for debate without a code change)

| Item | Value | Source |
|---|---|---|
| `MAX_SUPPLY` | 21,000,000 DCDN | `DreamCoin.sol` constant |
| Pre-mine | 10% = **2,100,000 DCDN**, minted once in the constructor to `treasury` | constructor |
| Minable remainder | 90% = **18,900,000 DCDN**, only via `mine()` by authorised minters | `mine()` |
| Dev-fund share of each mined reward | 2% (locked 30 days, same as miner reward) | `DEV_FUND_RATE`, fix DC-05 |
| Miner share of each mined reward | 98% (locked 30 days per tranche) | `REWARD_LOCK_PERIOD` |
| Burn on every transfer | 1% of `amount`, taken from the **recipient** after receipt | `_update`, `BURN_RATE` |
| Max wallet (anti-whale) | 1% of MAX_SUPPLY = **210,000 DCDN** for any non-excluded recipient | `MAX_WALLET_PCT` |

### Mined supply split (ON-CHAIN ratios applied to the 18.9M)

| Recipient | Share | DCDN (if the full 18.9M is mined) |
|---|---|---|
| Miners (`mine(to, …)` recipients) | 98% | 18,522,000 |
| Dev fund (`devFund`) | 2% | 378,000 |
| **Total minable** | 100% | **18,900,000** |

---

## 2. Proposed split of the 2.1M pre-mine — **PROPOSED — owner must approve**

| Bucket | % of pre-mine | DCDN | % of MAX_SUPPLY | Custody | Vesting (PROPOSED) |
|---|---|---|---|---|---|
| DEX liquidity seed | 30% **PROPOSED** | 630,000 **PROPOSED** | 3.0% | Safe; LP tokens held by Safe or locked | None — but see §4 (fee-on-transfer) |
| Treasury / ecosystem ops | 25% **PROPOSED** | 525,000 **PROPOSED** | 2.5% | `DreamcadianVestingWallet` → beneficiary = Safe | 0 cliff, 24-month linear **PROPOSED** |
| Team | 20% **PROPOSED** | 420,000 **PROPOSED** | 2.0% | One `DreamcadianVestingWallet` per team member | 12-month cliff, 48-month total linear **PROPOSED** |
| Community rewards (StakingVault reserve, campaigns) | 15% **PROPOSED** | 315,000 **PROPOSED** | 1.5% | Safe; drip into `StakingVault.depositRewards()` | Released by Safe on a published schedule **PROPOSED** |
| Advisors | 5% **PROPOSED** | 105,000 **PROPOSED** | 0.5% | One `DreamcadianVestingWallet` per advisor | 6-month cliff, 24-month total linear **PROPOSED** |
| Audit / bug-bounty reserve | 5% **PROPOSED** | 105,000 **PROPOSED** | 0.5% | Safe | None — paid on demand **PROPOSED** |
| **Total** | **100%** | **2,100,000** | **10.0%** | | |

Per-person team / advisor amounts, names and addresses: **BLOCKED ON OWNER** (not guessed here).

### Full 21M picture — **PROPOSED — owner must approve** (pre-mine rows only; mined rows are ON-CHAIN ratios)

| Bucket | DCDN | % of 21M |
|---|---|---|
| Mined — miners (ON-CHAIN ratio) | 18,522,000 | 88.20% |
| Mined — dev fund (ON-CHAIN ratio) | 378,000 | 1.80% |
| Pre-mine — liquidity **PROPOSED** | 630,000 | 3.00% |
| Pre-mine — treasury (vested) **PROPOSED** | 525,000 | 2.50% |
| Pre-mine — team (vested) **PROPOSED** | 420,000 | 2.00% |
| Pre-mine — community rewards **PROPOSED** | 315,000 | 1.50% |
| Pre-mine — advisors (vested) **PROPOSED** | 105,000 | 0.50% |
| Pre-mine — audit / bounty **PROPOSED** | 105,000 | 0.50% |
| **Total** | **21,000,000** | **100%** |

---

## 3. Mechanics that change the real numbers (read before approving)

These come straight from the contract. They are why the table above is gross, not net.

1. **Each hop burns 1%.** Treasury → vesting wallet loses 1%, and vesting wallet → beneficiary loses another 1%.
   A 420,000 team allocation sent from the treasury lands as 415,800 in the vesting wallet.
   The beneficiary then receives ≈ 411,642 in total. Either gross up the transfers (send `amount / 0.99`) or accept the loss.
   **Decision needed — BLOCKED ON OWNER.**
2. **Max-wallet cap of 210,000.** Any recipient holding more than 210,000 DCDN must be excluded first with
   `setExcludedFromLimits(addr, true)`. That covers the vesting wallets for buckets over 210k, the DEX pool/pair contract,
   the StakingVault, and any beneficiary whose cumulative release crosses 210k.
   Every exclusion is an owner (timelock) call, so schedule them **before** funding.
3. **The halving schedule counts `mine()` calls, not chain blocks.** At full power (`miningPower = 10000` gives 50 DCDN),
   the 18.9M runs out after **378,000 calls**. The first halving only happens at call **1,051,200**,
   so it is never reached unless minters use fractional power. The real emission curve therefore depends
   entirely on the minter's off-chain policy.
4. **`miningPower` is uncapped.** One `mine(to, 10**30)` call reserves all remaining minable supply for one address.
   The existing coverage test demonstrates this. The minter key is therefore as powerful as a mint-everything key.
5. **Burns re-open mint headroom.** The cap check is `totalSupply() + pendingLockedRewards < MAX_SUPPLY`, and burning
   lowers `totalSupply()`. So 21M caps *outstanding* supply, not *cumulative issuance*. Burned tokens can be mined again,
   which weakens the "deflationary" claim in the contract NatSpec.

### Proposed economic changes — **PROPOSED — owner must approve** (none implemented)

| # | Proposal | Effect | Needs redeploy |
|---|---|---|---|
| E-1 | `require(miningPower <= DENOMINATOR)` in `mine()` | Max 50 DCDN per call, so the emission curve is enforced on-chain | Yes |
| E-2 | Track `totalMinted` (pre-mine + claimed + pending) and cap *that* at MAX_SUPPLY | Burns become permanently deflationary | Yes |
| E-3 | Re-base `HALVING_INTERVAL` on 18.9M ÷ realistic call cadence, or halve on cumulative minted thresholds | Halvings actually happen | Yes |
| E-4 | Clear `isExcludedFromLimits[deployer]` as part of the handoff (or add it to the Ignition handoff) | Deployer EOA does not keep anti-whale exemption | No (owner call) |

---

## 4. Liquidity warning — DCDN is a fee-on-transfer token

Because of the 1% burn on transfer, DCDN behaves as a **fee-on-transfer (FoT) token** to every DEX:

- **Uniswap v3 and Aerodrome Slipstream (concentrated liquidity) do not support FoT tokens.** Swaps will revert or misprice.
- v2-style pools (Uniswap v2, Aerodrome classic volatile pools) work only through the
  `…SupportingFeeOnTransferTokens` router functions, and front-ends must use those paths.
- The pool contract must be `setExcludedFromLimits` before seeding, or it can't hold more than 210k.

Pool choice, initial price and LP lock: **BLOCKED ON OWNER**.

---

## 5. Approval checklist (owner fills in)

- [ ] Pre-mine split percentages approved (or replaced)
- [ ] Vesting terms per bucket approved (cliff, duration, start date)
- [ ] Team / advisor names, addresses and per-person amounts supplied
- [ ] Decision on grossing up for the 1% transfer burn
- [ ] Decision on E-1 … E-4 (each needs a redeploy except E-4)
- [ ] DEX venue chosen with FoT support confirmed
- [ ] Published publicly together with `docs/ADDRESSES.md`
