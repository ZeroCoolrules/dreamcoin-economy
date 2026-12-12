# Token rename — 2026-12-12: Dreamcadian (DCDN) → Stiletto (STLT)

`DreamCoin.sol` now has `ERC20("Stiletto", "STLT")` and `ERC20Permit("Stiletto")`, so the EIP-712 permit domain name is "Stiletto" too.
Renamed in source, tests, Ignition modules (`Stiletto`, `StilettoSecured`, `StilettoTimelock`, `StilettoVesting`), vesting contracts
(`StilettoVesting.sol`, `StilettoVestingWallet.sol`) and docs. The Solidity file and contract identifier `DreamCoin` are unchanged, as before.

Kept unchanged on purpose, because they are records of what is on-chain:
- `ignition/deployments/**` (v1 `chain-84532`, v2 `dcdn-v2-baseSepolia`), their parameter files `ignition/parameters/baseSepolia.json` and
  `baseSepolia-v2.json`, and the scripts that read them (`scripts/smoke-sepolia.js`, `scripts/verify-sepolia.js`).
- `docs/BOB-REPORT.md` (dated report) and the 2026-09-23 history below.
- Generated outputs (`coverage*.txt/json`, `gas-report.txt`): regenerate with `npm run coverage` / `npm run gas`.

The deployed Base Sepolia tokens (v1 `0x0602…Bd66`, v2 `0xc747…341d`) still return name "Dreamcadian" / symbol "DCDN"; ERC-20 name and
symbol are fixed at deploy. Stiletto needs a v3 testnet redeploy (see GO-LIVE-RUNBOOK.md).

Collision check 2026-12-12: CoinGecko search "stiletto" → no coins; "STLT" → no exact ticker (only XSTLTC, SORA Synthetic LTC);
DexScreener "STLT" → no pairs. Re-check the week of launch, and secure stiletto domains and handles before announcing.

---

# Token rename — 2026-09-23

Every original name collided with an existing token, so all five were replaced.
Checked against: CoinGecko full coin list (21,517 coins, exact name, name-substring and ticker match) + web search (DEX/Solana memecoins, CoinMarketCap, explorers).

| Solidity contract (unchanged) | Old name / ticker | Collision found | NEW name / ticker | Meaning |
|---|---|---|---|---|
| DreamCoin.sol | DreamCoin / DREAM | "dreamcoin" (DREAM) on CoinGecko + 4 other DREAM tickers | **Dreamcadian / DCDN** | your own company brand — you already own dreamcadian.com/.org/.xyz |
| CupidCoin.sol | CupidCoin / CUPID | Cupid Coin ($CUPID) Solana memecoin, cupidcoin.org, cupidsol.com | **Cherubyn / CHRB** | from *cherub* (Cupid's form) |
| SparkCoin.sol | SparkCoin / SPARK | "SPARK" (SPARK), "Spark" (SPK) | **Scintrel / SCTL** | from Latin *scintilla* = spark |
| ForgeCoin.sol | ForgeCoin / FORGE | ForgeAI, ForgeOracle (FORGE), $FORGE | **Smeltara / SMLT** | from *smelt* (forge work) |
| GuardCoin.sol | GuardCoin / GUARD | Guardian GUARD (GUARD) | **Custovyn / CSTV** | from Latin *custos* = guardian |

Rejected during checking (already taken or too close): Reveryn (reveryn.com is a live dream-dictionary brand), Scintara (.com/.io registered, .com parked for sale), Scintyn (too close to Scintyl/SCIN token), Somnyra (sleep app), Oniryx (IT firm), Lunaveil (Korean brand), Dreamcadia (another company's LLC + domain), Amorin, Somnara (SMNR taken), Somnia-like names, Oneirix (Oneirix Labs), Fornaxa (Fornax coin), Anvyra (domain/company registered 2026-09-11), Kindlra (Kindra), Emberly, Aegis-variants, FRNX / SCNT / RVN tickers.

Notes
- Only the on-chain ERC20 `name()` / `symbol()` and the EIP-712 permit domain name changed. Contract identifiers/file names were kept so tests, deploy scripts and history stay stable (documented reason, per dev rules).
- Near-matches to keep an eye on: "Smelt (SMELT)" small token exists (different name/ticker); "Cherub" is a hackathon DEX project, not a token. CHRB is also a US stock ticker (Charah Solutions) — irrelevant on-chain but worth knowing for SEO.
- A name check is a snapshot: new memecoins launch daily. Re-check CoinGecko/CMC + DexScreener the week of launch, and secure the domain + social handles NOW (cherubyn/scintrel/smeltara/custovyn .com + .io, @dreamcadian on X, Telegram, Discord). Consider a trademark filing (USPTO class 9/36) for Dreamcadian before public launch.

## Domain check (RDAP, 2026-09-23)
| Name | .com | .io |
|---|---|---|
| Dreamcadian | **owned by you** (GoDaddy) | free |
| Cherubyn | free | free |
| Scintrel | free | free |
| Smeltara | free | free |
| Custovyn | free | free |
GoDaddy's availability API refused access for this account (403), so this was checked via registry RDAP (404 = unregistered). Register them before announcing any name — squatters watch new token launches.
