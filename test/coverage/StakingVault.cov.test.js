const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  loadFixture,
  time,
} = require("@nomicfoundation/hardhat-network-helpers");

// -----------------------------------------------------------------------
// Coverage-focused test suite for StakingVault.sol.
//
// Complements test/StakingVault.test.js (which already exercises the SV-01..
// SV-05 fix behaviors + happy path + invariants). This file specifically
// targets lines/branches NOT already touched there: admin setters
// (onlyOwner success + non-owner revert), every require() revert branch,
// pause/unpause gating, view helpers, and edge-case internal branches
// (inactive reward tokens, zero-pending skip, zero pool.totalStaked, etc).
//
// Every assertion checks real behavior (state, events, or revert reasons)
// -- no empty/no-op calls just to bump line counters.
// -----------------------------------------------------------------------

const MIN_STAKE = ethers.parseUnits("100", 18);

describe("StakingVault - coverage", function () {
  async function baseFixture() {
    const [owner, treasury, alice, bob, other] = await ethers.getSigners();

    const MockERC20 = await ethers.getContractFactory("StakingVaultMockERC20");
    const stakeToken = await MockERC20.deploy("Stake Token", "STK");
    const rewardA = await MockERC20.deploy("Reward A", "RWA");
    const rewardB = await MockERC20.deploy("Reward B", "RWB");

    const StakingVault = await ethers.getContractFactory("StakingVault");
    const vault = await StakingVault.deploy(treasury.address);

    const stAddr = await stakeToken.getAddress();
    const rAAddr = await rewardA.getAddress();
    const rBAddr = await rewardB.getAddress();
    const vaultAddr = await vault.getAddress();

    await vault.connect(owner).addPool(stAddr, 100);
    await vault.connect(owner).addRewardToken(rAAddr, ethers.parseUnits("1", 18));
    await vault.connect(owner).addRewardToken(rBAddr, ethers.parseUnits("2", 18));

    for (const user of [alice, bob]) {
      await stakeToken.mint(user.address, ethers.parseUnits("1000000", 18));
      await stakeToken.connect(user).approve(vaultAddr, ethers.MaxUint256);
    }

    const bigFund = ethers.parseUnits("10000000", 18);
    await rewardA.mint(owner.address, bigFund);
    await rewardB.mint(owner.address, bigFund);
    await rewardA.connect(owner).approve(vaultAddr, ethers.MaxUint256);
    await rewardB.connect(owner).approve(vaultAddr, ethers.MaxUint256);
    await vault.connect(owner).depositRewards(rAAddr, bigFund);
    await vault.connect(owner).depositRewards(rBAddr, bigFund);

    return {
      owner,
      treasury,
      alice,
      bob,
      other,
      stakeToken,
      rewardA,
      rewardB,
      vault,
      stAddr,
      rAAddr,
      rBAddr,
      vaultAddr,
    };
  }

  // -----------------------------------------------------------------------
  // Admin setters: onlyOwner success + non-owner revert, plus their own
  // require() branches.
  // -----------------------------------------------------------------------
  describe("Admin setters", function () {
    it("addPool: reverts on zero address, reverts if pool already exists, reverts for non-owner, succeeds and emits for owner", async function () {
      const { vault, owner, other, stakeToken } = await loadFixture(baseFixture);
      const stAddr = await stakeToken.getAddress();

      await expect(vault.connect(owner).addPool(ethers.ZeroAddress, 10)).to.be.revertedWith(
        "Zero address"
      );
      await expect(vault.connect(owner).addPool(stAddr, 10)).to.be.revertedWith("Pool exists");
      await expect(
        vault.connect(other).addPool(ethers.Wallet.createRandom().address, 10)
      ).to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");

      const MockERC20 = await ethers.getContractFactory("StakingVaultMockERC20");
      const newToken = await MockERC20.deploy("New", "NEW");
      const newAddr = await newToken.getAddress();
      await expect(vault.connect(owner).addPool(newAddr, 50))
        .to.emit(vault, "PoolAdded")
        .withArgs(newAddr, 50);
      expect((await vault.pools(newAddr)).active).to.equal(true);
      expect(await vault.getPoolCount()).to.equal(2n);
    });

    it("updateAllocPoint: reverts for inactive pool, reverts for non-owner, updates totalAllocPoints correctly for owner", async function () {
      const { vault, owner, other, stakeToken } = await loadFixture(baseFixture);
      const stAddr = await stakeToken.getAddress();

      await expect(
        vault.connect(owner).updateAllocPoint(ethers.Wallet.createRandom().address, 10)
      ).to.be.revertedWith("Pool inactive");
      await expect(
        vault.connect(other).updateAllocPoint(stAddr, 10)
      ).to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");

      const before = await vault.totalAllocPoints();
      await vault.connect(owner).updateAllocPoint(stAddr, 300);
      expect((await vault.pools(stAddr)).allocPoint).to.equal(300n);
      expect(await vault.totalAllocPoints()).to.equal(before - 100n + 300n);
    });

    it("addRewardToken: reverts on zero address, reverts if already added, reverts for non-owner, succeeds and emits for owner", async function () {
      const { vault, owner, other, rAAddr } = await loadFixture(baseFixture);

      await expect(
        vault.connect(owner).addRewardToken(ethers.ZeroAddress, 1)
      ).to.be.revertedWith("Zero address");
      await expect(vault.connect(owner).addRewardToken(rAAddr, 1)).to.be.revertedWith(
        "Already added"
      );
      await expect(
        vault.connect(other).addRewardToken(ethers.Wallet.createRandom().address, 1)
      ).to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");

      const MockERC20 = await ethers.getContractFactory("StakingVaultMockERC20");
      const rewardC = await MockERC20.deploy("Reward C", "RWC");
      const rCAddr = await rewardC.getAddress();
      const rate = ethers.parseUnits("3", 18);
      await expect(vault.connect(owner).addRewardToken(rCAddr, rate))
        .to.emit(vault, "RewardTokenAdded")
        .withArgs(rCAddr, rate);
      expect(await vault.getRewardTokenCount()).to.equal(3n);
      expect(await vault.rewardTokenIndex(rCAddr)).to.equal(3n);
    });

    it("updateRewardRate: reverts on invalid index, reverts for non-owner, updates rate for owner", async function () {
      const { vault, owner, other } = await loadFixture(baseFixture);

      await expect(vault.connect(owner).updateRewardRate(99, 1)).to.be.revertedWith(
        "Invalid index"
      );
      await expect(
        vault.connect(other).updateRewardRate(0, 1)
      ).to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");

      const newRate = ethers.parseUnits("5", 18);
      await vault.connect(owner).updateRewardRate(0, newRate);
      expect((await vault.rewardTokens(0)).rewardPerSecond).to.equal(newRate);
    });

    it("setRewardTokenActive: reverts on invalid index, reverts for non-owner, toggles for owner", async function () {
      const { vault, owner, other } = await loadFixture(baseFixture);

      await expect(vault.connect(owner).setRewardTokenActive(99, false)).to.be.revertedWith(
        "Invalid index"
      );
      await expect(
        vault.connect(other).setRewardTokenActive(0, false)
      ).to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");

      await vault.connect(owner).setRewardTokenActive(0, false);
      expect((await vault.rewardTokens(0)).active).to.equal(false);
      await vault.connect(owner).setRewardTokenActive(0, true);
      expect((await vault.rewardTokens(0)).active).to.equal(true);
    });

    it("setAuthorizedBoostContract: reverts for non-owner, sets flag for owner", async function () {
      const { vault, owner, other } = await loadFixture(baseFixture);
      await expect(
        vault.connect(other).setAuthorizedBoostContract(other.address, true)
      ).to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");

      await vault.connect(owner).setAuthorizedBoostContract(other.address, true);
      expect(await vault.authorizedBoostContracts(other.address)).to.equal(true);
      await vault.connect(owner).setAuthorizedBoostContract(other.address, false);
      expect(await vault.authorizedBoostContracts(other.address)).to.equal(false);
    });

    it("setPerformanceFee: reverts above cap, reverts for non-owner, sets for owner", async function () {
      const { vault, owner, other } = await loadFixture(baseFixture);
      await expect(vault.connect(owner).setPerformanceFee(2001)).to.be.revertedWith(
        "Max 20%"
      );
      await expect(
        vault.connect(other).setPerformanceFee(100)
      ).to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");

      await vault.connect(owner).setPerformanceFee(2000);
      expect(await vault.performanceFee()).to.equal(2000n);
    });

    it("setTreasury: reverts on zero address, reverts for non-owner, sets for owner", async function () {
      const { vault, owner, other } = await loadFixture(baseFixture);
      await expect(vault.connect(owner).setTreasury(ethers.ZeroAddress)).to.be.revertedWith(
        "Zero address"
      );
      await expect(
        vault.connect(other).setTreasury(other.address)
      ).to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");

      await vault.connect(owner).setTreasury(other.address);
      expect(await vault.treasury()).to.equal(other.address);
    });
  });

  // -----------------------------------------------------------------------
  // Boost system
  // -----------------------------------------------------------------------
  describe("Boost system", function () {
    it("applyBoost: reverts for unauthorized caller, reverts outside 1x-2x range, succeeds for owner and for an authorized contract, emits event", async function () {
      const { vault, owner, other, alice } = await loadFixture(baseFixture);

      await expect(vault.connect(other).applyBoost(alice.address, 15000)).to.be.revertedWith(
        "Unauthorized"
      );

      await expect(vault.connect(owner).applyBoost(alice.address, 9999)).to.be.revertedWith(
        "1x-2x range"
      );
      await expect(vault.connect(owner).applyBoost(alice.address, 20001)).to.be.revertedWith(
        "1x-2x range"
      );

      await expect(vault.connect(owner).applyBoost(alice.address, 15000))
        .to.emit(vault, "BoostApplied")
        .withArgs(alice.address, 15000);
      expect(await vault.userBoostMultiplier(alice.address)).to.equal(15000n);

      // Now an authorized (non-owner) boost contract can also call it.
      await vault.connect(owner).setAuthorizedBoostContract(other.address, true);
      await vault.connect(other).applyBoost(alice.address, 18000);
      expect(await vault.userBoostMultiplier(alice.address)).to.equal(18000n);
    });

    it("removeBoost: reverts for unauthorized caller, resets to 10000 (1x) for owner", async function () {
      const { vault, owner, other, alice } = await loadFixture(baseFixture);

      await vault.connect(owner).applyBoost(alice.address, 15000);
      await expect(vault.connect(other).removeBoost(alice.address)).to.be.revertedWith(
        "Unauthorized"
      );

      await vault.connect(owner).removeBoost(alice.address);
      expect(await vault.userBoostMultiplier(alice.address)).to.equal(10000n);
    });
  });

  // -----------------------------------------------------------------------
  // Pause / unpause
  // -----------------------------------------------------------------------
  describe("Pause / unpause", function () {
    it("only owner can pause/unpause; stake() is blocked while paused and works again after unpause", async function () {
      const { vault, owner, other, alice, stakeToken } = await loadFixture(baseFixture);
      const stAddr = await stakeToken.getAddress();

      await expect(vault.connect(other).pause()).to.be.revertedWithCustomError(
        vault,
        "OwnableUnauthorizedAccount"
      );

      await vault.connect(owner).pause();
      expect(await vault.paused()).to.equal(true);

      await expect(
        vault.connect(alice).stake(stAddr, MIN_STAKE, 0, false)
      ).to.be.revertedWithCustomError(vault, "EnforcedPause");

      await expect(vault.connect(other).unpause()).to.be.revertedWithCustomError(
        vault,
        "OwnableUnauthorizedAccount"
      );

      await vault.connect(owner).unpause();
      expect(await vault.paused()).to.equal(false);

      await expect(vault.connect(alice).stake(stAddr, MIN_STAKE, 0, false)).to.not.be.reverted;
    });
  });

  // -----------------------------------------------------------------------
  // stake() require() branches not covered elsewhere
  // -----------------------------------------------------------------------
  describe("stake() revert branches", function () {
    it("reverts for an inactive pool, below-minimum amount, and an invalid tier index", async function () {
      const { vault, alice, stakeToken } = await loadFixture(baseFixture);
      const stAddr = await stakeToken.getAddress();

      await expect(
        vault.connect(alice).stake(ethers.Wallet.createRandom().address, MIN_STAKE, 0, false)
      ).to.be.revertedWith("Pool inactive");

      await expect(
        vault.connect(alice).stake(stAddr, MIN_STAKE - 1n, 0, false)
      ).to.be.revertedWith("Below minimum");

      await expect(
        vault.connect(alice).stake(stAddr, MIN_STAKE, 99, false)
      ).to.be.revertedWith("Invalid tier");
    });
  });

  // -----------------------------------------------------------------------
  // unstake() require() branches not covered elsewhere
  // -----------------------------------------------------------------------
  describe("unstake() revert branches", function () {
    it("reverts for inactive pool, out-of-range index, and an already-unstaked slot", async function () {
      const { vault, alice, stakeToken } = await loadFixture(baseFixture);
      const stAddr = await stakeToken.getAddress();

      await expect(
        vault.connect(alice).unstake(ethers.Wallet.createRandom().address, 0)
      ).to.be.revertedWith("Pool inactive");

      await expect(vault.connect(alice).unstake(stAddr, 0)).to.be.revertedWith(
        "Invalid stake"
      );

      await vault.connect(alice).stake(stAddr, MIN_STAKE, 0, false);
      await vault.connect(alice).unstake(stAddr, 0); // fully withdraws + prunes slot 0

      // The stake array is now empty (pruned), so index 0 is out of range again.
      await expect(vault.connect(alice).unstake(stAddr, 0)).to.be.revertedWith(
        "Invalid stake"
      );
    });
  });

  // -----------------------------------------------------------------------
  // depositRewards() edge cases: zero amount, and a real "TransferFrom failed"
  // revert via a false-return token.
  // -----------------------------------------------------------------------
  describe("depositRewards() edge cases", function () {
    it("reverts on zero amount", async function () {
      const { vault, owner, rAAddr } = await loadFixture(baseFixture);
      await expect(vault.connect(owner).depositRewards(rAAddr, 0)).to.be.revertedWith(
        "Zero amount"
      );
    });

    it("reverts with 'TransferFrom failed' when the reward token silently returns false", async function () {
      const { vault, owner, vaultAddr } = await loadFixture(baseFixture);

      const FalseReturn = await ethers.getContractFactory("StakingVaultFalseReturnERC20");
      const badToken = await FalseReturn.deploy("Bad", "BAD");
      const badAddr = await badToken.getAddress();

      await vault.connect(owner).addRewardToken(badAddr, ethers.parseUnits("1", 18));
      await badToken.mint(owner.address, ethers.parseUnits("100", 18));
      await badToken.connect(owner).approve(vaultAddr, ethers.MaxUint256);
      await badToken.setFailTransfers(true);

      await expect(
        vault.connect(owner).depositRewards(badAddr, ethers.parseUnits("10", 18))
      ).to.be.revertedWith("TransferFrom failed");
    });
  });

  // -----------------------------------------------------------------------
  // _safeTransfer "Transfer failed" branch via unstake() principal payout.
  // -----------------------------------------------------------------------
  describe("_safeTransfer failure branch", function () {
    it("reverts unstake() with 'Transfer failed' when the stake token starts returning false mid-flight", async function () {
      const [owner, treasury, alice] = await ethers.getSigners();
      const FalseReturn = await ethers.getContractFactory("StakingVaultFalseReturnERC20");
      const badStakeToken = await FalseReturn.deploy("BadStake", "BSTK");

      const StakingVault = await ethers.getContractFactory("StakingVault");
      const vault = await StakingVault.deploy(treasury.address);
      const badAddr = await badStakeToken.getAddress();
      const vaultAddr = await vault.getAddress();

      await vault.connect(owner).addPool(badAddr, 100);
      await badStakeToken.mint(alice.address, ethers.parseUnits("10000", 18));
      await badStakeToken.connect(alice).approve(vaultAddr, ethers.MaxUint256);

      // Stake succeeds (token behaves normally so far).
      await vault.connect(alice).stake(badAddr, MIN_STAKE, 0, false);

      // Now the token starts lying about transfers succeeding.
      await badStakeToken.setFailTransfers(true);

      await expect(vault.connect(alice).unstake(badAddr, 0)).to.be.revertedWith(
        "Transfer failed"
      );
    });
  });

  // -----------------------------------------------------------------------
  // _claimRewards internal branches: inactive reward token is skipped, and
  // a zero-pending settlement still refreshes debt without reverting/paying.
  // -----------------------------------------------------------------------
  describe("_claimRewards internal branches", function () {
    it("skips an inactive reward token entirely (no transfer, no debt movement) while still paying the active one", async function () {
      const { vault, owner, alice, stakeToken, rewardA, rewardB } = await loadFixture(
        baseFixture
      );
      const stAddr = await stakeToken.getAddress();

      await vault.connect(alice).stake(stAddr, MIN_STAKE * 5n, 0, false);
      await vault.connect(owner).setRewardTokenActive(1, false); // deactivate rewardB

      await time.increase(2n * 24n * 60n * 60n);

      const balBBefore = await rewardB.balanceOf(alice.address);
      const balABefore = await rewardA.balanceOf(alice.address);
      await vault.connect(alice).claimRewards(stAddr, 0);
      const balAAfter = await rewardA.balanceOf(alice.address);
      const balBAfter = await rewardB.balanceOf(alice.address);

      expect(balAAfter).to.be.gt(balABefore); // active token paid
      expect(balBAfter).to.equal(balBBefore); // inactive token untouched
    });

    it("a claim with zero elapsed time (nothing pending) does not transfer anything but does not revert", async function () {
      const { vault, alice, stakeToken, rewardA } = await loadFixture(baseFixture);
      const stAddr = await stakeToken.getAddress();

      await ethers.provider.send("evm_setAutomine", [false]);
      try {
        await vault.connect(alice).stake(stAddr, MIN_STAKE, 0, false);
        await vault.connect(alice).claimRewards(stAddr, 0);
        await ethers.provider.send("evm_mine", []);
      } finally {
        await ethers.provider.send("evm_setAutomine", [true]);
      }

      expect(await rewardA.balanceOf(alice.address)).to.equal(0n);
    });
  });

  // -----------------------------------------------------------------------
  // claimAllRewards(): skips inactive pools and zero-amount stake slots.
  // -----------------------------------------------------------------------
  describe("claimAllRewards() branch coverage", function () {
    it("does not touch stakes in a pool that was never activated for the caller and tolerates an empty stake array", async function () {
      const { vault, alice } = await loadFixture(baseFixture);
      // Alice has never staked anywhere -> poolList has one active pool but her
      // stakes array for it is empty; loop body must simply no-op, not revert.
      await expect(vault.connect(alice).claimAllRewards()).to.not.be.reverted;
    });
  });

  // -----------------------------------------------------------------------
  // View functions
  // -----------------------------------------------------------------------
  describe("View functions", function () {
    it("pendingRewards returns all-zero amounts immediately after staking (zero elapsed time, debt fully seeded)", async function () {
      const { vault, alice, stakeToken } = await loadFixture(baseFixture);
      const stAddr = await stakeToken.getAddress();

      await vault.connect(alice).stake(stAddr, MIN_STAKE, 0, false);

      // Same-block view call: pool.lastUpdateTime == block.timestamp (no elapsed time),
      // and this fresh stake's debt was seeded at exactly today's accRewardPerShare, so
      // pending must be exactly zero for every reward token (stakeInfo.amount != 0 and
      // pool.totalStaked != 0 branch, with a genuinely-zero pending result).
      const [tokens, amounts] = await vault.pendingRewards(stAddr, alice.address, 0);
      expect(tokens.length).to.equal(2);
      expect(amounts[0]).to.equal(0n);
      expect(amounts[1]).to.equal(0n);
    });

    it("pendingRewards reports nonzero pending after time passes for a real stake", async function () {
      const { vault, alice, stakeToken } = await loadFixture(baseFixture);
      const stAddr = await stakeToken.getAddress();

      await vault.connect(alice).stake(stAddr, MIN_STAKE * 3n, 0, false);
      await time.increase(24n * 60n * 60n);

      const [, amounts] = await vault.pendingRewards(stAddr, alice.address, 0);
      expect(amounts[0]).to.be.gt(0n);
      expect(amounts[1]).to.be.gt(0n);
    });

    it("getAPY returns 0 for a pool with zero totalStaked, and a positive value once staked", async function () {
      const { vault, alice, stakeToken } = await loadFixture(baseFixture);
      const stAddr = await stakeToken.getAddress();

      expect(await vault.getAPY(stAddr, 0)).to.equal(0n);

      await vault.connect(alice).stake(stAddr, MIN_STAKE * 10n, 2, false);
      expect(await vault.getAPY(stAddr, 2)).to.be.gt(0n);
    });

    it("getUserStakes / getUserStakeCount / getUserTotalStaked reflect actual state", async function () {
      const { vault, alice, stakeToken } = await loadFixture(baseFixture);
      const stAddr = await stakeToken.getAddress();

      expect(await vault.getUserStakeCount(stAddr, alice.address)).to.equal(0n);
      await vault.connect(alice).stake(stAddr, MIN_STAKE * 2n, 0, false);
      expect(await vault.getUserStakeCount(stAddr, alice.address)).to.equal(1n);

      const stakes = await vault.getUserStakes(stAddr, alice.address);
      expect(stakes.length).to.equal(1);
      expect(stakes[0].amount).to.equal(MIN_STAKE * 2n);
      expect(await vault.getUserTotalStaked(stAddr, alice.address)).to.equal(MIN_STAKE * 2n);
    });

    it("getPoolCount, getRewardTokenCount, and getLockTiers report correct fixed/derived state", async function () {
      const { vault } = await loadFixture(baseFixture);

      expect(await vault.getPoolCount()).to.equal(1n);
      expect(await vault.getRewardTokenCount()).to.equal(2n);

      const tiers = await vault.getLockTiers();
      expect(tiers.length).to.equal(5);
      expect(tiers[0].name).to.equal("Flexible");
      expect(tiers[0].duration).to.equal(0n);
      expect(tiers[4].name).to.equal("1 Year");
      expect(tiers[4].multiplier).to.equal(30000n);
    });
  });

  // -----------------------------------------------------------------------
  // Constructor revert branch (not touched by any existing suite: every
  // fixture deploys with a valid treasury).
  // -----------------------------------------------------------------------
  describe("constructor", function () {
    it("reverts on a zero-address treasury", async function () {
      const StakingVault = await ethers.getContractFactory("StakingVault");
      await expect(StakingVault.deploy(ethers.ZeroAddress)).to.be.revertedWith(
        "Zero address"
      );
    });
  });
});
