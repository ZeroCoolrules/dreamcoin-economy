# Dreamcadian token economy — tests, coverage, deploy
```
npm install
npx hardhat test                  # 366 passing, 1 pending
npx hardhat coverage              # 98.3% lines on production contracts
slither . --filter-paths "node_modules|contracts/test" --exclude-informational --exclude-optimization --exclude-low
npx hardhat ignition deploy ignition/modules/Dreamcadian.js --parameters ignition/parameters/local.json
# Base Sepolia (after filling baseSepolia.example.json → baseSepolia.json with real Safe addresses):
DEPLOYER_KEY=... BASE_SEPOLIA_RPC=... npx hardhat ignition deploy ignition/modules/Dreamcadian.js --network baseSepolia --parameters ignition/parameters/baseSepolia.json --verify
```
Token names: see NAMES.md. Launch plan: GO-LIVE-RUNBOOK.md. Static analysis: SLITHER-TRIAGE.md.
Owner transfer is 1-step Ownable — triple-check `finalOwner` before deploying.
