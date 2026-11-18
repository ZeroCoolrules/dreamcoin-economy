# DreamCoin Economy — Putting It Into Circulation

The process, in order. Do not skip a phase to save time; every skipped phase in a token launch
becomes a public incident later.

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

> **DECIDED 2026-09-23:** Dreamcadian (DCDN, `DreamCoin.sol`) launches first and alone, on **Base**
> (testnet: Base Sepolia, chainId 84532; mainnet: Base, chainId 8453). The other four tokens
> (Cherubyn, Scintrel, Smeltara, Custovyn) wait until DCDN has real holders. Still open: supply/allocation
> table, vesting contract, owner multisig (Safe) addresses.

## Phase 1 — Green test suite — ✅ CLOSED 2026-09-23

Results: 366 passing / 1 pending (non-bug: SparkCoin has no reentrancy hook) / 0 failing.
Coverage (production contracts): 98.3% lines, 87.6% branches, 100% functions — see coverage-final.txt.
Slither: 32 medium/high results, all triaged in SLITHER-TRIAGE.md (no unresolved real bugs).
Ignition modules `Dreamcadian` and `FullEconomy` deploy cleanly on local Hardhat network.
GC-08 note: Custovyn bonding now pays out from treasury — treasury must `approve()` GuardCoin for
exactly the bonding allocation (not MaxUint).


- `npx hardhat test` all green, every audit finding covered by a regression test.
- `npx hardhat coverage` — aim >90% line coverage on the token contracts.
- Static analysis: `slither .` and `solhint` clean or every warning explicitly triaged in writing.
- Gas report reviewed — no user-facing function near block gas limits.

## Phase 2 — Testnet deployment (Base Sepolia / Sepolia)

1. Deploy with the real deploy script you intend to use on mainnet (Hardhat Ignition), not manual calls.
2. Run every post-deploy owner call: `addOracle()` + `setOracleThreshold()` on GuardCoin,
   `addCollateralAsset(token, weight, priceFeed)` with real testnet Chainlink feeds, `setDreamToken()`
   on ForgeCoin, router wiring.
3. Verify contracts on the block explorer. Unverified source = nobody trusts it.
4. Run the full user journey against the testnet deployment from the actual front-end:
   mine → convert → stake → claim → unstake → transfer → governance vote.
5. Leave it running for at least a week and let real people poke it.

## Phase 3 — External audit + bug bounty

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

1. Deploy a **Gnosis Safe multisig** (3-of-5 minimum) on the launch chain.
2. `transferOwnership()` of every contract to the Safe. No EOA owners in production.
3. Put a **timelock** (24–48h) in front of the Safe for parameter changes so holders can see
   changes coming. GuardCoin already has a timelocked circuit-breaker override — mirror that pattern.
4. Document every privileged function and who can call it, publicly.
5. Pause/kill-switch procedure written and rehearsed: who calls `pause()`, from which device, at what signal.

## Phase 6 — Mainnet deployment

1. Deploy in the dependency order: tokens → StakingVault → TokenEconomyRouter → wiring calls.
2. Verify source on the explorer immediately.
3. Transfer ownership to the multisig. Confirm on-chain that no EOA retains privileges.
4. Mint/allocate per the Phase 0 allocation table. Send vesting allocations into the vesting contract.
5. Publish the address list in one canonical place (docs site + pinned socials). Scam clones appear
   within minutes of any launch; a canonical address page is the defense.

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
  oracle staleness, insurance-fund balance, supply changes.
- Dashboard for holders, liquidity depth, staked ratio.
- Incident runbook: detection → pause → communicate → patch → post-mortem. Write it before you need it.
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
