# Dreamcadian (DCDN) — Canonical Addresses

> **This page is the single source of truth.** Any address not listed here is not ours.
> Scam clones appear within minutes of a launch. Always verify the contract address, not the name or symbol.
> Last updated: 2026-12-05.

## Base mainnet (chainId 8453) — NOT DEPLOYED

| Contract | Address | Verified | Deploy tx | Notes |
|---|---|---|---|---|
| Dreamcadian (DCDN) — `DreamCoin.sol` | _not deployed_ | | | Deploy with `ignition/modules/DreamcadianSecured.js` |
| TimelockController (owner of DCDN) | _not deployed_ | | | minDelay 48h |
| Safe 3-of-5 (proposer / executor / canceller) | _BLOCKED ON OWNER_ | | | |
| Treasury Safe (receives 2.1M pre-mine) | _BLOCKED ON OWNER_ | | | |
| DreamcadianVestingFactory | _not deployed_ | | | owner = Safe |
| Vesting — treasury | _not deployed_ | | | |
| Vesting — team | _not deployed_ | | | |
| Vesting — advisors | _not deployed_ | | | |
| Authorised minter | _BLOCKED ON OWNER_ | | | |
| DEX pool (DCDN/…) | _BLOCKED ON OWNER_ | | | must support fee-on-transfer (see ALLOCATION.md §4) |
| LP lock | _BLOCKED ON OWNER_ | | | |

Token metadata (once deployed): name `Dreamcadian`, symbol `DCDN`, decimals `18`, max supply `21,000,000`.

## Base Sepolia testnet (chainId 84532)

> Testnet only. **Testnet DCDN has no value.** This deployment is the **pre-DC-06/DC-07 bytecode** (1-step Ownable,
> O(n) `mine()` gas). A redeploy with `DreamcadianSecured` is needed to test the production admin model.

| Role / contract | Address | Type | Source |
|---|---|---|---|
| **Dreamcadian (DCDN)** | [`0x0602074976325a455BA3Fc53fD43294C5a3ABd66`](https://sepolia.basescan.org/address/0x0602074976325a455BA3Fc53fD43294C5a3ABd66) | contract | `ignition/deployments/chain-84532/deployed_addresses.json` |
| Deploy tx | [`0x9b2212ea…c165fc`](https://sepolia.basescan.org/tx/0x9b2212ea09d252401c1c61c9beb732fb7fe6a2fc9c61b1c2dcb7eba2f8c165fc) | block 47,334,963 | journal |
| `addMinter` tx | [`0xc74d59dd…00b62`](https://sepolia.basescan.org/tx/0xc74d59dd7f95bd99df87e5c475606d7db81f206df7af3d47b2f34dc313d00b62) | block 47,334,968 | journal |
| `transferOwnership` (handoff) tx | [`0x93bc3097…01040`](https://sepolia.basescan.org/tx/0x93bc3097b1736cebafc0ef5c86e6c6a7420eff106b6994bf442a78488af01040) | block 47,334,973 | journal |
| Deployer | `0xf574a2bae28c3906ec350619ac1bd08be88e04fe` | EOA | journal. **Still excluded from max-wallet cap** |
| devFund | `0x391F652bc3c948dBf7Bde95591eB9Dac13B18ea1` | | `baseSepolia.json` |
| treasury | `0x375CEf117533803cB287ad80Ddca179117e63BEE` | EOA | `baseSepolia.json`. Balance 0 (see below) |
| minter | `0x0Ec2924F933bbf4591157E7A500feCEf4e26653C` | EOA | `baseSepolia.json` (isMinter = true) |
| finalOwner (Ignition handoff target) | `0x856720DD7a807bE6ad69d97e164d049A4b80A912` | EOA | `baseSepolia.json`. **No longer owner** |
| **Current owner()** | `0xd8cb95124fbc5611Ad834ac3efDff85048FA0724` | contract, 171 bytes (Safe-proxy size) | on-chain read 2026-12-05. **Owner to confirm** |
| Owner change tx | [`0x75c7c2c2…146d0c`](https://sepolia.basescan.org/tx/0x75c7c2c2bff82d47735b429b162d5f00b99f588cbb5299a0dacf6f28ab146d0c) | block 47,503,841 | `OwnershipTransferred` log |
| Pre-mine holder | `0xD76D7E9BD2537B140183Ca34A08c25ba1AC0f598` | EOA, limit-exempt, 2,079,000 DCDN | on-chain read. **Owner to confirm** |
| Pre-mine move tx | [`0x991e5e3f…0f99`](https://sepolia.basescan.org/tx/0x991e5e3f3ee45ff76d60146201c3509b84d75725a17babefda786c4a08d00f99) | block 60,893,717 | `Transfer` log |

Verification status on Basescan: **not verified yet** (needs `BASESCAN_API_KEY`, then `npm run verify:sepolia`).
Re-check this page any time with `npm run smoke:sepolia` (read-only).

## Changelog

| Date | Change | By |
|---|---|---|
| 2026-09-26 | DCDN deployed on Base Sepolia via Ignition | deployer `0xf574…04fe` |
| 2026-12-05 | Page created; testnet owner change and pre-mine move discovered by read-only checks | bob/finish-dcdn |
