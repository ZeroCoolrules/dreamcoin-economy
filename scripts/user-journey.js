// Runbook user journey: mine -> claim -> transfer -> stake -> claim rewards -> unstake.
// Needs NO real keys: everything runs on the in-process Hardhat network.
//
// Modes
//   Fork of Base Sepolia (uses the REAL deployed STLT 0x0602…Bd66 and its real minter/treasury,
//   impersonated locally; nothing is ever sent to Base Sepolia):
//     FORK_URL=https://sepolia.base.org npx hardhat run scripts/user-journey.js
//     (optional FORK_BLOCK=<n> to pin the fork block)
//   or against an already-running fork node:
//     npx hardhat node --fork https://sepolia.base.org      # terminal 1
//     npx hardhat run scripts/user-journey.js --network localhost   # terminal 2
//   Local (no RPC at all): deploys STLT via the StilettoSecured Ignition module:
//     npx hardhat run scripts/user-journey.js
//
// StakingVault is not deployed on any network yet, so a fresh vault is deployed locally in all modes.
// The script prints PASS/FINDING lines; it exits 1 only if a journey step itself fails.
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers, network } = hre;
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const E18 = 10n ** 18n;
const LOCK = 30n * 24n * 3600n + 1n;
const SEPOLIA_STLT = "0x9348cA1F13446318409277171b0F32D3500635EB"; // v3 Stiletto (2026-12-13). v2 0xc747…341d, v1 0x0602…Bd66 retired.
const ROOT = path.join(__dirname, "..");
const fmt = (w) => `${ethers.formatUnits(w, 18)} STLT`;
const log = (...a) => console.log(...a);

async function impersonate(addr) {
  await network.provider.request({ method: "hardhat_impersonateAccount", params: [addr] });
  await network.provider.request({ method: "hardhat_setBalance", params: [addr, "0x56BC75E2D63100000"] }); // 100 ETH (fork-local)
  return ethers.getSigner(addr);
}

async function setup() {
  if (process.env.FORK_URL && network.name === "hardhat") {
    const forking = { jsonRpcUrl: process.env.FORK_URL };
    if (process.env.FORK_BLOCK) forking.blockNumber = Number(process.env.FORK_BLOCK);
    await network.provider.request({ method: "hardhat_reset", params: [{ forking }] });
  }
  const code = await ethers.provider.getCode(SEPOLIA_STLT);
  if (code !== "0x") {
    // ---- fork mode: real deployed contract, real roles (impersonated) ----
    const { abi } = JSON.parse(fs.readFileSync(path.join(ROOT, "ignition/deployments/chain-84532/artifacts/Dreamcadian#DreamCoin.json"), "utf8"));
    const p = JSON.parse(fs.readFileSync(path.join(ROOT, "ignition/parameters/baseSepolia.json"), "utf8")).Dreamcadian;
    log(`Mode: FORK of Base Sepolia @ block ${await ethers.provider.getBlockNumber()} — STLT ${SEPOLIA_STLT}`);
    const minter = await impersonate(p.minter);
    const treasury = await impersonate(p.treasury);
    return { mode: "fork", stlt: new ethers.Contract(SEPOLIA_STLT, abi, ethers.provider), minter, treasury };
  }
  // ---- local mode ----
  const [deployer, devFund, treasury, minter] = await ethers.getSigners();
  const Secured = require("../ignition/modules/StilettoSecured");
  const { stiletto } = await hre.ignition.deploy(Secured, {
    parameters: {
      StilettoSecured: { devFund: devFund.address, treasury: treasury.address, minter: minter.address },
      StilettoVesting: {
        finalOwner: deployer.address,
        vestingStart: BigInt(await time.latest()) + 86400n,
        treasuryBeneficiary: treasury.address,
        teamBeneficiary: deployer.address,
        advisorsBeneficiary: deployer.address,
      },
      StilettoTimelock: { minDelay: 172800, safe: deployer.address },
    },
  });
  log(`Mode: LOCAL (fresh StilettoSecured deploy) — STLT ${await stiletto.getAddress()}`);
  return { mode: "local", stlt: stiletto, minter, treasury };
}

