# DreamCoin Economy — Putting It Into Circulation

The process, in order. Do not skip a phase to save time; every skipped phase in a token launch
becomes a public incident later.

---

## Rename — 2026-12-12: token is now Stiletto (STLT)

Source, tests and modules renamed (see NAMES.md); 420 passing / 1 pending / 0 failing after the rename.
**Done 2026-12-13:** Stiletto v3 is live on Base Sepolia at `0x9348cA1F13446318409277171b0F32D3500635EB` (see docs/ADDRESSES.md). Steps:

1. `DEPLOYER_KEY=… npx hardhat ignition deploy ignition/modules/Stiletto.js --network baseSepolia --parameters ignition/parameters/baseSepolia-v3.json --deployment-id stlt-v3-baseSepolia --verify`
1b. Done: Base Account exempted, 2.1M pre-mine moved to it, deployer exemption removed.
2. **Pending, owner:** from the owner Safe (`0xd8cb…0724`), call `acceptOwnership()` on the new token (Ownable2Step).
3. Point the app (`ZeroCoolrules/STLT`, `config/DeploymentConfig.kt`) at the new address and deploy block, and update docs/ADDRESSES.md.

## Status update — 2026-12-05 (branch `bob/finish-dcdn`, details in docs/BOB-REPORT.md)

| Item | Status | Evidence |
|---|---|---|
| Tests green | ✅ 420 passing / 1 pending / 0 failing (was 366) | `npm test` |
| Coverage | ✅ prod contracts 98.88% lines / 89.82% branches / 100% funcs (was 98.30 / 87.61 / 100); DreamCoin 91.67% br, StakingVault 92.86% br | `coverage-final.txt` (old: `coverage-final.2026-09-23.txt`) |
| Solhint | ✅ 0 warnings (272 fixed or triaged) | `npm run lint`, `SOLHINT-TRIAGE.md` |
| Gas report | ✅ 1 user-facing fn > 500k: `TokenEconomyRouter.swapExactTokensForTokens` max 504k (multi-hop) | `npm run gas`, `gas-report.txt` |
| **New High fixed: DC-07** | ✅ `mine()` gas grew ~4.8k per unclaimed tranche → issuance could halt; now O(1) | `docs/AUDIT-SCOPE.md` §4a |
| **New High fixed: SV-06** | ✅ StakingVault cross-pool reward leakage (1.5x over-pay with 2 pools) | `docs/AUDIT-SCOPE.md` §4a |
| Ownable2Step (DC-06) | ✅ implemented + tested. **Sepolia deploy is pre-DC-06 → needs redeploy** | `test/StilettoGovernance.test.js` |
| Vesting contract | ✅ OZ VestingWalletCliff wrapper + factory + Ignition module | `contracts/StilettoVesting*.sol`, `test/StilettoVesting.test.js` |
| Timelock + Safe wiring | ✅ Ignition `StilettoSecured` (STLT → 48h Timelock, Safe = proposer/executor/canceller) | `ignition/modules/StilettoSecured.js` |
| Allocation table | 🟡 drafted, **PROPOSED — owner must approve** | `docs/ALLOCATION.md` |
| Testnet scripts | ✅ smoke (read-only), fork user-journey, verify (needs API key) | `scripts/` |
| **Open: STLT is fee-on-transfer** | ❌ StakingVault/Router insolvent with STLT; DEX must support FoT | `scripts/user-journey.js` output, AUDIT-SCOPE K-1 |
| **Open: Sepolia state ≠ params** | ❓ owner is now `0xd8cb…0724` (Safe-sized contract), pre-mine moved to EOA `0xD76D…f598` | `npm run smoke:sepolia`, `docs/ADDRESSES.md` |

---

## Phase 0 — Decide what "in circulation" means (before any code moves)

Write these down, publicly, and never change them silently:

- **Which of the 7 tokens actually launch.** Launching 5 tokens at once splits liquidity and
  attention. Recommendation: launch DreamCoin alone first, add the others as utility once the
  first has real holders.
- **Token supply and allocation table.** Total supply, team %, treasury %, liquidity %, rewards %.
- **Vesting.** Team and treasury allocations go into a vesting contract, not a hot wallet.
  Unvested team tokens are the single biggest trust signal.
- **Chain.** Ethereum mainnet is expensive and unforgiving; Base / Arbitrum / Polygon are the
  realistic choices for a consumer token economy. Must be Cancun-capable (all the above are).
