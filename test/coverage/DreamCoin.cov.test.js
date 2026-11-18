const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  loadFixture,
  time,
} = require("@nomicfoundation/hardhat-network-helpers");

// Additional coverage for DreamCoin.sol targeting lines/branches left uncovered by the
// existing test/DreamCoin.test.js suite (see coverage-baseline.txt):
//   - admin setters: setDevFund, removeMinter, setExcludedFromLimits (onlyOwner
//     success + non-owner revert + require reverts)
//   - view helpers: getLockedRewards, getHalvingsOccurred
//   - constructor zero-address revert
//   - mine() revert paths: not-a-minter, zero mining power, max supply reached
//   - the reward-clamp branch (requested reward > remaining headroom)
//   - the `to == address(0)` half of the _update() early-return OR, reached only via a
//     direct ERC20Burnable.burn() call (the internal auto-burn path short-circuits on
//     the `_burning` guard before ever reaching that line).

const DENOMINATOR = 10000n;
const MAX_SUPPLY = 21_000_000n * 10n ** 18n;

describe("DreamCoin — coverage", function () {
  async function deployFixture() {
    const [owner, devFund, treasury, minter, alice, bob, other] =
      await ethers.getSigners();

    const DreamCoin = await ethers.getContractFactory("DreamCoin");
    const dream = await DreamCoin.deploy(devFund.address, treasury.address);
    await dream.waitForDeployment();

    await dream.connect(owner).addMinter(minter.address);

    return { dream, owner, devFund, treasury, minter, alice, bob, other };
  }

  // ============ Constructor ============
  describe("Constructor", function () {
    it("reverts when devFund or treasury is the zero address", async function () {
      const [owner, devFund, treasury] = await ethers.getSigners();
      const DreamCoin = await ethers.getContractFactory("DreamCoin");

      await expect(
        DreamCoin.deploy(ethers.ZeroAddress, treasury.address)
      ).to.be.revertedWith("Zero address");

      await expect(
        DreamCoin.deploy(devFund.address, ethers.ZeroAddress)
      ).to.be.revertedWith("Zero address");
    });
  });

  // ============ mine() revert paths ============
  describe("mine() guard reverts", function () {
    it("reverts when called by a non-minter", async function () {
      const { dream, alice, bob } = await loadFixture(deployFixture);
      await expect(
        dream.connect(alice).mine(bob.address, 100)
      ).to.be.revertedWith("DreamCoin: not authorized to mint");
    });

    it("reverts when miningPower is zero", async function () {
      const { dream, minter, alice } = await loadFixture(deployFixture);
      await expect(
        dream.connect(minter).mine(alice.address, 0)
      ).to.be.revertedWith("DreamCoin: zero mining power");
    });

    it("clamps the reward to the remaining headroom when the requested reward exceeds it, then reverts with 'max supply reached' on the next call", async function () {
      const { dream, minter, alice, devFund } = await loadFixture(
        deployFixture
      );

      const remainingBefore = await dream.remainingSupply();
      expect(remainingBefore).to.be.gt(0n);

      // Request a wildly oversized reward (way more than the entire remaining supply)
      // to force the `reward > remaining` clamp branch.
      const hugeMiningPower = 10n ** 30n;
      const tx = await dream.connect(minter).mine(alice.address, hugeMiningPower);
      await tx.wait();

      // The full remaining headroom must now be reserved as pending locked rewards,
      // exactly saturating the cap (never exceeding it).
      const totalSupply = await dream.totalSupply();
      const pendingLocked = await dream.pendingLockedRewards();
      expect(totalSupply + pendingLocked).to.equal(MAX_SUPPLY);
      expect(await dream.remainingSupply()).to.equal(0n);

      // A further mine() call must now revert: no headroom left at all.
      await expect(
        dream.connect(minter).mine(alice.address, 1)
      ).to.be.revertedWith("DreamCoin: max supply reached");

      // Sanity: the miner and dev fund did get non-zero locked tranches from the
      // clamped reward.
      expect(await dream.lockedRewards(alice.address)).to.be.gt(0n);
      expect(await dream.lockedRewards(devFund.address)).to.be.gt(0n);
    });
  });

  // ============ View helpers ============
  describe("View helpers", function () {
    it("getLockedRewards() returns the aggregate amount and earliest unlock time", async function () {
      const { dream, minter, alice } = await loadFixture(deployFixture);

      let [amount, unlockTime] = await dream.getLockedRewards(alice.address);
      expect(amount).to.equal(0n);
      expect(unlockTime).to.equal(0n);

      const tx = await dream.connect(minter).mine(alice.address, 10000);
      await tx.wait();

      [amount, unlockTime] = await dream.getLockedRewards(alice.address);
      expect(amount).to.equal(await dream.lockedRewards(alice.address));
      expect(unlockTime).to.equal(await dream.rewardUnlockTime(alice.address));
      expect(amount).to.be.gt(0n);
      expect(unlockTime).to.be.gt(0n);
    });

    it("getHalvingsOccurred() returns 0 right after deploy (no halving has happened yet)", async function () {
      const { dream } = await loadFixture(deployFixture);
      expect(await dream.getHalvingsOccurred()).to.equal(0n);
    });
  });

  // ============ Admin setters ============
  describe("Admin setters", function () {
    it("setDevFund(): owner can update, emits DevFundUpdated, reverts on zero address and for non-owner", async function () {
      const { dream, owner, alice, other } = await loadFixture(
        deployFixture
      );

      await expect(dream.connect(owner).setDevFund(other.address))
        .to.emit(dream, "DevFundUpdated")
        .withArgs(other.address);
      expect(await dream.devFund()).to.equal(other.address);

      await expect(
        dream.connect(owner).setDevFund(ethers.ZeroAddress)
      ).to.be.revertedWith("Zero address");

      await expect(dream.connect(alice).setDevFund(alice.address)).to.be
        .reverted; // Ownable custom error, non-owner
    });

    it("removeMinter(): owner can revoke a minter, emits MinterRemoved, and the removed minter can no longer mine()", async function () {
      const { dream, owner, minter, alice, other } = await loadFixture(
        deployFixture
      );

      expect(await dream.isMinter(minter.address)).to.equal(true);

      await expect(dream.connect(owner).removeMinter(minter.address))
        .to.emit(dream, "MinterRemoved")
        .withArgs(minter.address);

      expect(await dream.isMinter(minter.address)).to.equal(false);

      await expect(
        dream.connect(minter).mine(alice.address, 10000)
      ).to.be.revertedWith("DreamCoin: not authorized to mint");

      await expect(dream.connect(other).removeMinter(minter.address)).to.be
        .reverted; // non-owner
    });

    it("setExcludedFromLimits(): owner can toggle exclusion, reverts for non-owner", async function () {
      const { dream, owner, alice, bob } = await loadFixture(deployFixture);

      expect(await dream.isExcludedFromLimits(alice.address)).to.equal(
        false
      );

      await dream.connect(owner).setExcludedFromLimits(alice.address, true);
      expect(await dream.isExcludedFromLimits(alice.address)).to.equal(true);

      await dream.connect(owner).setExcludedFromLimits(alice.address, false);
      expect(await dream.isExcludedFromLimits(alice.address)).to.equal(
        false
      );

      await expect(
        dream.connect(bob).setExcludedFromLimits(bob.address, true)
      ).to.be.reverted; // non-owner
    });
  });

  // ============ _update() to==address(0) branch (direct burn) ============
  describe("Direct burn via ERC20Burnable", function () {
    it("burn() moves through the `to == address(0)` early-return path without triggering a second auto-burn", async function () {
      const { dream, treasury, alice } = await loadFixture(deployFixture);

      const amount = 1000n * 10n ** 18n;
      await dream.connect(treasury).transfer(alice.address, amount);
      const aliceBalBefore = await dream.balanceOf(alice.address);
      const totalBurnedBefore = await dream.totalBurned();
      const totalSupplyBefore = await dream.totalSupply();

      const burnAmount = aliceBalBefore / 2n;
      await expect(dream.connect(alice).burn(burnAmount))
        .to.emit(dream, "Transfer")
        .withArgs(alice.address, ethers.ZeroAddress, burnAmount);

      expect(await dream.balanceOf(alice.address)).to.equal(
        aliceBalBefore - burnAmount
      );
      expect(await dream.totalSupply()).to.equal(
        totalSupplyBefore - burnAmount
      );
      // Direct burn() does NOT go through the 1% auto-burn-on-transfer logic, so
      // totalBurned (which only tracks the auto-burn accounting) must be unchanged.
      expect(await dream.totalBurned()).to.equal(totalBurnedBefore);
    });
  });
});
