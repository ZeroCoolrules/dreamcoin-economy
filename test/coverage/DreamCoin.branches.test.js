const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

// Branch-coverage + behaviour tests for DreamCoin.sol added in Task 1 (bob/finish-dcdn).
// Covers real behaviour that had no test:
//   - the halving schedule actually firing (the existing "halves the block reward" test never
//     reaches HALVING_INTERVAL = 1,051,200 mine() calls); we jump `blocksMined` via
//     hardhat_setStorageAt instead of sending a million transactions
//   - the long tail: block reward halving down to dust, after which mine() stops for good
//   - dev-fund dust: reward < 50 wei -> devShare rounds to 0 -> no dev tranche
//   - burns re-open mint headroom (documents finding E-2 in docs/ALLOCATION.md)
//   - DC-07: tranche FIFO (O(1) mine()), bounded claimLockedRewardsUpTo(), ordering invariant
//   - addMinter() access control + zero-address check
//
// Deliberately NOT covered (unreachable/defensive, see docs/BOB-REPORT.md): nonReentrant
// else-arms on mine()/claimLockedRewards() (no external calls to re-enter from),
// `minerReward > 0` else (impossible once reward > 0), the claim-time cap re-check, and
// `currentBlockReward > 0` else (the tx that would halve to 0 reverts as a whole).

const E18 = 10n ** 18n;
const HALVING_INTERVAL = 1_051_200n;
const LOCK = 30n * 24n * 3600n;

// Locate the storage slot of the public uint256 `blocksMined` empirically (robust to layout
// changes such as Ownable -> Ownable2Step): find a slot holding the current value, write a probe
// value, and confirm the getter reflects it.
async function findBlocksMinedSlot(dream) {
  const addr = await dream.getAddress();
  const current = await dream.blocksMined();
  for (let slot = 0; slot < 64; slot++) {
    const raw = BigInt(await ethers.provider.getStorage(addr, slot));
    if (raw !== current) continue;
    await setSlot(addr, slot, 987654321n);
    const seen = await dream.blocksMined();
    await setSlot(addr, slot, current);
    if (seen === 987654321n) return slot;
  }
  throw new Error("blocksMined slot not found");
}

async function setSlot(addr, slot, value) {
  await network.provider.send("hardhat_setStorageAt", [addr, ethers.toQuantity(slot), ethers.zeroPadValue(ethers.toBeHex(value), 32)]);
}