- **Who holds the owner key.** See Phase 5 — this must be a multisig before launch.

> **DECIDED 2026-09-23:** Stiletto (STLT, `DreamCoin.sol`) launches first and alone, on **Base**
> (testnet: Base Sepolia, chainId 84532; mainnet: Base, chainId 8453). The other four tokens
> (Cherubyn, Scintrel, Smeltara, Custovyn) wait until STLT has real holders. Still open: supply/allocation
> table, vesting contract, owner multisig (Safe) addresses.
>
> **2026-12-05:** allocation table drafted (`docs/ALLOCATION.md`, all numbers PROPOSED, needs owner approval);
> vesting contract built and tested (`StilettoVestingWallet` + factory); Safe addresses still **BLOCKED ON OWNER**.

## Phase 1 — Green test suite — ✅ CLOSED 2026-09-23

Results: 366 passing / 1 pending (non-bug: SparkCoin has no reentrancy hook) / 0 failing.
Coverage (production contracts): 98.3% lines, 87.6% branches, 100% functions — see coverage-final.txt.
Slither: 32 medium/high results, all triaged in SLITHER-TRIAGE.md (no unresolved real bugs).
Ignition modules `Stiletto` and `FullEconomy` deploy cleanly on local Hardhat network.
GC-08 note: Custovyn bonding now pays out from treasury — treasury must `approve()` GuardCoin for
exactly the bonding allocation (not MaxUint).


