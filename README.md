# Dreamcadian token economy — tests, coverage, deploy
```
npm ci
npm test                          # 420 passing, 1 pending
npm run coverage                  # 98.9% lines / 89.8% branches on production contracts (coverage-final.txt)
npm run lint                      # solhint, 0 warnings (SOLHINT-TRIAGE.md)
npm run gas                       # gas-report.txt + flags user-facing functions > 500k gas
slither . --filter-paths "node_modules|contracts/test" --exclude-informational --exclude-optimization --exclude-low

# Local deploy (production admin model: DCDN + vesting + 48h timelock)
npx hardhat ignition deploy ignition/modules/DreamcadianSecured.js --parameters ignition/parameters/local.json

# Base Sepolia — read-only / no keys
npm run smoke:sepolia             # read-only checks against 0x0602…Bd66
FORK_URL=https://sepolia.base.org npm run journey:fork   # mine→claim→transfer→stake→claim→unstake on a local fork
BASESCAN_API_KEY=... npm run verify:sepolia             # explorer verification (no transaction)
```
Docs: `docs/ALLOCATION.md` (PROPOSED), `docs/ADDRESSES.md`, `docs/PRIVILEGED-FUNCTIONS.md`, `docs/MONITORING.md`,
`docs/INCIDENT-RUNBOOK.md`, `docs/AUDIT-SCOPE.md`, `docs/BOB-REPORT.md`. Names: NAMES.md. Launch plan: GO-LIVE-RUNBOOK.md.
Static analysis: SLITHER-TRIAGE.md, SOLHINT-TRIAGE.md.

DreamCoin is **Ownable2Step** (DC-06): `transferOwnership` only nominates, and the nominee must `acceptOwnership()`.
The Base Sepolia deployment predates this (1-step) and needs a redeploy to match the current source.
