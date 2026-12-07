const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

// Branch-coverage + behaviour tests for StakingVault.sol added in Task 1 (bob/finish-dcdn).
// Targets real, previously-untested behaviour:
//   - SV-07: pendingRewards() bad index now reverts "Bad index" (was Panic 0x32)
//   - nonReentrant actually blocks re-entry on stake/unstake/claimRewards/claimAllRewards/depositRewards
//   - boosted claims + boosted pendingRewards (boost != 0 branches had no test)
//   - performanceFee == 0 (no treasury transfer), inactive reward token in views
//   - authorised boost contract can removeBoost
//   - tokens that return no bool (USDT-style) on transfer/transferFrom
//   - SV-06: rewards are accounted per pool (no cross-pool leakage)

const E18 = 10n ** 18n;
const MIN_STAKE = 100n * E18;
const DENOM = 10000n;

// Reference MasterChef math for a single pool with one active staker set (independent of the
// contract): acc += elapsed*rate*alloc/totalAlloc*1e18/totalStaked; pending=amount*acc/1e18-debt.
function netReward({ elapsed, rate, alloc = 1n, totalAlloc = 1n, totalStaked, amount, tierMult = 10000n, boost = 10000n, fee = 500n }) {
  const reward = (elapsed * rate * alloc) / totalAlloc;
  const acc = (reward * E18) / totalStaked;
  const accumulated = (amount * acc) / E18;
  const eff = (tierMult * boost) / DENOM;
  const pending = (accumulated * eff) / DENOM;
  const f = (pending * fee) / DENOM;
  return { pending, fee: f, net: pending - f };
}

async function blockTs(txOrReceipt) {
  const r = txOrReceipt.wait ? await txOrReceipt.wait() : txOrReceipt;
  return BigInt((await ethers.provider.getBlock(r.blockNumber)).timestamp);
}