describe("DreamCoin - branches (Task 1)", function () {
  async function fixture() {
    const [owner, devFund, treasury, minter, alice, bob] = await ethers.getSigners();
    const dream = await (await ethers.getContractFactory("DreamCoin")).deploy(devFund.address, treasury.address);
    await dream.addMinter(minter.address);
    // a few real mines so blocksMined != 0 and the slot probe is unambiguous
    for (let i = 0; i < 3; i++) await dream.connect(minter).mine(alice.address, 1);
    const slot = await findBlocksMinedSlot(dream);
    return { dream, owner, devFund, treasury, minter, alice, bob, slot, addr: await dream.getAddress() };
  }

  // ------------------------------------------------------------------ halving
  describe("Halving schedule", function () {
    it("halves exactly when blocksMined hits a multiple of HALVING_INTERVAL, and the halved reward applies to that same mine()", async function () {
      const { dream, minter, alice, slot, addr } = await loadFixture(fixture);
      await setSlot(addr, slot, HALVING_INTERVAL - 1n);
      await expect(dream.connect(minter).mine(alice.address, 10000)).to.not.emit(dream, "HalvingOccurred");
      expect(await dream.currentBlockReward()).to.equal(50n * E18);

      // blocksMined is now exactly HALVING_INTERVAL
      const lockedBefore = await dream.lockedRewards(alice.address);
      const tx = await dream.connect(minter).mine(alice.address, 10000);
      const rcpt = await tx.wait();
      await expect(tx).to.emit(dream, "HalvingOccurred").withArgs(25n * E18, rcpt.blockNumber);
      expect(await dream.currentBlockReward()).to.equal(25n * E18);
      expect(await dream.lastHalvingBlock()).to.equal(BigInt(rcpt.blockNumber));
      expect(await dream.getHalvingsOccurred()).to.equal(1n);
      // 25 DCDN reward (not 50), miner gets 98%
      expect((await dream.lockedRewards(alice.address)) - lockedBefore).to.equal((25n * E18 * 98n) / 100n);

      // next call (blocksMined = INTERVAL + 1) does not halve again
      await expect(dream.connect(minter).mine(alice.address, 10000)).to.not.emit(dream, "HalvingOccurred");

      await setSlot(addr, slot, 2n * HALVING_INTERVAL);
      await expect(dream.connect(minter).mine(alice.address, 10000))
        .to.emit(dream, "HalvingOccurred").withArgs(125n * E18 / 10n, (await ethers.provider.getBlockNumber()) + 1);
      expect(await dream.getHalvingsOccurred()).to.equal(2n);
    });

    it("the tail: after 65 halvings the reward is 1 wei; the 66th would round to 0, so mine() reverts and mining halts for good", async function () {
      const { dream, minter, alice, slot, addr } = await loadFixture(fixture);
      for (let k = 1n; k <= 65n; k++) {
        await setSlot(addr, slot, k * HALVING_INTERVAL);
        await dream.connect(minter).mine(alice.address, 10000);
      }
      expect(await dream.currentBlockReward()).to.equal(1n); // floor(50e18 / 2^65)
      expect(await dream.getHalvingsOccurred()).to.equal(65n);

      // Below the next boundary a 1-wei reward is still minted (devShare rounds to 0).
      await expect(dream.connect(minter).mine(alice.address, 10000)).to.emit(dream, "BlockMined").withArgs(alice.address, 1n, (await ethers.provider.getBlockNumber()) + 1);
      // Any fractional power now rounds the reward to 0.
      await expect(dream.connect(minter).mine(alice.address, 9999)).to.be.revertedWith("DreamCoin: no supply remaining");

      // At the 66th boundary the halving would set the reward to 0 -> the whole tx reverts, so
      // blocksMined can never advance past it: emission is permanently over although
      // remainingSupply() is still ~18.9M.
      await setSlot(addr, slot, 66n * HALVING_INTERVAL);
      await expect(dream.connect(minter).mine(alice.address, 10000)).to.be.revertedWith("DreamCoin: no supply remaining");
      expect(await dream.currentBlockReward()).to.equal(1n);
      expect(await dream.remainingSupply()).to.be.gt(18_000_000n * E18);
    });
  });

  // ------------------------------------------------------------------ dust & headroom
  describe("Dev-fund dust and burn-reopened headroom", function () {
    it("after the cap is saturated, a burn re-opens headroom (finding E-2) and a <50 wei reward gives the dev fund nothing", async function () {
      const { dream, minter, alice, bob, treasury, devFund } = await loadFixture(fixture);
      await dream.connect(minter).mine(alice.address, 10n ** 30n); // reserve everything
      expect(await dream.remainingSupply()).to.equal(0n);
      await expect(dream.connect(minter).mine(bob.address, 1)).to.be.revertedWith("DreamCoin: max supply reached");

      // A holder burns 10 wei -> totalSupply drops -> 10 wei is mintable again.
      await dream.connect(treasury).burn(10n);
      expect(await dream.remainingSupply()).to.equal(10n);

      const devLockedBefore = await dream.lockedRewards(devFund.address);
      const devTranchesBefore = (await dream.getRewardTranches(devFund.address)).length;
      const tx = dream.connect(minter).mine(bob.address, 10000);
      await expect(tx).to.emit(dream, "BlockMined").withArgs(bob.address, 10n, (await ethers.provider.getBlockNumber()) + 1);
      // 10 * 200 / 10000 = 0 -> no dev tranche, the miner gets the full 10 wei
      expect(await dream.lockedRewards(bob.address)).to.equal(10n);
      expect(await dream.lockedRewards(devFund.address)).to.equal(devLockedBefore);
      expect((await dream.getRewardTranches(devFund.address)).length).to.equal(devTranchesBefore);
      expect(await dream.remainingSupply()).to.equal(0n);
    });
  });

  // ------------------------------------------------------------------ DC-03 / DC-07 ordering
  describe("rewardUnlockTime after a partial claim (FIFO)", function () {
    it("claiming the oldest of three tranches keeps the rest in maturity order, and rewardUnlockTime reports the earliest remaining one", async function () {
      const { dream, minter, bob } = await loadFixture(fixture);
      const ts = [];
      for (let i = 0; i < 3; i++) {
        const tx = await dream.connect(minter).mine(bob.address, 10000);
        ts.push(BigInt((await ethers.provider.getBlock((await tx.wait()).blockNumber)).timestamp) + LOCK);
        await time.increase(24 * 3600);
      }
      // only tranche 0 has matured
      await time.increaseTo(ts[0]);
      await dream.connect(bob).claimLockedRewards();

      const tranches = await dream.getRewardTranches(bob.address);
      expect(tranches.map((t) => t.unlockTime)).to.deep.equal([ts[1], ts[2]]);
      expect(await dream.rewardUnlockTime(bob.address)).to.equal(ts[1]);
      const [, earliest] = await dream.getLockedRewards(bob.address);
      expect(earliest).to.equal(ts[1]);
    });
  });

  // ------------------------------------------------------------------ DC-07
  describe("DC-07: mine() gas no longer grows with pending tranches", function () {
    it("gas for mine() is flat whether the dev fund has 5 or 300 unclaimed tranches (was ~4.8k gas per tranche)", async function () {
      const { dream, minter, alice } = await loadFixture(fixture);
      const gasAt = async () => (await (await dream.connect(minter).mine(alice.address, 10000)).wait()).gasUsed;
      const early = await gasAt();
      for (let i = 0; i < 300; i++) await dream.connect(minter).mine(alice.address, 10000);
      const late = await gasAt();
      // Old implementation: late - early ≈ 300 * 4.8k * 2 (to + devFund) ≈ 2.9M gas.
      const diff = late > early ? late - early : early - late;
      expect(diff).to.be.lt(5_000n);
      expect(late).to.be.lt(200_000n);
      expect((await dream.getRewardTranches(alice.address)).length).to.equal(305);
    });

    it("claimLockedRewardsUpTo() claims matured tranches in bounded chunks, oldest first", async function () {
      const { dream, minter, devFund } = await loadFixture(fixture);
      // fixture already mined 3x (devFund got 3 tiny tranches); add 10 full ones
      for (let i = 0; i < 10; i++) await dream.connect(minter).mine(devFund.address, 10000);
      const before = await dream.getRewardTranches(devFund.address);
      const n = before.length;
      await time.increase(LOCK + 1n);

      await expect(dream.connect(devFund).claimLockedRewardsUpTo(0)).to.be.revertedWith("DreamCoin: zero maxTranches");

      const firstFour = before.slice(0, 4).reduce((s, t) => s + t.amount, 0n);
      await expect(dream.connect(devFund).claimLockedRewardsUpTo(4))
        .to.emit(dream, "RewardsClaimed").withArgs(devFund.address, firstFour);
      const after = await dream.getRewardTranches(devFund.address);
      expect(after.length).to.equal(n - 4);
      expect(after[0].unlockTime).to.equal(before[4].unlockTime);
      expect(await dream.rewardUnlockTime(devFund.address)).to.equal(before[4].unlockTime);

      // the rest in one go
      await dream.connect(devFund).claimLockedRewards();
      expect((await dream.getRewardTranches(devFund.address)).length).to.equal(0);
      expect(await dream.lockedRewards(devFund.address)).to.equal(0n);
      expect(await dream.rewardUnlockTime(devFund.address)).to.equal(0n);
      expect(await dream.balanceOf(devFund.address)).to.equal(before.reduce((s, t) => s + t.amount, 0n));
      await expect(dream.connect(devFund).claimLockedRewards()).to.be.revertedWith("DreamCoin: no rewards to claim");
    });

    it("an UpTo window that reaches an unmatured tranche stops there; after a full drain the queue is reused", async function () {
      const { dream, minter, bob } = await loadFixture(fixture);
      await dream.connect(minter).mine(bob.address, 10000);
      await time.increase(LOCK + 1n);
      await dream.connect(minter).mine(bob.address, 10000); // not matured
      await dream.connect(bob).claimLockedRewardsUpTo(10);
      const left = await dream.getRewardTranches(bob.address);
      expect(left.length).to.equal(1);
      await expect(dream.connect(bob).claimLockedRewardsUpTo(10)).to.be.revertedWith("DreamCoin: rewards locked");

      await time.increase(LOCK + 1n);
      await dream.connect(bob).claimLockedRewards();
      expect((await dream.getRewardTranches(bob.address)).length).to.equal(0);
      // queue fully drained (head == length): new tranches still work
      await dream.connect(minter).mine(bob.address, 10000);
      const t = await dream.getRewardTranches(bob.address);
      expect(t.length).to.equal(1);
      expect(await dream.rewardUnlockTime(bob.address)).to.equal(t[0].unlockTime);
    });

    it("pending tranches are always returned in non-decreasing unlockTime order across mines and partial claims", async function () {
      const { dream, minter, alice, bob } = await loadFixture(fixture);
      for (let round = 0; round < 6; round++) {
        for (let i = 0; i < 3; i++) await dream.connect(minter).mine(round % 2 ? alice.address : bob.address, 5000 + i);
        await time.increase(10n * 24n * 3600n);
        if (round % 2 === 0) {
          const pend = await dream.getRewardTranches(bob.address);
          if (pend.length && BigInt(await time.latest()) >= pend[0].unlockTime) await dream.connect(bob).claimLockedRewardsUpTo(2);
        }
      }
      for (const u of [alice, bob]) {
        const t = await dream.getRewardTranches(u.address);
        for (let i = 1; i < t.length; i++) expect(t[i].unlockTime).to.be.gte(t[i - 1].unlockTime);
        expect(await dream.lockedRewards(u.address)).to.equal(t.reduce((s, x) => s + x.amount, 0n));
        if (t.length) expect(await dream.rewardUnlockTime(u.address)).to.equal(t[0].unlockTime);
      }
    });
  });

  // ------------------------------------------------------------------ addMinter guards
  describe("addMinter() guards", function () {
    it("reverts for a non-owner and for the zero address", async function () {
      const { dream, alice } = await loadFixture(fixture);
      await expect(dream.connect(alice).addMinter(alice.address))
        .to.be.revertedWithCustomError(dream, "OwnableUnauthorizedAccount").withArgs(alice.address);
      await expect(dream.addMinter(ethers.ZeroAddress)).to.be.revertedWith("Zero address");
      expect(await dream.isMinter(alice.address)).to.equal(false);
    });

    it("removeMinter() does not clear the minter's max-wallet exemption (documented, owner must clear it separately)", async function () {
      const { dream, minter } = await loadFixture(fixture);
      expect(await dream.isExcludedFromLimits(minter.address)).to.equal(true);
      await dream.removeMinter(minter.address);
      expect(await dream.isMinter(minter.address)).to.equal(false);
      expect(await dream.isExcludedFromLimits(minter.address)).to.equal(true);
    });
  });
});
