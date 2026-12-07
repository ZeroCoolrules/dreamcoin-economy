const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

// Task 2: DreamcadianVestingFactory + DreamcadianVestingWallet (thin wrapper over OZ
// VestingWallet + VestingWalletCliff). We test our wiring and the DCDN-specific behaviour
// (1% transfer burn, max-wallet cap). OZ's own vesting math is only checked against a
// reference formula, not reimplemented.

const DAY = 24n * 60n * 60n;
const YEAR = 365n * DAY;
const MONTH = 30n * DAY;
const E18 = 10n ** 18n;

// Reference schedule, independent of the contract: 0 before cliff, linear from start, capped.
function expectedVested(total, start, duration, cliffTs, ts) {
  if (ts < cliffTs) return 0n;
  if (ts >= start + duration) return total;
  return (total * (ts - start)) / duration;
}

async function blockTs(tx) {
  const r = await tx.wait();
  return BigInt((await ethers.provider.getBlock(r.blockNumber)).timestamp);
}

describe("DreamcadianVesting", function () {
  async function fixture() {
    const [deployer, safe, team1, team2, advisor, stranger, newBeneficiary] = await ethers.getSigners();

    const Factory = await ethers.getContractFactory("DreamcadianVestingFactory");
    const factory = await Factory.deploy(safe.address);

    const Mock = await ethers.getContractFactory("StakingVaultMockERC20");
    const token = await Mock.deploy("Mock", "MCK");

    const now = BigInt(await time.latest());
    const start = now + DAY; // vesting starts tomorrow
    return { factory, token, deployer, safe, team1, team2, advisor, stranger, newBeneficiary, start };
  }

  async function createWallet(factory, safe, beneficiary, start, duration, cliff, label) {
    const tx = await factory.connect(safe).createVestingWallet(beneficiary, start, duration, cliff, label);
    const r = await tx.wait();
    const ev = r.logs.map((l) => factory.interface.parseLog(l)).find((e) => e && e.name === "VestingWalletCreated");
    return ethers.getContractAt("DreamcadianVestingWallet", ev.args.wallet);
  }

  // ---------------------------------------------------------------- factory
  describe("Factory: creation, access control, registry", function () {
    it("only the factory owner can create wallets", async function () {
      const { factory, stranger, team1, start } = await loadFixture(fixture);
      await expect(
        factory.connect(stranger).createVestingWallet(team1.address, start, 4n * YEAR, YEAR, "team:1")
      ).to.be.revertedWithCustomError(factory, "OwnableUnauthorizedAccount").withArgs(stranger.address);
    });

    it("rejects a zero beneficiary, a zero duration, and a cliff longer than the duration", async function () {
      const { factory, safe, team1, start } = await loadFixture(fixture);
      await expect(
        factory.connect(safe).createVestingWallet(ethers.ZeroAddress, start, YEAR, 0, "x")
      ).to.be.revertedWithCustomError(factory, "ZeroBeneficiary");
      await expect(
        factory.connect(safe).createVestingWallet(team1.address, start, 0, 0, "x")
      ).to.be.revertedWithCustomError(factory, "ZeroDuration");

      const walletIface = await ethers.getContractAt("DreamcadianVestingWallet", ethers.ZeroAddress);
      await expect(
        factory.connect(safe).createVestingWallet(team1.address, start, YEAR, YEAR + 1n, "x")
      ).to.be.revertedWithCustomError(walletIface, "InvalidCliffDuration").withArgs(YEAR + 1n, YEAR);
    });

    it("deploys a correctly-configured wallet, emits VestingWalletCreated, and records it in the registry", async function () {
      const { factory, safe, team1, team2, advisor, start } = await loadFixture(fixture);

      await expect(factory.connect(safe).createVestingWallet(team1.address, start, 4n * YEAR, YEAR, "team:1"))
        .to.emit(factory, "VestingWalletCreated");

      const w1 = await createWallet(factory, safe, team2.address, start, 4n * YEAR, YEAR, "team:2");
      const w2 = await createWallet(factory, safe, advisor.address, start, 2n * YEAR, 6n * MONTH, "advisor:1");
      const w3 = await createWallet(factory, safe, team2.address, start + YEAR, YEAR, 0n, "team:2:topup-grant");

      expect(await factory.walletCount()).to.equal(4n);
      const all = await factory.allWallets();
      expect(all.slice(1)).to.deep.equal([await w1.getAddress(), await w2.getAddress(), await w3.getAddress()]);
      // A beneficiary may hold several grants.
      expect(await factory.walletsOf(team2.address)).to.deep.equal([await w1.getAddress(), await w3.getAddress()]);
      expect(await factory.labelOf(await w2.getAddress())).to.equal("advisor:1");
      expect(await factory.isFactoryWallet(await w2.getAddress())).to.equal(true);
      expect(await factory.isFactoryWallet(team1.address)).to.equal(false);

      expect(await w2.owner()).to.equal(advisor.address);
      expect(await w2.start()).to.equal(start);
      expect(await w2.duration()).to.equal(2n * YEAR);
      expect(await w2.end()).to.equal(start + 2n * YEAR);
      expect(await w2.cliff()).to.equal(start + 6n * MONTH);
    });

    it("factory owner has no power over a wallet once created (no clawback / redirect)", async function () {
      const { factory, safe, team1, token, start } = await loadFixture(fixture);
      const w = await createWallet(factory, safe, team1.address, start, YEAR, 0n, "team:1");
      await token.mint(await w.getAddress(), 1000n * E18);

      await expect(w.connect(safe).transferOwnership(safe.address))
        .to.be.revertedWithCustomError(w, "OwnableUnauthorizedAccount");
      // release() always pays the beneficiary, regardless of caller.
      await time.increaseTo(start + YEAR);
      await w.connect(safe)["release(address)"](await token.getAddress());
      expect(await token.balanceOf(team1.address)).to.equal(1000n * E18);
      expect(await token.balanceOf(safe.address)).to.equal(0n);
    });
  });

  // ---------------------------------------------------------------- schedule
  describe("Schedule: cliff, linear release, partial claims (plain ERC20)", function () {
    const TOTAL = 1_200_000n * E18;
    const DURATION = 4n * YEAR;
    const CLIFF = YEAR;

    async function fundedWallet() {
      const f = await loadFixture(fixture);
      const w = await createWallet(f.factory, f.safe, f.team1.address, f.start, DURATION, CLIFF, "team:1");
      await f.token.mint(await w.getAddress(), TOTAL);
      return { ...f, w, tokenAddr: await f.token.getAddress() };
    }

    it("nothing is vested or releasable before the cliff, even one second before", async function () {
      const { w, tokenAddr, start, team1 } = await fundedWallet();
      expect(await w["vestedAmount(address,uint64)"](tokenAddr, start)).to.equal(0n);
      expect(await w["vestedAmount(address,uint64)"](tokenAddr, start + CLIFF - 1n)).to.equal(0n);

      await time.increaseTo(start + CLIFF - 10n);
      expect(await w["releasable(address)"](tokenAddr)).to.equal(0n);
      // Calling release() before the cliff is a no-op transfer of 0, not a revert.
      await w["release(address)"](tokenAddr);
      expect(await w["released(address)"](tokenAddr)).to.equal(0n);
      expect(await (await ethers.getContractAt("StakingVaultMockERC20", tokenAddr)).balanceOf(team1.address)).to.equal(0n);
    });

    it("at the cliff the accrued linear amount (cliff/duration) unlocks at once", async function () {
      const { w, tokenAddr, start } = await fundedWallet();
      const atCliff = await w["vestedAmount(address,uint64)"](tokenAddr, start + CLIFF);
      expect(atCliff).to.equal(TOTAL / 4n); // 1y of 4y
      expect(atCliff).to.equal(expectedVested(TOTAL, start, DURATION, start + CLIFF, start + CLIFF));
    });

    it("vests linearly between cliff and end, and is fully vested at/after end", async function () {
      const { w, tokenAddr, start } = await fundedWallet();
      for (const t of [CLIFF, CLIFF + 1n, 2n * YEAR, 2n * YEAR + 12345n, 3n * YEAR, DURATION - 1n, DURATION, DURATION + YEAR]) {
        const ts = start + t;
        expect(await w["vestedAmount(address,uint64)"](tokenAddr, ts)).to.equal(
          expectedVested(TOTAL, start, DURATION, start + CLIFF, ts),
          `t=${t}`
        );
      }
      expect(await w["vestedAmount(address,uint64)"](tokenAddr, start + DURATION)).to.equal(TOTAL);
    });

    it("partial claims: several release() calls pay exactly the vested delta each time and sum to the total", async function () {
      const { w, token, tokenAddr, start, team1, stranger } = await fundedWallet();
      let paid = 0n;
      for (const t of [CLIFF + 10n * DAY, 2n * YEAR, 3n * YEAR + 7n * DAY, DURATION + DAY]) {
        await time.increaseTo(start + t);
        // Anyone may trigger release; funds always go to the beneficiary.
        const tx = await w.connect(stranger)["release(address)"](tokenAddr);
        const ts = await blockTs(tx);
        const vested = expectedVested(TOTAL, start, DURATION, start + CLIFF, ts);
        await expect(tx).to.emit(w, "ERC20Released").withArgs(tokenAddr, vested - paid);
        paid = vested;
        expect(await w["released(address)"](tokenAddr)).to.equal(paid);
        expect(await token.balanceOf(team1.address)).to.equal(paid);
      }
      expect(paid).to.equal(TOTAL);
      expect(await token.balanceOf(await w.getAddress())).to.equal(0n);
      // Nothing more to release afterwards.
      expect(await w["releasable(address)"](tokenAddr)).to.equal(0n);
    });

    it("a top-up after start vests on the same curve (totalAllocation = balance + released)", async function () {
      const { w, token, tokenAddr, start } = await fundedWallet();
      await time.increaseTo(start + 2n * YEAR);
      await w["release(address)"](tokenAddr);
      const extra = 400_000n * E18;
      await token.mint(await w.getAddress(), extra);
      const ts = start + 2n * YEAR + DAY;
      expect(await w["vestedAmount(address,uint64)"](tokenAddr, ts)).to.equal(
        expectedVested(TOTAL + extra, start, DURATION, start + CLIFF, ts)
      );
    });

    it("zero-cliff wallet vests from the first second after start", async function () {
      const { factory, safe, treasuryBenef = safe, token, start } = await loadFixture(fixture);
      const w = await createWallet(factory, safe, treasuryBenef.address, start, 2n * YEAR, 0n, "treasury");
      await token.mint(await w.getAddress(), 1000n * E18);
      const tokenAddr = await token.getAddress();
      expect(await w["vestedAmount(address,uint64)"](tokenAddr, start)).to.equal(0n);
      expect(await w["vestedAmount(address,uint64)"](tokenAddr, start + 1n)).to.equal((1000n * E18) / (2n * YEAR));
    });
  });

  // ---------------------------------------------------------------- beneficiary
  describe("Beneficiary handling", function () {
    it("beneficiary can move the grant to a new address; later releases go there", async function () {
      const { factory, safe, team1, newBeneficiary, token, start } = await loadFixture(fixture);
      const w = await createWallet(factory, safe, team1.address, start, YEAR, 0n, "team:1");
      const tokenAddr = await token.getAddress();
      await token.mint(await w.getAddress(), 1000n * E18);

      await time.increaseTo(start + YEAR / 2n);
      await w["release(address)"](tokenAddr);
      const firstPaid = await token.balanceOf(team1.address);
      expect(firstPaid).to.be.gt(0n);

      await expect(w.connect(team1).transferOwnership(newBeneficiary.address))
        .to.emit(w, "OwnershipTransferred").withArgs(team1.address, newBeneficiary.address);

      await time.increaseTo(start + YEAR);
      await w["release(address)"](tokenAddr);
      expect(await token.balanceOf(team1.address)).to.equal(firstPaid);
      expect(await token.balanceOf(newBeneficiary.address)).to.equal(1000n * E18 - firstPaid);
    });

    it("also vests native ETH sent to the wallet", async function () {
      const { factory, safe, team1, stranger, start } = await loadFixture(fixture);
      const w = await createWallet(factory, safe, team1.address, start, YEAR, 0n, "team:1");
      await stranger.sendTransaction({ to: await w.getAddress(), value: ethers.parseEther("1") });
      await time.increaseTo(start + YEAR);
      await expect(w["release()"]()).to.changeEtherBalance(team1, ethers.parseEther("1"));
    });
  });

  // ---------------------------------------------------------------- DCDN integration
  describe("With the real DCDN token (1% burn, 210k max-wallet)", function () {
    async function dcdnFixture() {
      const f = await loadFixture(fixture);
      const [, , , , , , , devFund, treasury] = await ethers.getSigners();
      const DreamCoin = await ethers.getContractFactory("DreamCoin");
      const dcdn = await DreamCoin.deploy(devFund.address, treasury.address);
      return { ...f, dcdn, treasury, dcdnAddr: await dcdn.getAddress() };
    }

    it("funding a >210k grant reverts until the wallet is excluded from limits", async function () {
      const { factory, safe, team1, dcdn, treasury, start } = await dcdnFixture();
      const w = await createWallet(factory, safe, team1.address, start, 4n * YEAR, YEAR, "team:1");
      const amount = 420_000n * E18;
      await expect(dcdn.connect(treasury).transfer(await w.getAddress(), amount))
        .to.be.revertedWith("DreamCoin: exceeds max wallet");

      await dcdn.setExcludedFromLimits(await w.getAddress(), true); // deployer is still owner here
      await dcdn.connect(treasury).transfer(await w.getAddress(), amount);
      // 1% burned on the way in.
      expect(await dcdn.balanceOf(await w.getAddress())).to.equal((amount * 99n) / 100n);
    });

    it("release() delivers DCDN to the beneficiary net of the 1% transfer burn; the full grant vests", async function () {
      const { factory, safe, team1, dcdn, dcdnAddr, treasury, start } = await dcdnFixture();
      const w = await createWallet(factory, safe, team1.address, start, YEAR, 0n, "team:1");
      const wAddr = await w.getAddress();
      await dcdn.setExcludedFromLimits(wAddr, true);
      await dcdn.setExcludedFromLimits(team1.address, true);
      await dcdn.connect(treasury).transfer(wAddr, 300_000n * E18);
      const inWallet = await dcdn.balanceOf(wAddr);

      await time.increaseTo(start + YEAR);
      const burnedBefore = await dcdn.totalBurned();
      await expect(w["release(address)"](dcdnAddr)).to.emit(w, "ERC20Released").withArgs(dcdnAddr, inWallet);
      expect(await dcdn.balanceOf(team1.address)).to.equal(inWallet - inWallet / 100n);
      expect(await dcdn.totalBurned()).to.equal(burnedBefore + inWallet / 100n);
      expect(await dcdn.balanceOf(wAddr)).to.equal(0n);
    });

    it("a non-excluded beneficiary hits the 210k cap: release reverts and the grant stays intact", async function () {
      const { factory, safe, team1, dcdn, dcdnAddr, treasury, start } = await dcdnFixture();
      const w = await createWallet(factory, safe, team1.address, start, YEAR, 0n, "team:1");
      const wAddr = await w.getAddress();
      await dcdn.setExcludedFromLimits(wAddr, true);
      await dcdn.connect(treasury).transfer(wAddr, 300_000n * E18);
      const inWallet = await dcdn.balanceOf(wAddr);

      await time.increaseTo(start + YEAR);
      await expect(w["release(address)"](dcdnAddr)).to.be.revertedWith("DreamCoin: exceeds max wallet");
      expect(await w["released(address)"](dcdnAddr)).to.equal(0n);
      expect(await dcdn.balanceOf(wAddr)).to.equal(inWallet);
    });
  });
});
