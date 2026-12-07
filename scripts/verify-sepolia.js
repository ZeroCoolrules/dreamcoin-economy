// Verify the RETIRED v1 Base Sepolia DCDN (0x0602074976325a455BA3Fc53fD43294C5a3ABd66) on Basescan.
// v1 is already verified; v2 (0xc747…341d, deployment-id dcdn-v2-baseSepolia) was verified on 2026-12-07
// with `npx hardhat verify` + Sourcify v2. Kept for history.
//
//   BASESCAN_API_KEY=... npx hardhat run scripts/verify-sepolia.js --network baseSepolia
//   (npm run verify:sepolia)
//
// This is an explorer API call, NOT a transaction: no key/signer is needed or used.
//
// IMPORTANT: contracts/DreamCoin.sol in this repo has changed since the Sept 26 deploy
// (DC-06 Ownable2Step, DC-07 tranche FIFO). Verifying against today's sources would FAIL.
// So we verify with Ignition's own `ignition verify chain-84532`, which submits the exact
// solc input frozen in ignition/deployments/chain-84532/build-info/. Before that we prove the
// constructor args recorded in the journal equal ignition/parameters/baseSepolia.json.
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");

const EXPECTED_ADDRESS = "0x0602074976325a455BA3Fc53fD43294C5a3ABd66";
const DEPLOYMENT_ID = "chain-84532";
const ROOT = path.join(__dirname, "..");

function readJson(p) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, p), "utf8"));
}

function journalConstructorArgs() {
  const lines = fs
    .readFileSync(path.join(ROOT, "ignition/deployments", DEPLOYMENT_ID, "journal.jsonl"), "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const init = lines.find(
    (l) => l.type === "DEPLOYMENT_EXECUTION_STATE_INITIALIZE" && l.futureId === "Dreamcadian#DreamCoin"
  );
  if (!init) throw new Error("DreamCoin deployment not found in journal");
  return init.constructorArgs;
}

async function main() {
  const chainId = Number((await hre.ethers.provider.getNetwork()).chainId);
  if (chainId !== 84532) {
    throw new Error(`Refusing: expected Base Sepolia (84532), connected to chainId ${chainId}. Use --network baseSepolia.`);
  }

  const deployed = readJson(`ignition/deployments/${DEPLOYMENT_ID}/deployed_addresses.json`)["Dreamcadian#DreamCoin"];
  if (deployed.toLowerCase() !== EXPECTED_ADDRESS.toLowerCase()) {
    throw new Error(`deployed_addresses.json says ${deployed}, expected ${EXPECTED_ADDRESS}`);
  }

  const params = readJson("ignition/parameters/baseSepolia.json").Dreamcadian;
  const expectedArgs = [params.devFund, params.treasury];
  const journalArgs = journalConstructorArgs();
  const same = expectedArgs.length === journalArgs.length &&
    expectedArgs.every((a, i) => a.toLowerCase() === String(journalArgs[i]).toLowerCase());
  console.log("Constructor args (baseSepolia.json):", expectedArgs);
  console.log("Constructor args (journal):         ", journalArgs);
  if (!same) throw new Error("Constructor args in baseSepolia.json do not match the deployment journal");

  const code = await hre.ethers.provider.getCode(EXPECTED_ADDRESS);
  if (code === "0x") throw new Error(`No code at ${EXPECTED_ADDRESS} on chain ${chainId}`);

  if (!process.env.BASESCAN_API_KEY) {
    console.error(
      "\nBASESCAN_API_KEY is not set — BLOCKED ON OWNER.\n" +
        "Pre-checks passed. Re-run with the key in the environment (never commit it)."
    );
    process.exitCode = 2;
    return;
  }

  console.log(`\nSubmitting ${DEPLOYMENT_ID} for verification via Ignition (frozen build-info)...`);
  await hre.run({ scope: "ignition", task: "verify" }, { deploymentId: DEPLOYMENT_ID });
  console.log(`Done. Check https://sepolia.basescan.org/address/${EXPECTED_ADDRESS}#code`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exitCode = 1;
});