- [x] `npx hardhat test` all green, every audit finding covered by a regression test. (2026-12-05: 420 passing, incl. DC-06/07, SV-06/07)
- [x] `npx hardhat coverage`: aim >90% line coverage on the token contracts. (2026-12-05: 98.88% lines, every prod contract ≥ 96.9%)
- [x] Static analysis: `slither .` and `solhint` clean or every warning explicitly triaged in writing. (2026-12-05: SOLHINT-TRIAGE.md, 0 warnings. Slither not re-run on this branch: Slither isn't installed on this machine, owner to re-run)
- [x] Gas report reviewed: no user-facing function near block gas limits. (2026-12-05: max user-facing 504k Router multi-hop swap; DC-07 removed the unbounded `mine()` growth)

## Phase 2 — Testnet deployment (Base Sepolia / Sepolia)

1. Deploy with the real deploy script you intend to use on mainnet (Hardhat Ignition), not manual calls.
2. Run every post-deploy owner call: `addOracle()` + `setOracleThreshold()` on GuardCoin,
   `addCollateralAsset(token, weight, priceFeed)` with real testnet Chainlink feeds, `setDreamToken()`
   on ForgeCoin, router wiring.
3. Verify contracts on the block explorer. Unverified source = nobody trusts it.
   *(2026-12-05: `npm run verify:sepolia` ready. It uses Ignition's frozen build-info because the repo source has moved on. **Needs `BASESCAN_API_KEY`.**)*
4. Run the full user journey against the testnet deployment from the actual front-end:
   mine → convert → stake → claim → unstake → transfer → governance vote.
   *(2026-12-05: contract-level journey mine → claim → transfer → stake → claim → unstake passes on a Base Sepolia **fork**
   via `scripts/user-journey.js`. It exposed K-1 (STLT fee-on-transfer breaks StakingVault). The front-end run is still to do.)*
5. Leave it running for at least a week and let real people poke it.
6. *(2026-12-05)* **Redeploy needed** to test the current source (Ownable2Step + DC-07) and the Timelock/vesting model:
   `StilettoSecured` with a new deployment id. Never edit `ignition/deployments/chain-84532/`.

## Phase 3 — External audit + bug bounty

- *(2026-12-05: scope doc ready, `docs/AUDIT-SCOPE.md`: Tier 1 STLT ≈ 277 nSLOC. Vendor choice BLOCKED ON OWNER.)*
- Paid review before any value is at risk. Realistic options by budget:
  **Cyfrin / CodeHawks or Sherlock contest** (cheapest credible), **OpenZeppelin**, **Trail of Bits** (top tier).
- Fix findings, then get a fix-review pass from the same auditor.
- Publish the report. An audited-and-published report is a marketing asset.
- Stand up an Immunefi (or self-hosted) bounty before launch, funded.

## Phase 4 — Legal / compliance sanity check

Get an actual securities lawyer to look at this before public sale. Specifics that matter:
does the token promise yield or returns (staking rewards + "insurance fund" language reads like
an investment contract), is there a public sale, are US persons included, KYC on any presale,
and what the marketing copy claims. This is the phase most likely to end a project retroactively.

## Phase 5 — Key management and admin hardening

1. Deploy a **Gnosis Safe multisig** (3-of-5 minimum) on the launch chain. *(BLOCKED ON OWNER: signers + address)*
2. `transferOwnership()` of every contract to the Safe. No EOA owners in production.
   *(2026-12-05: STLT → TimelockController in `StilettoSecured`; Ownable2Step means the timelock must `acceptOwnership()` via a scheduled call.)*
3. Put a **timelock** (24–48h) in front of the Safe for parameter changes so holders can see
   changes coming. GuardCoin already has a timelocked circuit-breaker override — mirror that pattern.
   *(2026-12-05: ✅ for STLT. OZ TimelockController, 48h, Safe = proposer/executor/canceller, no admin. Tests prove every
   STLT owner function reverts unless scheduled → 48h → executed. StakingVault/Router `pause()` can't be both instant and behind the
   timelock with single-owner Ownable: decision needed, see PRIVILEGED-FUNCTIONS.md.)*
4. Document every privileged function and who can call it, publicly. *(2026-12-05: ✅ `docs/PRIVILEGED-FUNCTIONS.md`, 74 functions)*
5. Pause/kill-switch procedure written and rehearsed: who calls `pause()`, from which device, at what signal.
   *(2026-12-05: written, `docs/INCIDENT-RUNBOOK.md`. Note **STLT has no pause**. Rehearsal and contact sheet: owner.)*

## Phase 6 — Mainnet deployment

1. Deploy in the dependency order: tokens → StakingVault → TokenEconomyRouter → wiring calls.
2. Verify source on the explorer immediately.
3. Transfer ownership to the multisig. Confirm on-chain that no EOA retains privileges.
4. Mint/allocate per the Phase 0 allocation table. Send vesting allocations into the vesting contract.
5. Publish the address list in one canonical place (docs site + pinned socials). Scam clones appear
   within minutes of any launch; a canonical address page is the defense. *(2026-12-05: template `docs/ADDRESSES.md`, testnet filled in)*

## Phase 7 — Liquidity (this is the actual "circulation" step)

1. Create the pool on a DEX (Uniswap v3 / Aerodrome on Base) — pick the initial price deliberately;
   it is your first valuation statement.
2. Seed meaningful liquidity. Thin liquidity = instant 90% wicks and dead charts.
3. **Lock or own the LP via the multisig.** Unlocked LP in an EOA is indistinguishable from a rug
   to anyone evaluating you.
4. Renounce or timelock mint authority if the supply is meant to be fixed; if not, say so explicitly.
5. Submit token metadata: CoinGecko, CoinMarketCap, Trust Wallet assets repo, chain token lists.
6. Only then consider a CEX listing conversation — they will ask for the audit, the liquidity, and holder count.

## Phase 8 — Monitoring and operations (day one onward)

- Tenderly or OpenZeppelin Defender alerts on: large transfers, owner function calls, pause events,
  oracle staleness, insurance-fund balance, supply changes. *(2026-12-05: spec with exact event signatures + topic0 hashes,
  `docs/MONITORING.md`. Setting up the alerts needs a Tenderly/Defender account: owner.)*
- Dashboard for holders, liquidity depth, staked ratio.
- Incident runbook: detection → pause → communicate → patch → post-mortem. Write it before you need it. *(2026-12-05: ✅ `docs/INCIDENT-RUNBOOK.md`)*
- Publish a changelog for every parameter change made via the multisig.

---

## Hard gates — do not pass without these

| Gate | Requirement |
|---|---|
| Tests | 100% of audit findings covered, suite green, >90% coverage |
| Audit | External report published, findings fixed and fix-reviewed |
| Keys | All contracts owned by a 3-of-5 multisig behind a timelock |
| Legal | Written opinion on token classification and sale structure |
| Liquidity | Seeded and LP locked/multisig-held |
| Transparency | Verified source, published addresses, published allocation and vesting |

## Realistic timeline

Tests + fixes 1–2 weeks · testnet soak 1–2 weeks · audit 2–6 weeks depending on vendor/queue ·
legal in parallel · launch prep 1 week. **Roughly 6–10 weeks from today to a defensible mainnet launch.**
Anything faster means one of the gates above got skipped.
