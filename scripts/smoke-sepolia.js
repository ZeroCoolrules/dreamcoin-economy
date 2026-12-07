// READ-ONLY smoke test of the Base Sepolia DCDN deployment. Sends no transactions, needs no key.
//
//   npx hardhat run scripts/smoke-sepolia.js --network baseSepolia     (npm run smoke:sepolia)
//
// Uses the ABI frozen in ignition/deployments/chain-84532/ (the code actually deployed, which is
// the pre-DC-06 1-step Ownable version), and the expected roles from ignition/parameters/baseSepolia.json.
// Exit code 0 = all checks pass, 1 = at least one FAIL. WARN lines are findings, not failures.
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");

const ROOT = path.join(__dirname, "..");
const DEPLOY_DIR = path.join(ROOT, "ignition/deployments/chain-84532");
const E18 = 10n ** 18n;

const fmt = (wei) => {
  const s = hre.ethers.formatUnits(wei, 18);
  const [i, d = ""] = s.split(".");
  return `${Number(i).toLocaleString("en-US")}${d && d !== "0" ? "." + d.slice(0, 4) : ""} DCDN`;
};

async function main() {
  const { ethers } = hre;
  const net = await ethers.provider.getNetwork();
  if (Number(net.chainId) !== 84532) {
    throw new Error(`Expected Base Sepolia (84532), got ${net.chainId}. Use --network baseSepolia.`);
  }

  const address = JSON.parse(fs.readFileSync(path.join(DEPLOY_DIR, "deployed_addresses.json"), "utf8"))["Dreamcadian#DreamCoin"];
  const { abi } = JSON.parse(fs.readFileSync(path.join(DEPLOY_DIR, "artifacts/Dreamcadian#DreamCoin.json"), "utf8"));
  const p = JSON.parse(fs.readFileSync(path.join(ROOT, "ignition/parameters/baseSepolia.json"), "utf8")).Dreamcadian;
  const DEPLOYER = "0xf574a2bae28c3906ec350619ac1bd08be88e04fe"; // from journal.jsonl (`from` of every deploy tx)

  // Read-only: provider, never a signer.
  const dcdn = new ethers.Contract(address, abi, ethers.provider);
  let fails = 0;
  const check = (ok, label, detail = "") => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  — " + detail : ""}`);
    if (!ok) fails++;
  };
  const warn = (label) => console.log(`WARN  ${label}`);

  console.log(`DCDN smoke test @ ${address} (Base Sepolia, block ${await ethers.provider.getBlockNumber()})\n`);

  check((await ethers.provider.getCode(address)) !== "0x", "contract code present");

  const [name, symbol, decimals, totalSupply, maxSupply, remaining, pending, owner] = await Promise.all([
    dcdn.name(), dcdn.symbol(), dcdn.decimals(), dcdn.totalSupply(), dcdn.MAX_SUPPLY(),
    dcdn.remainingSupply(), dcdn.pendingLockedRewards(), dcdn.owner(),
  ]);
  check(name === "Dreamcadian", "name()", name);
  check(symbol === "DCDN", "symbol()", symbol);
  check(decimals === 18n, "decimals()", String(decimals));
  check(maxSupply === 21_000_000n * E18, "MAX_SUPPLY", fmt(maxSupply));
  check(totalSupply > 0n && totalSupply + pending <= maxSupply, "totalSupply() + pendingLockedRewards <= MAX_SUPPLY", fmt(totalSupply));
  check(remaining === maxSupply - totalSupply - pending, "remainingSupply() == MAX − totalSupply − pendingLockedRewards", fmt(remaining));
  console.log(`      pendingLockedRewards = ${fmt(pending)}`);

  // EXPECTED_OWNER lets the owner confirm a later, intentional handoff (e.g. to a Safe) without
  // editing the params file that records the original deploy.
  const expectedOwner = process.env.EXPECTED_OWNER || p.finalOwner;
  check(owner.toLowerCase() === expectedOwner.toLowerCase(),
    `owner() == ${process.env.EXPECTED_OWNER ? "EXPECTED_OWNER" : "finalOwner (baseSepolia.json)"}`,
    `on-chain ${owner}, expected ${expectedOwner}`);
  check(await dcdn.isMinter(p.minter), "minter is authorised (isMinter)", p.minter);
  check(!(await dcdn.mintingRenounced()), "mintingRenounced() == false");
  check((await dcdn.devFund()).toLowerCase() === p.devFund.toLowerCase(), "devFund() matches params", await dcdn.devFund());
  check((await dcdn.treasury()).toLowerCase() === p.treasury.toLowerCase(), "treasury() matches params", await dcdn.treasury());
  console.log(`      treasury balance = ${fmt(await dcdn.balanceOf(p.treasury))}`);

  // Findings that are not failures of the deploy itself.
  if (await dcdn.isMinter(DEPLOYER)) warn(`deployer ${DEPLOYER} is still a minter`);
  if (await dcdn.isExcludedFromLimits(DEPLOYER)) {
    warn(`deployer EOA ${DEPLOYER} is still excluded from the 210k max-wallet cap (constructor default; never cleared)`);
  }
  if (owner.toLowerCase() === DEPLOYER) warn("deployer is still owner");
  const ownerCode = await ethers.provider.getCode(owner);
  if (ownerCode === "0x") warn(`owner ${owner} is an EOA, not a Safe/timelock (acceptable on testnet only)`);
  else console.log(`      owner is a contract (${(ownerCode.length - 2) / 2} bytes${(ownerCode.length - 2) / 2 === 171 ? " — size matches a Gnosis Safe proxy" : ""})`);
  if ((await dcdn.balanceOf(p.treasury)) === 0n) warn(`treasury ${p.treasury} holds 0 DCDN — pre-mine has been moved out (confirm destination)`);
  const hasPending = abi.some((f) => f.name === "pendingOwner");
  if (!hasPending) warn("deployed bytecode is 1-step Ownable (pre DC-06) and has the O(n) mine() gas growth (pre DC-07) — redeploy needed");

  console.log(`\n${fails === 0 ? "ALL CHECKS PASSED" : `${fails} CHECK(S) FAILED`}`);
  if (fails) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e.message || e);
  process.exitCode = 1;
});