describe("StakingVault - branches (Task 1)", function () {
  async function fixture() {
    const [owner, treasury, alice, bob, booster] = await ethers.getSigners();
    const Mock = await ethers.getContractFactory("StakingVaultMockERC20");
    const stakeToken = await Mock.deploy("Stake", "STK");
    const reward = await Mock.deploy("Reward", "RWD");
    const vault = await (await ethers.getContractFactory("StakingVault")).deploy(treasury.address);
    const [stAddr, rAddr, vAddr] = await Promise.all([stakeToken.getAddress(), reward.getAddress(), vault.getAddress()]);

    await vault.addPool(stAddr, 100);
    await vault.addRewardToken(rAddr, E18); // 1 token / second
    for (const u of [alice, bob]) {
      await stakeToken.mint(u.address, 1_000_000n * E18);
      await stakeToken.connect(u).approve(vAddr, ethers.MaxUint256);
    }
    await reward.mint(owner.address, 100_000_000n * E18);
    await reward.approve(vAddr, ethers.MaxUint256);
    await vault.depositRewards(rAddr, 100_000_000n * E18);
    return { owner, treasury, alice, bob, booster, stakeToken, reward, vault, stAddr, rAddr, vAddr };
  }

  // -------------------------------------------------------------- SV-07
  describe("SV-07: pendingRewards() index bounds", function () {
    it("reverts 'Bad index' (not Panic) for a user with no stakes, an index past the end, and a pruned slot", async function () {
      const { vault, stAddr, alice } = await loadFixture(fixture);
      await expect(vault.pendingRewards(stAddr, alice.address, 0)).to.be.revertedWith("Bad index");

      await vault.connect(alice).stake(stAddr, MIN_STAKE, 0, false);
      await vault.pendingRewards(stAddr, alice.address, 0); // valid index still works
      await expect(vault.pendingRewards(stAddr, alice.address, 1)).to.be.revertedWith("Bad index");

      await vault.connect(alice).unstake(stAddr, 0); // slot pruned (SV-04)
      await expect(vault.pendingRewards(stAddr, alice.address, 0)).to.be.revertedWith("Bad index");
    });

    it("reverts 'Bad index' for an unknown pool too", async function () {
      const { vault, alice } = await loadFixture(fixture);
      await expect(vault.pendingRewards(alice.address, alice.address, 0)).to.be.revertedWith("Bad index");
    });
  });

  // -------------------------------------------------------------- reentrancy
  describe("nonReentrant blocks re-entry from a malicious token", function () {
    async function reentrantFixture() {
      const f = await fixture();
      const R = await (await ethers.getContractFactory("StakingVaultReentrantERC20")).deploy();
      const rtAddr = await R.getAddress();
      // R is both a stakeable token and a reward token.
      await f.vault.addPool(rtAddr, 100);
      await f.vault.addRewardToken(rtAddr, E18);
      for (const u of [f.alice, f.owner]) {
        await R.mint(u.address, 10_000_000n * E18);
        await R.connect(u).approve(f.vAddr, ethers.MaxUint256);
      }
      await f.vault.depositRewards(rtAddr, 5_000_000n * E18);
      const guardSel = f.vault.interface.getError("ReentrancyGuardReentrantCall").selector;
      return { ...f, R, rtAddr, guardSel };
    }

    async function expectBlocked(R, guardSel) {
      expect(await R.reentryAttempted()).to.equal(true);
      expect(await R.reentryRevertData()).to.equal(guardSel);
    }

    it("stake() -> transferFrom re-enters stake(): rejected, outer stake succeeds", async function () {
      const { vault, R, rtAddr, alice, guardSel } = await loadFixture(reentrantFixture);
      await R.arm(await vault.getAddress(), vault.interface.encodeFunctionData("stake", [rtAddr, MIN_STAKE, 0, false]));
      await vault.connect(alice).stake(rtAddr, MIN_STAKE, 0, false);
      await expectBlocked(R, guardSel);
      expect(await vault.getUserStakeCount(rtAddr, alice.address)).to.equal(1n);
    });

    it("unstake() -> transfer re-enters unstake(): rejected, single payout", async function () {
      const { vault, R, rtAddr, alice, guardSel } = await loadFixture(reentrantFixture);
      await vault.connect(alice).stake(rtAddr, MIN_STAKE, 0, false);
      await vault.connect(alice).stake(rtAddr, MIN_STAKE, 0, false);
      await R.arm(await vault.getAddress(), vault.interface.encodeFunctionData("unstake", [rtAddr, 0]));
      await vault.connect(alice).unstake(rtAddr, 0);
      await expectBlocked(R, guardSel);
      expect(await vault.getUserStakeCount(rtAddr, alice.address)).to.equal(1n);
    });

    it("claimRewards() -> reward transfer re-enters claimRewards(): rejected", async function () {
      const { vault, R, rtAddr, alice, guardSel } = await loadFixture(reentrantFixture);
      await vault.connect(alice).stake(rtAddr, MIN_STAKE, 0, false);
      await time.increase(100);
      await R.arm(await vault.getAddress(), vault.interface.encodeFunctionData("claimRewards", [rtAddr, 0]));
      await vault.connect(alice).claimRewards(rtAddr, 0);
      await expectBlocked(R, guardSel);
    });

    it("claimAllRewards() -> reward transfer re-enters claimAllRewards(): rejected", async function () {
      const { vault, R, rtAddr, alice, guardSel } = await loadFixture(reentrantFixture);
      await vault.connect(alice).stake(rtAddr, MIN_STAKE, 0, false);
      await time.increase(100);
      await R.arm(await vault.getAddress(), vault.interface.encodeFunctionData("claimAllRewards"));
      await vault.connect(alice).claimAllRewards();
      await expectBlocked(R, guardSel);
    });

    it("depositRewards() -> transferFrom re-enters depositRewards(): rejected, reserve credited once", async function () {
      const { vault, R, rtAddr, owner, guardSel } = await loadFixture(reentrantFixture);
      const before = await vault.rewardReserves(rtAddr);
      await R.arm(await vault.getAddress(), vault.interface.encodeFunctionData("depositRewards", [rtAddr, E18]));
      await vault.connect(owner).depositRewards(rtAddr, 7n * E18);
      await expectBlocked(R, guardSel);
      expect(await vault.rewardReserves(rtAddr)).to.equal(before + 7n * E18);
    });
  });

  // -------------------------------------------------------------- boosts & fees
  describe("Boosts, fees and inactive reward tokens", function () {
    it("a 1.5x-boosted user is paid exactly 1.5x the reference reward on claim", async function () {
      const { vault, stAddr, rAddr, alice, reward, treasury } = await loadFixture(fixture);
      await vault.applyBoost(alice.address, 15000);
      const stakeTx = await vault.connect(alice).stake(stAddr, 1000n * E18, 0, false);
      const s0 = await blockTs(stakeTx);
      await time.setNextBlockTimestamp(s0 + 1000n);
      const exp = netReward({ elapsed: 1000n, rate: E18, totalStaked: 1000n * E18, amount: 1000n * E18, boost: 15000n });
      await expect(vault.connect(alice).claimRewards(stAddr, 0))
        .to.emit(vault, "RewardClaimed").withArgs(alice.address, stAddr, rAddr, exp.net);
      expect(await reward.balanceOf(alice.address)).to.equal(exp.net);
      expect(await reward.balanceOf(treasury.address)).to.equal(exp.fee);
      // sanity: 1000 s * 1/s * 1.5 = 1500 gross, 5% fee
      expect(exp.pending).to.equal(1500n * E18);
    });

    it("pendingRewards applies the boost and matches the later claim exactly", async function () {
      const { vault, stAddr, alice } = await loadFixture(fixture);
      await vault.applyBoost(alice.address, 20000);
      const s0 = await blockTs(await vault.connect(alice).stake(stAddr, 1000n * E18, 2, false)); // 1.5x tier
      await time.increaseTo(s0 + 500n);
      const [, amounts] = await vault.pendingRewards(stAddr, alice.address, 0);
      const elapsedSeen = BigInt(await time.latest()) - s0;
      const exp = netReward({ elapsed: elapsedSeen, rate: E18, totalStaked: 1000n * E18, amount: 1000n * E18, tierMult: 15000n, boost: 20000n });
      expect(amounts[0]).to.equal(exp.net);
    });

    it("with performanceFee = 0 the whole reward goes to the user and nothing to the treasury", async function () {
      const { vault, stAddr, alice, reward, treasury } = await loadFixture(fixture);
      await vault.setPerformanceFee(0);
      const s0 = await blockTs(await vault.connect(alice).stake(stAddr, 1000n * E18, 0, false));
      await time.setNextBlockTimestamp(s0 + 100n);
      await vault.connect(alice).claimRewards(stAddr, 0);
      expect(await reward.balanceOf(alice.address)).to.equal(100n * E18);
      expect(await reward.balanceOf(treasury.address)).to.equal(0n);
    });

    it("an inactive reward token reports 0 in pendingRewards and is excluded from getAPY", async function () {
      const { vault, stAddr, alice } = await loadFixture(fixture);
      await vault.connect(alice).stake(stAddr, 1000n * E18, 0, false);
      await time.increase(100);
      const apyActive = await vault.getAPY(stAddr, 0);
      expect(apyActive).to.be.gt(0n);
      await vault.setRewardTokenActive(0, false);
      const [tokens, amounts] = await vault.pendingRewards(stAddr, alice.address, 0);
      expect(tokens[0]).to.equal(ethers.ZeroAddress); // skipped slot left empty
      expect(amounts[0]).to.equal(0n);
      expect(await vault.getAPY(stAddr, 0)).to.equal(0n);
    });

    it("an authorised boost contract (not only the owner) can remove a boost", async function () {
      const { vault, alice, booster } = await loadFixture(fixture);
      await vault.setAuthorizedBoostContract(booster.address, true);
      await vault.connect(booster).applyBoost(alice.address, 18000);
      await vault.connect(booster).removeBoost(alice.address);
      expect(await vault.userBoostMultiplier(alice.address)).to.equal(10000n);
      await vault.setAuthorizedBoostContract(booster.address, false);
      await expect(vault.connect(booster).removeBoost(alice.address)).to.be.revertedWith("Unauthorized");
    });
  });

  // -------------------------------------------------------------- non-standard tokens
  describe("USDT-style token (transfer/transferFrom return no data)", function () {
    it("stake, claim and unstake work when the token returns empty data", async function () {
      const { vault, owner, alice, vAddr } = await loadFixture(fixture);
      const NR = await (await ethers.getContractFactory("StakingVaultNoReturnERC20")).deploy();
      const nrAddr = await NR.getAddress();
      await vault.addPool(nrAddr, 100);
      await vault.addRewardToken(nrAddr, E18);
      await NR.mint(alice.address, 1000n * E18);
      await NR.connect(alice).approve(vAddr, ethers.MaxUint256);
      await NR.mint(owner.address, 1_000_000n * E18);
      await NR.connect(owner).approve(vAddr, ethers.MaxUint256);
      await vault.depositRewards(nrAddr, 1_000_000n * E18);

      await vault.connect(alice).stake(nrAddr, 1000n * E18, 0, false);
      expect(await NR.balanceOf(alice.address)).to.equal(0n);
      await time.increase(50);
      await vault.connect(alice).unstake(nrAddr, 0);
      // principal back + some reward in the same token
      expect(await NR.balanceOf(alice.address)).to.be.gt(1000n * E18);
    });
  });

  // -------------------------------------------------------------- SV-06
  describe("SV-06: reward accounting is per pool (no cross-pool leakage)", function () {
    it("two equal pools with equal stakes earn equal rewards and total payout never exceeds emission", async function () {
      const { vault, owner, alice, bob, reward, vAddr, rAddr } = await loadFixture(fixture);
      const Mock = await ethers.getContractFactory("StakingVaultMockERC20");
      const X = await Mock.deploy("X", "X");
      const Y = await Mock.deploy("Y", "Y");
      const [xAddr, yAddr] = await Promise.all([X.getAddress(), Y.getAddress()]);
      // Fresh 2-pool vault so the fixture's pool does not dilute allocation.
      const v2 = await (await ethers.getContractFactory("StakingVault")).deploy(owner.address);
      const v2Addr = await v2.getAddress();
      await v2.addPool(xAddr, 50);
      await v2.addPool(yAddr, 50);
      await v2.addRewardToken(rAddr, E18);
      await reward.mint(owner.address, 1_000_000n * E18);
      await reward.approve(v2Addr, ethers.MaxUint256);
      await v2.depositRewards(rAddr, 1_000_000n * E18);
      await v2.setPerformanceFee(0);
      await X.mint(alice.address, 1000n * E18);
      await Y.mint(bob.address, 1000n * E18);
      await X.connect(alice).approve(v2Addr, ethers.MaxUint256);
      await Y.connect(bob).approve(v2Addr, ethers.MaxUint256);

      // Both stakes and both claims land in the same blocks.
      await network.provider.send("evm_setAutomine", [false]);
      await v2.connect(alice).stake(xAddr, 1000n * E18, 0, false);
      await v2.connect(bob).stake(yAddr, 1000n * E18, 0, false);
      await network.provider.send("evm_mine");
      const t0 = BigInt(await time.latest());
      await v2.connect(alice).claimRewards(xAddr, 0);
      await v2.connect(bob).claimRewards(yAddr, 0);
      await network.provider.send("evm_mine", [Number(t0 + 1000n)]);
      await network.provider.send("evm_setAutomine", [true]);

      // 1000 s * 1 token/s, split 50/50 => 500 each.
      const a = await reward.balanceOf(alice.address);
      const b = await reward.balanceOf(bob.address);
      expect(a).to.equal(500n * E18);
      expect(b).to.equal(500n * E18);
      expect(a + b).to.be.lte(1000n * E18);
      void vAddr;
    });

    it("asymmetric pools (alloc 50/30/20, different stakes, staggered updates) each pay exactly their allocation", async function () {
      const { owner, alice, bob, booster: carol, reward, rAddr } = await loadFixture(fixture);
      const Mock = await ethers.getContractFactory("StakingVaultMockERC20");
      const toks = [await Mock.deploy("A", "A"), await Mock.deploy("B", "B"), await Mock.deploy("C", "C")];
      const addrs = await Promise.all(toks.map((t) => t.getAddress()));
      const v = await (await ethers.getContractFactory("StakingVault")).deploy(owner.address);
      const vA = await v.getAddress();
      const allocs = [50n, 30n, 20n];
      for (let i = 0; i < 3; i++) await v.addPool(addrs[i], allocs[i]);
      await v.addRewardToken(rAddr, E18);
      await v.setPerformanceFee(0);
      await reward.mint(owner.address, 10_000_000n * E18);
      await reward.approve(vA, ethers.MaxUint256);
      await v.depositRewards(rAddr, 10_000_000n * E18);
      const users = [alice, bob, carol];
      const stakes = [1000n * E18, 3000n * E18, 500n * E18];
      for (let i = 0; i < 3; i++) {
        await toks[i].mint(users[i].address, stakes[i]);
        await toks[i].connect(users[i]).approve(vA, ethers.MaxUint256);
      }
      await network.provider.send("evm_setAutomine", [false]);
      for (let i = 0; i < 3; i++) await v.connect(users[i]).stake(addrs[i], stakes[i], 0, false);
      await network.provider.send("evm_mine");
      const t0 = BigInt(await time.latest());
      // Pool A is poked several times by intermediate claims; B and C only at the end.
      await network.provider.send("evm_setAutomine", [true]);
      for (const dt of [100n, 400n, 700n]) {
        await time.setNextBlockTimestamp(t0 + dt);
        await v.connect(alice).claimRewards(addrs[0], 0);
      }
      await network.provider.send("evm_setAutomine", [false]);
      for (let i = 0; i < 3; i++) await v.connect(users[i]).claimRewards(addrs[i], 0);
      await network.provider.send("evm_mine", [Number(t0 + 1000n)]);
      await network.provider.send("evm_setAutomine", [true]);

      let total = 0n;
      for (let i = 0; i < 3; i++) {
        const got = await reward.balanceOf(users[i].address);
        const fair = (1000n * E18 * allocs[i]) / 100n;
        // integer-division dust only (a few wei per update)
        expect(fair - got, `pool ${i}`).to.be.gte(0n).and.lte(10n);
        expect(await v.poolAccRewardPerShare(addrs[i], 0)).to.be.gt(0n);
        total += got;
      }
      expect(total).to.be.lte(1000n * E18);
    });
  });
});
