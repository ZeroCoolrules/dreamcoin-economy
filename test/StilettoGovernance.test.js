const { expect } = require("chai");
const { ethers, ignition } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

const SecuredModule = require("../ignition/modules/StilettoSecured");
const StilettoModule = require("../ignition/modules/Stiletto");

// Task 4: TimelockController + Safe wiring for STLT, and DreamCoin's move to Ownable2Step.
// Every owner-only DreamCoin function must be unreachable except through the timelock
// (schedule by the Safe -> wait minDelay -> execute by the Safe).

const MIN_DELAY = 48n * 60n * 60n;
const ZERO_SALT = ethers.ZeroHash;
const E18 = 10n ** 18n;

describe("STLT governance: Ownable2Step + TimelockController", function () {
  // ------------------------------------------------------------------ fixtures
  async function securedFixture() {
    const [deployer, devFund, treasury, minter, safe, teamBenef, advisorsBenef, stranger, newMinter] =
      await ethers.getSigners();
    const vestingStart = BigInt(await time.latest()) + 7n * 24n * 3600n;

    const deployed = await ignition.deploy(SecuredModule, {
      parameters: {
        StilettoSecured: { devFund: devFund.address, treasury: treasury.address, minter: minter.address },
        StilettoVesting: {
          finalOwner: safe.address,
          vestingStart,
          treasuryBeneficiary: treasury.address,
          teamBeneficiary: teamBenef.address,
          advisorsBeneficiary: advisorsBenef.address,
        },
        StilettoTimelock: { minDelay: MIN_DELAY, safe: safe.address },
      },
    });
    return { ...deployed, deployer, devFund, treasury, minter, safe, teamBenef, advisorsBenef, stranger, newMinter, vestingStart };
  }

  // Safe schedules + (after delay) executes a single call through the timelock.
  async function viaTimelock(timelock, safe, target, data, salt = ZERO_SALT) {
    const t = await target.getAddress();
    await timelock.connect(safe).schedule(t, 0, data, ethers.ZeroHash, salt, MIN_DELAY);
    await time.increase(MIN_DELAY);
    return timelock.connect(safe).execute(t, 0, data, ethers.ZeroHash, salt);
  }

  async function acceptedFixture() {
    const f = await securedFixture();
    const data = f.stiletto.interface.encodeFunctionData("acceptOwnership");
    await viaTimelock(f.timelock, f.safe, f.stiletto, data, ethers.id("accept"));
    return f;
  }

  // ------------------------------------------------------------------ Ownable2Step on DreamCoin
  describe("DreamCoin is Ownable2Step (regression)", function () {
    async function plainFixture() {
      const [owner, devFund, treasury, next, other] = await ethers.getSigners();
      const stlt = await (await ethers.getContractFactory("DreamCoin")).deploy(devFund.address, treasury.address);
      return { stlt, owner, next, other };
    }

    it("transferOwnership() only nominates; owner is unchanged until the nominee accepts", async function () {
      const { stlt, owner, next } = await loadFixture(plainFixture);
      await expect(stlt.transferOwnership(next.address))
        .to.emit(stlt, "OwnershipTransferStarted").withArgs(owner.address, next.address);
      expect(await stlt.owner()).to.equal(owner.address);
      expect(await stlt.pendingOwner()).to.equal(next.address);

      // Old owner keeps full powers while the transfer is pending.
      await stlt.setExcludedFromLimits(next.address, true);

      await expect(stlt.connect(next).acceptOwnership())
        .to.emit(stlt, "OwnershipTransferred").withArgs(owner.address, next.address);
      expect(await stlt.owner()).to.equal(next.address);
      expect(await stlt.pendingOwner()).to.equal(ethers.ZeroAddress);
      await expect(stlt.connect(owner).addMinter(owner.address))
        .to.be.revertedWithCustomError(stlt, "OwnableUnauthorizedAccount").withArgs(owner.address);
    });

    it("a typo'd / wrong nominee cannot take over, and the owner can re-nominate (the 1-step failure mode is gone)", async function () {
      const { stlt, owner, next, other } = await loadFixture(plainFixture);
      await stlt.transferOwnership(other.address); // "typo"
      await expect(stlt.connect(next).acceptOwnership())
        .to.be.revertedWithCustomError(stlt, "OwnableUnauthorizedAccount").withArgs(next.address);
      await stlt.transferOwnership(next.address); // fix it
      await expect(stlt.connect(other).acceptOwnership())
        .to.be.revertedWithCustomError(stlt, "OwnableUnauthorizedAccount").withArgs(other.address);
      await stlt.connect(next).acceptOwnership();
      expect(await stlt.owner()).to.equal(next.address);
      expect(owner.address).to.not.equal(next.address);
    });

    it("renounceOwnership() also clears a pending nominee", async function () {
      const { stlt, next } = await loadFixture(plainFixture);
      await stlt.transferOwnership(next.address);
      await stlt.renounceOwnership();
      expect(await stlt.owner()).to.equal(ethers.ZeroAddress);
      expect(await stlt.pendingOwner()).to.equal(ethers.ZeroAddress);
      await expect(stlt.connect(next).acceptOwnership()).to.be.revertedWithCustomError(stlt, "OwnableUnauthorizedAccount");
    });

    it("the original Stiletto Ignition module now leaves finalOwner as PENDING owner until it accepts", async function () {
      const [deployer, devFund, treasury, minter, finalOwner] = await ethers.getSigners();
      const { stiletto } = await ignition.deploy(StilettoModule, {
        parameters: { Stiletto: { devFund: devFund.address, treasury: treasury.address, minter: minter.address, finalOwner: finalOwner.address } },
      });
      expect(await stiletto.owner()).to.equal(deployer.address);
      expect(await stiletto.pendingOwner()).to.equal(finalOwner.address);
      expect(await stiletto.isMinter(minter.address)).to.equal(true);
      await stiletto.connect(finalOwner).acceptOwnership();
      expect(await stiletto.owner()).to.equal(finalOwner.address);
    });
  });

  // ------------------------------------------------------------------ the Ignition module
  describe("StilettoSecured Ignition module", function () {
    it("deploys STLT, vesting and a 48h timelock, and nominates the timelock as STLT owner last", async function () {
      const f = await loadFixture(securedFixture);
      const { stiletto, timelock, deployer, safe, minter, treasury } = f;

      expect(await stiletto.name()).to.equal("Stiletto");
      expect(await stiletto.balanceOf(treasury.address)).to.equal(2_100_000n * E18);
      expect(await stiletto.isMinter(minter.address)).to.equal(true);
      expect(await stiletto.pendingOwner()).to.equal(await timelock.getAddress());
      expect(await stiletto.owner()).to.equal(deployer.address); // until the timelock accepts

      expect(await timelock.getMinDelay()).to.equal(MIN_DELAY);
      for (const role of ["PROPOSER_ROLE", "EXECUTOR_ROLE", "CANCELLER_ROLE"]) {
        const r = await timelock[role]();
        expect(await timelock.hasRole(r, safe.address), role).to.equal(true);
        expect(await timelock.hasRole(r, deployer.address), role).to.equal(false);
      }
      const admin = await timelock.DEFAULT_ADMIN_ROLE();
      expect(await timelock.hasRole(admin, await timelock.getAddress())).to.equal(true);
      expect(await timelock.hasRole(admin, deployer.address)).to.equal(false);
      expect(await timelock.hasRole(admin, safe.address)).to.equal(false);
    });

    it("excludes every vesting wallet from the 210k cap, removes the deployer's exemption, and hands the factory to the Safe", async function () {
      const f = await loadFixture(securedFixture);
      const { stiletto, vestingFactory, treasuryVesting, teamVesting, advisorsVesting, deployer, safe, teamBenef } = f;
      for (const w of [treasuryVesting, teamVesting, advisorsVesting]) {
        expect(await stiletto.isExcludedFromLimits(await w.getAddress())).to.equal(true);
        expect(await vestingFactory.isFactoryWallet(await w.getAddress())).to.equal(true);
      }
      expect(await stiletto.isExcludedFromLimits(deployer.address)).to.equal(false);
      expect(await vestingFactory.owner()).to.equal(safe.address);
      expect(await teamVesting.owner()).to.equal(teamBenef.address);
      expect(await vestingFactory.labelOf(await teamVesting.getAddress())).to.equal("team");
    });

    it("pre-mine allocations can be sent from the treasury straight into the vesting wallets and vest on schedule", async function () {
      const f = await loadFixture(securedFixture);
      const { stiletto, treasury, teamVesting, teamBenef, vestingStart } = f;
      const teamAlloc = 420_000n * E18; // PROPOSED figure from docs/ALLOCATION.md
      const wallet = await teamVesting.getAddress();
      await stiletto.connect(treasury).transfer(wallet, teamAlloc);
      const funded = (teamAlloc * 99n) / 100n; // 1% transfer burn
      expect(await stiletto.balanceOf(wallet)).to.equal(funded);

      const stlt = await stiletto.getAddress();
      const cliff = await teamVesting.cliff();
      expect(cliff).to.be.gt(vestingStart);
      expect(await teamVesting["vestedAmount(address,uint64)"](stlt, cliff - 1n)).to.equal(0n);
      expect(await teamVesting["vestedAmount(address,uint64)"](stlt, await teamVesting.end())).to.equal(funded);
      expect(await stiletto.balanceOf(teamBenef.address)).to.equal(0n);
    });
  });

  // ------------------------------------------------------------------ timelock enforcement
  describe("Owner-only STLT functions are only reachable through the timelock", function () {
    const OWNER_CALLS = (f) => [
      ["addMinter", [f.newMinter.address]],
      ["removeMinter", [f.minter.address]],
      ["setDevFund", [f.stranger.address]],
      ["setExcludedFromLimits", [f.stranger.address, true]],
      ["renounceMinterRights", []],
      ["transferOwnership", [f.stranger.address]],
      ["renounceOwnership", []],
    ];

    it("the timelock accepts ownership only after minDelay, executed by the Safe", async function () {
      const f = await loadFixture(securedFixture);
      const { stiletto, timelock, safe, stranger } = f;
      const data = stiletto.interface.encodeFunctionData("acceptOwnership");
      const target = await stiletto.getAddress();
      const salt = ethers.id("accept");

      await timelock.connect(safe).schedule(target, 0, data, ethers.ZeroHash, salt, MIN_DELAY);
      await expect(timelock.connect(safe).execute(target, 0, data, ethers.ZeroHash, salt))
        .to.be.revertedWithCustomError(timelock, "TimelockUnexpectedOperationState");
      await time.increase(MIN_DELAY - 5n);
      await expect(timelock.connect(safe).execute(target, 0, data, ethers.ZeroHash, salt))
        .to.be.revertedWithCustomError(timelock, "TimelockUnexpectedOperationState");
      await time.increase(5n);
      await expect(timelock.connect(stranger).execute(target, 0, data, ethers.ZeroHash, salt))
        .to.be.revertedWithCustomError(timelock, "AccessControlUnauthorizedAccount");
      await timelock.connect(safe).execute(target, 0, data, ethers.ZeroHash, salt);
      expect(await stiletto.owner()).to.equal(await timelock.getAddress());
    });

    it("after the handoff, the deployer, the Safe and strangers all get OwnableUnauthorizedAccount on every owner-only function", async function () {
      const f = await loadFixture(acceptedFixture);
      const { stiletto, deployer, safe, stranger } = f;
      for (const caller of [deployer, safe, stranger]) {
        for (const [fn, args] of OWNER_CALLS(f)) {
          await expect(stiletto.connect(caller)[fn](...args), `${fn} by ${caller.address}`)
            .to.be.revertedWithCustomError(stiletto, "OwnableUnauthorizedAccount").withArgs(caller.address);
        }
      }
    });

    it("DreamCoin has no pause()/unpause() to protect (documented: no emergency stop on STLT)", async function () {
      const { stiletto } = await loadFixture(securedFixture);
      expect(stiletto.interface.getFunction("pause")).to.equal(null);
      expect(stiletto.interface.getFunction("unpause")).to.equal(null);
    });

    it("addMinter / setDevFund / setExcludedFromLimits succeed only via schedule -> 48h -> execute", async function () {
      const f = await loadFixture(acceptedFixture);
      const { stiletto, timelock, safe, newMinter, stranger } = f;
      const target = await stiletto.getAddress();
      const iface = stiletto.interface;

      const targets = [target, target, target];
      const values = [0, 0, 0];
      const payloads = [
        iface.encodeFunctionData("addMinter", [newMinter.address]),
        iface.encodeFunctionData("setDevFund", [stranger.address]),
        iface.encodeFunctionData("setExcludedFromLimits", [stranger.address, true]),
      ];
      const salt = ethers.id("batch-1");
      await timelock.connect(safe).scheduleBatch(targets, values, payloads, ethers.ZeroHash, salt, MIN_DELAY);

      await expect(timelock.connect(safe).executeBatch(targets, values, payloads, ethers.ZeroHash, salt))
        .to.be.revertedWithCustomError(timelock, "TimelockUnexpectedOperationState");
      expect(await stiletto.isMinter(newMinter.address)).to.equal(false);

      await time.increase(MIN_DELAY);
      await expect(timelock.connect(safe).executeBatch(targets, values, payloads, ethers.ZeroHash, salt))
        .to.emit(stiletto, "MinterAdded").withArgs(newMinter.address)
        .and.to.emit(stiletto, "DevFundUpdated").withArgs(stranger.address);
      expect(await stiletto.isMinter(newMinter.address)).to.equal(true);
      expect(await stiletto.devFund()).to.equal(stranger.address);
      expect(await stiletto.isExcludedFromLimits(stranger.address)).to.equal(true);
    });

    it("cannot schedule with a delay below minDelay, and only the Safe can schedule or cancel", async function () {
      const f = await loadFixture(acceptedFixture);
      const { stiletto, timelock, safe, stranger, deployer } = f;
      const target = await stiletto.getAddress();
      const data = stiletto.interface.encodeFunctionData("addMinter", [stranger.address]);

      await expect(timelock.connect(safe).schedule(target, 0, data, ethers.ZeroHash, ZERO_SALT, MIN_DELAY - 1n))
        .to.be.revertedWithCustomError(timelock, "TimelockInsufficientDelay");
      for (const who of [stranger, deployer]) {
        await expect(timelock.connect(who).schedule(target, 0, data, ethers.ZeroHash, ZERO_SALT, MIN_DELAY))
          .to.be.revertedWithCustomError(timelock, "AccessControlUnauthorizedAccount");
      }

      await timelock.connect(safe).schedule(target, 0, data, ethers.ZeroHash, ZERO_SALT, MIN_DELAY);
      const id = await timelock.hashOperation(target, 0, data, ethers.ZeroHash, ZERO_SALT);
      await expect(timelock.connect(stranger).cancel(id))
        .to.be.revertedWithCustomError(timelock, "AccessControlUnauthorizedAccount");
      await expect(timelock.connect(safe).cancel(id)).to.emit(timelock, "Cancelled").withArgs(id);
      await time.increase(MIN_DELAY);
      await expect(timelock.connect(safe).execute(target, 0, data, ethers.ZeroHash, ZERO_SALT))
        .to.be.revertedWithCustomError(timelock, "TimelockUnexpectedOperationState");
      expect(await stiletto.isMinter(stranger.address)).to.equal(false);
    });

    it("the delay itself can only be changed through the timelock", async function () {
      const f = await loadFixture(acceptedFixture);
      const { timelock, safe } = f;
      await expect(timelock.connect(safe).updateDelay(0))
        .to.be.revertedWithCustomError(timelock, "TimelockUnauthorizedCaller").withArgs(safe.address);
      const data = timelock.interface.encodeFunctionData("updateDelay", [24n * 3600n]);
      await viaTimelock(timelock, safe, timelock, data, ethers.id("delay"));
      expect(await timelock.getMinDelay()).to.equal(24n * 3600n);
    });

    it("minters are NOT behind the timelock: an authorised minter mines directly (documented trust assumption)", async function () {
      const f = await loadFixture(acceptedFixture);
      const { stiletto, minter, stranger } = f;
      await expect(stiletto.connect(minter).mine(stranger.address, 10000)).to.emit(stiletto, "BlockMined");
    });
  });
});
