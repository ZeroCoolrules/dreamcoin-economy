# Stiletto (STLT) — Canonical Addresses

> **Rename 2026-12-12:** the token is now **Stiletto (STLT)**. The Base Sepolia deployments listed below (v1, v2)
> were deployed under the previous name and still return `name() = "Dreamcadian"`, `symbol() = "DCDN"` on-chain
> (ERC-20 name/symbol cannot change after deploy). A Stiletto v3 testnet redeploy is needed: see GO-LIVE-RUNBOOK.md.

> **This page is the single source of truth.** Any address not listed here is not ours.
> Scam clones appear within minutes of a launch. Always verify the contract address, not the name or symbol.
> Last updated: 2026-12-05.

## Base mainnet (chainId 8453) — NOT DEPLOYED

| Contract | Address | Verified | Deploy tx | Notes |
|---|---|---|---|---|
| Stiletto (STLT) — `DreamCoin.sol` | _not deployed_ | | | Deploy with `ignition/modules/StilettoSecured.js` |
| TimelockController (owner of STLT) | _not deployed_ | | | minDelay 48h |
| Safe 3-of-5 (proposer / executor / canceller) | _BLOCKED ON OWNER_ | | | |
| Treasury Safe (receives 2.1M pre-mine) | _BLOCKED ON OWNER_ | | | |
| StilettoVestingFactory | _not deployed_ | | | owner = Safe |
| Vesting — treasury | _not deployed_ | | | |
| Vesting — team | _not deployed_ | | | |
| Vesting — advisors | _not deployed_ | | | |
| Authorised minter | _BLOCKED ON OWNER_ | | | |
| DEX pool (STLT/…) | _BLOCKED ON OWNER_ | | | must support fee-on-transfer (see ALLOCATION.md §4) |
| LP lock | _BLOCKED ON OWNER_ | | | |

Token metadata (once deployed): name `Stiletto`, symbol `STLT`, decimals `18`, max supply `21,000,000`.

## Base Sepolia testnet (chainId 84532)

### v2 (current test token, on-chain name Dreamcadian / DCDN), deployed 2026-12-07, DC-06 Ownable2Step + DC-07 bytecode

| Role / contract | Address / tx | Notes |
|---|---|---|
| **v2 token (on-chain: Dreamcadian / DCDN)** | [`0xc74708521D7c6155c0a79c7786D9faB47283341d`](https://sepolia.basescan.org/address/0xc74708521D7c6155c0a79c7786D9faB47283341d#code) | verified: Basescan + Sourcify exact_match. Journal `ignition/deployments/dcdn-v2-baseSepolia/`, params `ignition/parameters/baseSepolia-v2.json` |
| Deploy tx | `0x8195d1d8312fc4b61343fcd5fa8497188d5c7284a81c90ad65e18e9524ebd0e4` | block 68,675,740 |
| `addMinter` tx | `0x5008ea6609b45c9f52a9d45eb123074dc5a67b3302cc9034a056aa690af09f7a` | block 68,675,746, minter `0x0Ec2…653C` |
| `transferOwnership` (nominate Safe) tx | `0x13625de88afa9dbcc0797fe496f2c2e06ff8ad24fa56d865ace83343bf81abcf` | block 68,675,753. pendingOwner = Safe `0xd8cb95124fbc5611Ad834ac3efDff85048FA0724` until it calls `acceptOwnership()` |
| Exempt owner's Base Account | `0xa1848a407c8d7e303a46f8cb5d70072075c7e89507c2f356cb685f565b323653` | `0xd76d7e9bd2537b140183ca34a08c25ba1ac0f598` |
| Pre-mine treasury -> Base Account | `0xf173ebb28af7273e5e6dbe1fb6517e985826930225d0376960a9a35989616555` | block 68,675,827. 2,100,000 sent, 2,079,000 received (1% burn) |
| Remove deployer exemption | `0x330427a1b95f6c08284798594eb0fc19472b1914380f6617bbc2084d210d7674` | deployer no longer excluded |

v1 below (`0x0602…Bd66`) is superseded: kept for history, do not use.

### v1 (superseded)

> Testnet only. **Testnet tokens have no value.** This deployment is the **pre-DC-06/DC-07 bytecode** (1-step Ownable,
> O(n) `mine()` gas). A redeploy with `StilettoSecured` is needed to test the production admin model.

| Role / contract | Address | Type | Source |
|---|---|---|---|
| **v1 token (on-chain: Dreamcadian / DCDN)** | [`0x0602074976325a455BA3Fc53fD43294C5a3ABd66`](https://sepolia.basescan.org/address/0x0602074976325a455BA3Fc53fD43294C5a3ABd66) | contract | `ignition/deployments/chain-84532/deployed_addresses.json` |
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
| 2026-09-26 | Dreamcadian (DCDN) deployed on Base Sepolia via Ignition | deployer `0xf574…04fe` |
| 2026-12-05 | Page created; testnet owner change and pre-mine move discovered by read-only checks | bob/finish-dcdn |
| 2026-12-12 | Token renamed to Stiletto (STLT) in source; existing testnet deployments keep the old on-chain name until the v3 redeploy | rename branch |
