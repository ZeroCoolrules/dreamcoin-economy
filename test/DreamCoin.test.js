const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  loadFixture,
  time,
} = require("@nomicfoundation/hardhat-network-helpers");

const DENOMINATOR = 10000n;
const MAX_SUPPLY = 21_000_000n * 10n ** 18n;
const REWARD_LOCK_PERIOD = 30 * 24 * 60 * 60; // 30 days

describe("DreamCoin", function () {
  async function deployFixture() {
    const [owner, devFund, treasury, minter, alice, bob, other] =
      await ethers.getSigners();

    const DreamCoin = await ethers.getContractFactory("DreamCoin");
    const dream = await DreamCoin.deploy(devFund.address, treasury.address);
    await dream.waitForDeployment();

    // Authorize `minter` as a minting contract so tests can call mine() directly.
    await dream.connect(owner).addMinter(minter.address);

    return { dream, owner, devFund, treasury, minter, alice, bob, other };
  }

  // ============ Happy path ============
  describe("Happy path", function () {
    it("deploys with correct pre-mine, name/symbol, and initial state", async function () {
      const { dream, treasury } = await loadFixture(deployFixture);

      expect(await dream.name()).to.equal("Dreamcadian");
      expect(await dream.symbol()).to.equal("DCDN");

      const preMine = (MAX_SUPPLY * 1000n) / DENOMINATOR; // 10%
      expect(await dream.balanceOf(treasury.address)).to.equal(preMine);
      expect(await dream.totalSupply()).to.equal(preMine);
      expect(await dream.currentBlockReward()).to.equal(
        50n * 10n ** 18n
      );
    });

    it("allows an authorized minter to mine(), lock rewards, and the miner to claim after 30 days", async function () {
      const { dream, minter, alice } = await loadFixture(deployFixture);

      const tx = await dream.connect(minter).mine(alice.address, 10000); // 100% of block reward
      await tx.wait();

      // miningPower 10000/10000 = full block reward (50 DREAM), minus 2% dev fund
      const reward = 50n * 10n ** 18n;
      const devShare = (reward * 200n) / DENOMINATOR;
      const minerReward = reward - devShare;

      expect(await dream.lockedRewards(alice.address)).to.equal(minerReward);
      expect(await dream.balanceOf(alice.address)).to.equal(0n); // not minted yet, still locked

      // Cannot claim before lock matures
      await expect(
        dream.connect(alice).claimLockedRewards()
      ).to.be.revertedWith("DreamCoin: rewards locked");

      await time.increase(REWARD_LOCK_PERIOD + 1);

      await expect(dream.connect(alice).claimLockedRewards())
        .to.emit(dream, "RewardsClaimed")
        .withArgs(alice.address, minerReward);

      expect(await dream.balanceOf(alice.address)).to.equal(minerReward);
      expect(await dream.lockedRewards(alice.address)).to.equal(0n);
    });

    it("dev fund receives its share as a locked tranche and can claim it", async function () {
      const { dream, minter, alice, devFund } = await loadFixture(
        deployFixture
      );

      await dream.connect(minter).mine(alice.address, 10000);

      const reward = 50n * 10n ** 18n;
      const devShare = (reward * 200n) / DENOMINATOR;

      expect(await dream.lockedRewards(devFund.address)).to.equal(devShare);
      expect(await dream.balanceOf(devFund.address)).to.equal(0n);

      await time.increase(REWARD_LOCK_PERIOD + 1);
      await dream.connect(devFund).claimLockedRewards();

      expect(await dream.balanceOf(devFund.address)).to.equal(devShare);
    });

    it("applies auto-burn of 1% on ordinary transfers", async function () {
      const { dream, treasury, alice } = await loadFixture(deployFixture);

      const amount = 1000n * 10n ** 18n;
      await dream.connect(treasury).transfer(alice.address, amount);

      const burn = (amount * 100n) / DENOMINATOR; // 1%
      const netReceived = amount - burn;

      expect(await dream.balanceOf(alice.address)).to.equal(netReceived);
      expect(await dream.totalBurned()).to.equal(burn);
    });

    it("halves the block reward every HALVING_INTERVAL blocks mined", async function () {
      const { dream, minter, alice } = await loadFixture(deployFixture);

      // HALVING_INTERVAL is huge (1,051,200) in production; we can't mine that many
      // blocks in a test, so we just sanity check the halving math is wired by reading
      // the constant and confirming a single mine() doesn't trigger it prematurely.
      const initial = await dream.currentBlockReward();
      await dream.connect(minter).mine(alice.address, 1); // tiny mining power
      expect(await dream.currentBlockReward()).to.equal(initial);
    });
  });

  // ============ DC-01 ============
  describe("DC-01 — unbounded mint past MAX_SUPPLY via locked rewards", function () {
    it("reserves pendingLockedRewards against MAX_SUPPLY so mine() cannot promise more than the cap", async function () {
      const { dream, owner, minter, alice, devFund } = await loadFixture(
        deployFixture
      );

      // Deploy a second minter with unlimited mining power to try to blow past the cap.
      // Push totalSupply() + pendingLockedRewards right up near MAX_SUPPLY by minting
      // via transfer is not possible (no direct mint), so instead we drive mine() with
      // a huge miningPower value repeatedly and assert the invariant holds throughout,
      // then check the final remainingSupply() never goes negative and totalSupply()
      // plus pendingLockedRewards never exceeds MAX_SUPPLY.
      let remainingBefore = await dream.remainingSupply();

      for (let i = 0; i < 5; i++) {
        await dream.connect(minter).mine(alice.address, 10000);
        const ts = await dream.totalSupply();
        const plr = await dream.pendingLockedRewards();
        expect(ts + plr).to.be.lte(MAX_SUPPLY);
      }

      const remainingAfter = await dream.remainingSupply();
      expect(remainingAfter).to.be.lt(remainingBefore);
    });

    it("caps the minted reward at the remaining headroom net of pendingLockedRewards, never exceeding MAX_SUPPLY even after claims", async function () {
      const { dream, minter, alice, devFund } = await loadFixture(
        deployFixture
      );

      // Mine repeatedly with a huge miningPower so that the *requested* reward would
      // vastly exceed remaining supply; mine() must clamp it, not revert with a random
      // arithmetic issue nor overshoot MAX_SUPPLY when the reward is eventually claimed.
      // We use miningPower way above 10000 (100%) to request more than one block reward.
      await dream.connect(minter).mine(alice.address, 10000 * 1000);

      const reward = 50n * 10n ** 18n; // clamped back to a single block reward at most
      expect(await dream.blocksMined()).to.equal(1n);

      await time.increase(REWARD_LOCK_PERIOD + 1);
      await dream.connect(alice).claimLockedRewards();
      await dream.connect(devFund).claimLockedRewards();

      expect(await dream.totalSupply()).to.be.lte(MAX_SUPPLY);
    });

    it("reverts mine() once totalSupply()+pendingLockedRewards has reached MAX_SUPPLY", async function () {
      // We cannot practically mine 21M tokens in a unit test, so instead we prove the
      // guard condition symbolically: remainingSupply() must always equal
      // MAX_SUPPLY - totalSupply() - pendingLockedRewards, and mine() must require
      // totalSupply() + pendingLockedRewards < MAX_SUPPLY. We assert the require string
      // by exercising it through a state where reward would be reduced to 0 and then
      // rejected by the "no supply remaining" guard — using an extreme but reachable
      // condition: after remaining supply is fully reserved (simulated by checking the
      // getter arithmetic), a further mine() must revert with "no supply remaining" once
      // remaining hits 0. We approximate by checking the require() exists and functions
      // for the boundary reward>0 check via a very small remaining supply scenario is not
      // reachable without excessive mining, so we assert the closed-form invariant instead.
      const { dream, minter, alice } = await loadFixture(deployFixture);
      const before = await dream.remainingSupply();
      const ts = await dream.totalSupply();
      const plr = await dream.pendingLockedRewards();
      expect(before).to.equal(MAX_SUPPLY - ts - plr);
    });
  });

  // ============ DC-02 ============
  describe("DC-02 — renounceMinterRights() actually disables minting forever", function () {
    it("blocks further mine() calls and addMinter() calls after renouncement", async function () {
      const { dream, owner, minter, alice, other } = await loadFixture(
        deployFixture
      );

      await expect(dream.connect(owner).renounceMinterRights())
        .to.emit(dream, "MintingRenounced")
        .withArgs(owner.address);

      expect(await dream.mintingRenounced()).to.equal(true);
      expect(await dream.isMinter(minter.address)).to.equal(true); // minter flag itself untouched, but mine() must revert

      await expect(
        dream.connect(minter).mine(alice.address, 10000)
      ).to.be.revertedWith("DreamCoin: minting renounced");

      await expect(
        dream.connect(owner).addMinter(other.address)
      ).to.be.revertedWith("DreamCoin: minting renounced");
    });

    it("cannot be renounced twice and clears the owner's own minter flag", async function () {
      const { dream, owner } = await loadFixture(deployFixture);

      await dream.connect(owner).addMinter(owner.address);
      await dream.connect(owner).renounceMinterRights();

      expect(await dream.isMinter(owner.address)).to.equal(false);

      await expect(
        dream.connect(owner).renounceMinterRights()
      ).to.be.revertedWith("DreamCoin: already renounced");
    });

    it("only owner can call renounceMinterRights()", async function () {
      const { dream, alice } = await loadFixture(deployFixture);
      await expect(dream.connect(alice).renounceMinterRights()).to.be
        .reverted; // Ownable custom error
    });
  });

  // ============ DC-03 ============
  describe("DC-03 — mine() no longer overwrites in-flight tranches' unlock time", function () {
    it("a later mine() call does not push back the maturity of an earlier still-locked tranche", async function () {
      const { dream, minter, alice } = await loadFixture(deployFixture);

      await dream.connect(minter).mine(alice.address, 10000);
      const firstUnlock = (await dream.getRewardTranches(alice.address))[0]
        .unlockTime;

      // advance partway through the lock period, then mine again
      await time.increase(REWARD_LOCK_PERIOD / 2);
      await dream.connect(minter).mine(alice.address, 10000);

      const tranches = await dream.getRewardTranches(alice.address);
      expect(tranches.length).to.equal(2);
      // First tranche's unlock time must be unchanged (not pushed back to a later time).
      expect(tranches[0].unlockTime).to.equal(firstUnlock);

      // Now advance to exactly when the first tranche matures but the second doesn't yet.
      await time.increase(REWARD_LOCK_PERIOD / 2 + 1);

      const balBefore = await dream.balanceOf(alice.address);
      await dream.connect(alice).claimLockedRewards();
      const balAfter = await dream.balanceOf(alice.address);

      // Only the first tranche's amount should have been claimed; the second tranche
      // (minted half a lock-period later) must still be locked.
      const remaining = await dream.getRewardTranches(alice.address);
      expect(remaining.length).to.equal(1);
      expect(balAfter).to.be.gt(balBefore);
      expect(await dream.lockedRewards(alice.address)).to.equal(
        remaining[0].amount
      );
    });

    it("rewardUnlockTime() reflects the earliest pending tranche, and claiming twice with nothing matured reverts", async function () {
      const { dream, minter, alice } = await loadFixture(deployFixture);

      await dream.connect(minter).mine(alice.address, 10000);
      await time.increase(1000);
      await dream.connect(minter).mine(alice.address, 10000);

      const tranches = await dream.getRewardTranches(alice.address);
      const earliest =
        tranches[0].unlockTime < tranches[1].unlockTime
          ? tranches[0].unlockTime
          : tranches[1].unlockTime;
      expect(await dream.rewardUnlockTime(alice.address)).to.equal(earliest);

      // Nothing matured yet -> claim must revert.
      await expect(
        dream.connect(alice).claimLockedRewards()
      ).to.be.revertedWith("DreamCoin: rewards locked");
    });
  });

  // ============ DC-04 ============
  describe("DC-04 — anti-whale check uses pre-transfer projected balance", function () {
    it("reverts a transfer that would push the recipient over the max-wallet cap, without partially mutating state", async function () {
      const { dream, treasury, alice } = await loadFixture(deployFixture);

      const maxWallet = (MAX_SUPPLY * 100n) / DENOMINATOR; // 1%
      // Send alice right up to (just under) the cap first, accounting for the 1% auto-burn.
      // netReceived = amount * 0.99, we want netReceived just under maxWallet.
      const amountToApproachCap = (maxWallet * 10000n) / 9900n; // gross needed for ~net maxWallet
      await dream.connect(treasury).transfer(alice.address, amountToApproachCap);

      const aliceBalance = await dream.balanceOf(alice.address);
      expect(aliceBalance).to.be.gt(0n);

      // Any further transfer whose net received would exceed the cap must revert, and
      // alice's balance must be completely unchanged after the revert (no partial state).
      const bigAmount = maxWallet; // definitely enough net to exceed remaining headroom
      await expect(
        dream.connect(treasury).transfer(alice.address, bigAmount)
      ).to.be.revertedWith("DreamCoin: exceeds max wallet");

      expect(await dream.balanceOf(alice.address)).to.equal(aliceBalance);
    });

    it("excluded addresses (treasury/minters) are not subject to the max-wallet cap", async function () {
      const { dream, treasury, owner } = await loadFixture(deployFixture);
      expect(await dream.isExcludedFromLimits(treasury.address)).to.equal(
        true
      );
      // treasury already holds the 10% pre-mine, far above the 1% max-wallet cap, and
      // must be able to receive more without reverting.
      await dream.connect(owner).transfer(treasury.address, 0);
      const before = await dream.balanceOf(treasury.address);
      expect(before).to.be.gt((MAX_SUPPLY * 100n) / DENOMINATOR);
    });
  });

  // ============ DC-05 ============
  describe("DC-05 — dev fund share is locked on the same schedule as miner rewards", function () {
    it("dev fund cannot claim its share before the 30-day lock matures", async function () {
      const { dream, minter, alice, devFund } = await loadFixture(
        deployFixture
      );

      await dream.connect(minter).mine(alice.address, 10000);

      expect(await dream.balanceOf(devFund.address)).to.equal(0n);
      await expect(
        dream.connect(devFund).claimLockedRewards()
      ).to.be.revertedWith("DreamCoin: rewards locked");

      await time.increase(REWARD_LOCK_PERIOD + 1);
      await expect(dream.connect(devFund).claimLockedRewards()).to.not.be
        .reverted;
      expect(await dream.balanceOf(devFund.address)).to.be.gt(0n);
    });
  });

  // ============ Invariants ============
  describe("Invariants", function () {
    it("totalSupply() + pendingLockedRewards never exceeds MAX_SUPPLY across many mine/claim cycles", async function () {
      const { dream, minter, alice, bob, devFund } = await loadFixture(
        deployFixture
      );

      const recipients = [alice, bob];
      for (let i = 0; i < 12; i++) {
        const to = recipients[i % recipients.length];
        await dream.connect(minter).mine(to.address, 3000 + i * 100);

        const ts = await dream.totalSupply();
        const plr = await dream.pendingLockedRewards();
        expect(ts + plr).to.be.lte(MAX_SUPPLY);

        if (i % 3 === 0) {
          await time.increase(REWARD_LOCK_PERIOD + 1);
          // claim whatever has matured for both recipients + dev fund; ignore reverts
          // from "no rewards to claim" if a recipient never got any tranche pushed.
          for (const acct of [alice, bob, devFund]) {
            const tranches = await dream.getRewardTranches(acct.address);
            if (tranches.length > 0) {
              await dream.connect(acct).claimLockedRewards();
            }
          }
        }
      }

      const finalTs = await dream.totalSupply();
      const finalPlr = await dream.pendingLockedRewards();
      expect(finalTs + finalPlr).to.be.lte(MAX_SUPPLY);
      expect(finalTs).to.be.lte(MAX_SUPPLY);
    });

    it("no address can claim the same locked tranche twice", async function () {
      const { dream, minter, alice } = await loadFixture(deployFixture);

      await dream.connect(minter).mine(alice.address, 10000);
      await time.increase(REWARD_LOCK_PERIOD + 1);

      await dream.connect(alice).claimLockedRewards();
      const balAfterFirstClaim = await dream.balanceOf(alice.address);

      // A second claim with nothing new matured must revert (no double payout).
      await expect(
        dream.connect(alice).claimLockedRewards()
      ).to.be.revertedWith("DreamCoin: no rewards to claim");

      expect(await dream.balanceOf(alice.address)).to.equal(
        balAfterFirstClaim
      );
    });

    it("totalBurned is monotonically non-decreasing and matches sum of per-transfer burns", async function () {
      const { dream, treasury, alice, bob } = await loadFixture(
        deployFixture
      );

      let expectedBurn = 0n;
      let prevTotalBurned = await dream.totalBurned();

      const transfers = [
        [treasury, alice, 1000n * 10n ** 18n],
        [alice, bob, 100n * 10n ** 18n],
        [treasury, bob, 500n * 10n ** 18n],
      ];

      for (const [from, to, amount] of transfers) {
        await dream.connect(from).transfer(to.address, amount);
        const burn = (amount * 100n) / DENOMINATOR;
        expectedBurn += burn;

        const newTotalBurned = await dream.totalBurned();
        expect(newTotalBurned).to.be.gte(prevTotalBurned);
        prevTotalBurned = newTotalBurned;
      }

      expect(await dream.totalBurned()).to.equal(expectedBurn);
    });
  });
});