async function main() {
  const { mode, stlt, minter, treasury } = await setup();
  const stltAddr = await stlt.getAddress();
  const wallets = await ethers.getSigners();
  const alice = wallets[10];
  const bob = wallets[11];
  const funder = wallets[12]; // funds the vault's reward reserve (the testnet treasury is empty)
  const findings = [];
  void treasury;

  // 1. mine (5 full-power blocks -> 5 * 49 = 245 STLT locked for alice; 3 for the reward funder)
  for (let i = 0; i < 5; i++) await (await stlt.connect(minter).mine(alice.address, 10000)).wait();
  for (let i = 0; i < 3; i++) await (await stlt.connect(minter).mine(funder.address, 10000)).wait();
  const [locked, unlockAt] = await stlt.getLockedRewards(alice.address);
  log(`PASS  mine x5 -> alice locked ${fmt(locked)} until ${new Date(Number(unlockAt) * 1000).toISOString()}`);

  // 2. claim after the 30-day lock
  await time.increase(LOCK);
  await (await stlt.connect(alice).claimLockedRewards()).wait();
  await (await stlt.connect(funder).claimLockedRewards()).wait();
  const aliceBal = await stlt.balanceOf(alice.address);
  log(`PASS  claimLockedRewards -> alice balance ${fmt(aliceBal)}`);

  // 3. transfer (1% burn on receipt)
  const sendAmt = 20n * E18;
  const burnedBefore = await stlt.totalBurned();
  await (await stlt.connect(alice).transfer(bob.address, sendAmt)).wait();
  const bobBal = await stlt.balanceOf(bob.address);
  log(`PASS  transfer 20 STLT alice->bob: bob received ${fmt(bobBal)}, burned ${fmt((await stlt.totalBurned()) - burnedBefore)}`);

  // 4. stake in a freshly deployed (local-only) StakingVault, STLT pool, STLT rewards
  const [vaultOwner] = await ethers.getSigners();
  const vault = await (await ethers.getContractFactory("StakingVault")).connect(vaultOwner).deploy(vaultOwner.address);
  const vAddr = await vault.getAddress();
  await (await vault.addPool(stltAddr, 100)).wait();
  await (await vault.addRewardToken(stltAddr, E18 / 100n)).wait(); // 0.01 STLT/s
  const rewardFund = 100n * E18;
  await (await stlt.connect(funder).approve(vAddr, rewardFund)).wait();
  await (await vault.connect(funder).depositRewards(stltAddr, rewardFund)).wait();
  const stakeAmt = 100n * E18;
  await (await stlt.connect(alice).approve(vAddr, stakeAmt)).wait();
  await (await vault.connect(alice).stake(stltAddr, stakeAmt, 0, false)).wait();
  log(`PASS  stake 100 STLT (flexible tier) in StakingVault ${vAddr}`);

  const held = await stlt.balanceOf(vAddr);
  const owed = (await vault.pools(stltAddr)).totalStaked + (await vault.rewardReserves(stltAddr));
  if (held < owed) {
    findings.push(
      `StakingVault is insolvent for STLT from the first deposit: holds ${fmt(held)} but owes ${fmt(owed)} ` +
        `(staked + reward reserve). STLT burns 1% on receipt but the vault credits the full amount (fee-on-transfer).`
    );
  }

  // 5. claim staking rewards
  await time.increase(3600);
  const before = await stlt.balanceOf(alice.address);
  await (await vault.connect(alice).claimRewards(stltAddr, 0)).wait();
  log(`PASS  claimRewards after 1h -> alice +${fmt((await stlt.balanceOf(alice.address)) - before)}`);

  // 6. unstake
  const before2 = await stlt.balanceOf(alice.address);
  await (await vault.connect(alice).unstake(stltAddr, 0)).wait();
  log(`PASS  unstake -> alice +${fmt((await stlt.balanceOf(alice.address)) - before2)} (principal + last rewards, net of 1% burn)`);

  const heldEnd = await stlt.balanceOf(vAddr);
  const reserveEnd = await vault.rewardReserves(stltAddr);
  if (heldEnd < reserveEnd) {
    findings.push(`After unstake the vault holds ${fmt(heldEnd)} but its reward reserve ledger says ${fmt(reserveEnd)} — the shortfall was paid out of other users' reserve.`);
  }

  log(`\nJourney complete (${mode} mode).`);
  if (findings.length) {
    log(`\n${findings.length} FINDING(S):`);
    findings.forEach((f, i) => log(`  F${i + 1}. ${f}`));
  }
}

main().catch((e) => {
  console.error("JOURNEY FAILED:", e);
  process.exitCode = 1;
});
