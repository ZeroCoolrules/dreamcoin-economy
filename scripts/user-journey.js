// Runbook user journey: mine -> claim -> transfer -> stake -> claim rewards -> unstake.
// Needs NO real keys: everything runs on the in-process Hardhat network.
//
// Modes
//   Fork of Base Sepolia (uses the REAL deployed DCDN 0x0602…Bd66 and its real minter/treasury,
//   impersonated locally; nothing is ever sent to Base Sepolia):
//     FORK_URL=https://sepolia.base.org npx hardhat run scripts/user-journey.js
//     (optional FORK_BLOCK=<n> to pin the fork block)
//   or against an already-running fork node:
//     npx hardhat node --fork https://sepolia.base.org      # terminal 1
//     npx hardhat run scripts/user-journey.js --network localhost   # terminal 2
//   Local (no RPC at all): deploys DCDN via the DreamcadianSecured Ignition module:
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
const SEPOLIA_DCDN = "0xc74708521D7c6155c0a79c7786D9faB47283341d"; // v2 (2026-12-07). v1 0x0602…Bd66 retired.
const ROOT = path.join(__dirname, "..");
const fmt = (w) => `${ethers.formatUnits(w, 18)} DCDN`;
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
  const code = await ethers.provider.getCode(SEPOLIA_DCDN);
  if (code !== "0x") {
    // ---- fork mode: real deployed contract, real roles (impersonated) ----
    const { abi } = JSON.parse(fs.readFileSync(path.join(ROOT, "ignition/deployments/chain-84532/artifacts/Dreamcadian#DreamCoin.json"), "utf8"));
    const p = JSON.parse(fs.readFileSync(path.join(ROOT, "ignition/parameters/baseSepolia.json"), "utf8")).Dreamcadian;
    log(`Mode: FORK of Base Sepolia @ block ${await ethers.provider.getBlockNumber()} — DCDN ${SEPOLIA_DCDN}`);
    const minter = await impersonate(p.minter);
    const treasury = await impersonate(p.treasury);
    return { mode: "fork", dcdn: new ethers.Contract(SEPOLIA_DCDN, abi, ethers.provider), minter, treasury };
  }
  // ---- local mode ----
  const [deployer, devFund, treasury, minter] = await ethers.getSigners();
  const Secured = require("../ignition/modules/DreamcadianSecured");
  const { dreamcadian } = await hre.ignition.deploy(Secured, {
    parameters: {
      DreamcadianSecured: { devFund: devFund.address, treasury: treasury.address, minter: minter.address },
      DreamcadianVesting: {
        finalOwner: deployer.address,
        vestingStart: BigInt(await time.latest()) + 86400n,
        treasuryBeneficiary: treasury.address,
        teamBeneficiary: deployer.address,
        advisorsBeneficiary: deployer.address,
      },
      DreamcadianTimelock: { minDelay: 172800, safe: deployer.address },
    },
  });
  log(`Mode: LOCAL (fresh DreamcadianSecured deploy) — DCDN ${await dreamcadian.getAddress()}`);
  return { mode: "local", dcdn: dreamcadian, minter, treasury };
}

async function main() {
  const { mode, dcdn, minter, treasury } = await setup();
  const dcdnAddr = await dcdn.getAddress();
  const wallets = await ethers.getSigners();
  const alice = wallets[10];
  const bob = wallets[11];
  const funder = wallets[12]; // funds the vault's reward reserve (the testnet treasury is empty)
  const findings = [];
  void treasury;

  // 1. mine (5 full-power blocks -> 5 * 49 = 245 DCDN locked for alice; 3 for the reward funder)
  for (let i = 0; i < 5; i++) await (await dcdn.connect(minter).mine(alice.address, 10000)).wait();
  for (let i = 0; i < 3; i++) await (await dcdn.connect(minter).mine(funder.address, 10000)).wait();
  const [locked, unlockAt] = await dcdn.getLockedRewards(alice.address);
  log(`PASS  mine x5 -> alice locked ${fmt(locked)} until ${new Date(Number(unlockAt) * 1000).toISOString()}`);

  // 2. claim after the 30-day lock
  await time.increase(LOCK);
  await (await dcdn.connect(alice).claimLockedRewards()).wait();
  await (await dcdn.connect(funder).claimLockedRewards()).wait();
  const aliceBal = await dcdn.balanceOf(alice.address);
  log(`PASS  claimLockedRewards -> alice balance ${fmt(aliceBal)}`);

  // 3. transfer (1% burn on receipt)
  const sendAmt = 20n * E18;
  const burnedBefore = await dcdn.totalBurned();
  await (await dcdn.connect(alice).transfer(bob.address, sendAmt)).wait();
  const bobBal = await dcdn.balanceOf(bob.address);
  log(`PASS  transfer 20 DCDN alice->bob: bob received ${fmt(bobBal)}, burned ${fmt((await dcdn.totalBurned()) - burnedBefore)}`);

  // 4. stake in a freshly deployed (local-only) StakingVault, DCDN pool, DCDN rewards
  const [vaultOwner] = await ethers.getSigners();
  const vault = await (await ethers.getContractFactory("StakingVault")).connect(vaultOwner).deploy(vaultOwner.address);
  const vAddr = await vault.getAddress();
  await (await vault.addPool(dcdnAddr, 100)).wait();
  await (await vault.addRewardToken(dcdnAddr, E18 / 100n)).wait(); // 0.01 DCDN/s
  const rewardFund = 100n * E18;
  await (await dcdn.connect(funder).approve(vAddr, rewardFund)).wait();
  await (await vault.connect(funder).depositRewards(dcdnAddr, rewardFund)).wait();
  const stakeAmt = 100n * E18;
  await (await dcdn.connect(alice).approve(vAddr, stakeAmt)).wait();
  await (await vault.connect(alice).stake(dcdnAddr, stakeAmt, 0, false)).wait();
  log(`PASS  stake 100 DCDN (flexible tier) in StakingVault ${vAddr}`);

  const held = await dcdn.balanceOf(vAddr);
  const owed = (await vault.pools(dcdnAddr)).totalStaked + (await vault.rewardReserves(dcdnAddr));
  if (held < owed) {
    findings.push(
      `StakingVault is insolvent for DCDN from the first deposit: holds ${fmt(held)} but owes ${fmt(owed)} ` +
        `(staked + reward reserve). DCDN burns 1% on receipt but the vault credits the full amount (fee-on-transfer).`
    );
  }

  // 5. claim staking rewards
  await time.increase(3600);
  const before = await dcdn.balanceOf(alice.address);
  await (await vault.connect(alice).claimRewards(dcdnAddr, 0)).wait();
  log(`PASS  claimRewards after 1h -> alice +${fmt((await dcdn.balanceOf(alice.address)) - before)}`);

  // 6. unstake
  const before2 = await dcdn.balanceOf(alice.address);
  await (await vault.connect(alice).unstake(dcdnAddr, 0)).wait();
  log(`PASS  unstake -> alice +${fmt((await dcdn.balanceOf(alice.address)) - before2)} (principal + last rewards, net of 1% burn)`);

  const heldEnd = await dcdn.balanceOf(vAddr);
  const reserveEnd = await vault.rewardReserves(dcdnAddr);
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
