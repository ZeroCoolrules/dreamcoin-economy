# Stiletto (STLT) — Canonical Addresses

> **Rename 2026-12-12:** the token is now **Stiletto (STLT)**. The current testnet token is **v3** below (on-chain `Stiletto` / `STLT`).
> v1 and v2 were deployed under the previous name and still return `Dreamcadian` / `DCDN` on-chain: do not use them.

> **This page is the single source of truth.** Any address not listed here is not ours.
> Scam clones appear within minutes of a launch. Always verify the contract address, not the name or symbol.
> Last updated: 2026-12-13.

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

### v3 (current test token, Stiletto / STLT), deployed 2026-12-13, same bytecode as v2 except name/symbol

| Role / contract | Address / tx | Notes |
|---|---|---|
| **Stiletto (STLT) v3** | [`0x9348cA1F13446318409277171b0F32D3500635EB`](https://sepolia.basescan.org/address/0x9348cA1F13446318409277171b0F32D3500635EB#code) | verified: Basescan + Sourcify exact_match. Journal `ignition/deployments/stlt-v3-baseSepolia/`, params `ignition/parameters/baseSepolia-v3.json` |
| Deploy tx | `0xade1a10ddb631653df2458d1b08610047afafbb41adfde5a5388381b7e62356d` | block 70,992,222 |
| `addMinter` tx | `0xf7f0a8efbc86aa66d17e37bcfb4528a59f6a1ddf7f3b770135a521bf95c86bf3` | block 70,992,228, minter `0x0Ec2…653C` |
| `transferOwnership` (nominate Safe) tx | `0x197f40f98284252dd49dd3076958cb2a46f6c69c4078fdf2efff464bf85add3d` | block 70,992,234. pendingOwner = Safe `0xd8cb95124fbc5611Ad834ac3efDff85048FA0724` until it calls `acceptOwnership()` |
| Exempt owner's Base Account | `0x350ca94f8fdb3e805310ada66429efda697bba91d1b9b891dbfb0e003dfe98b9` | `0xd76d7e9bd2537b140183ca34a08c25ba1ac0f598` |
| Pre-mine treasury -> Base Account | `0x6147bcd959aeedfaf90a4afb605cd6c24a89137ccb4dfd9261c7121725f3d141` | block 70,992,343. 2,100,000 sent, 2,079,000 received (1% burn) |
| Remove deployer exemption | `0x3fc70086d308f651a938065290ee8a65c423fa4960516c55303556b16e9beeb6` | block 70,992,364. deployer no longer excluded |

v2 below (`0xc747…341d`) is superseded: kept for history, do not use.

### v2 (superseded, on-chain name Dreamcadian / DCDN), deployed 2026-12-07, DC-06 Ownable2Step + DC-07 bytecode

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
| 2026-12-13 | Stiletto (STLT) v3 deployed on Base Sepolia `0x9348…35EB`; pre-mine moved to owner Base Account; Safe nominated as owner | deployer `0xf574…04fe` |
