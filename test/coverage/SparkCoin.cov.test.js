const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  loadFixture,
  time,
} = require("@nomicfoundation/hardhat-network-helpers");

// Additional coverage for SparkCoin.sol targeting lines/branches left uncovered by the
// existing test/SparkCoin.test.js suite (see coverage-baseline.txt):
//   - view helper: getUserFeeTier (including the 30-day volume-expiry branch)
//   - cancelSubscription() success + double-cancel revert
//   - admin setters: setTreasury, setMerchantRewardsPool, setAuthorizedKeeper
//     (onlyOwner success + zero-address revert + non-owner revert)
//   - distributeAirdrop() success + length-mismatch revert + non-owner revert
//   - registerMerchant() double-registration revert
//   - upgradeMerchantTier() invalid-upgrade / insufficient-volume reverts
//   - verifyMerchantTier() not-a-merchant / invalid-tier reverts
//   - batchTransfer() zero-address-in-batch revert
//   - createSubscription() zero-address / invalid-params / unregistered-merchant reverts
//   - processSubscription() too-early and insufficient-balance reverts
//   - constructor zero-address revert
//   - fee==0 / cashback==0 / merchantReward==0 dust-amount branches in _update()
//   - the treasury / merchantRewardsPool skip-branches in _update()

const DENOMINATOR = 10000n;

describe("SparkCoin — coverage", function () {
  async function deployFixture() {
    const [owner, treasury, merchantPool, alice, bob, merchant, keeper, other] =
      await ethers.getSigners();

    const SparkCoin = await ethers.getContractFactory("SparkCoin");
    const spark = await SparkCoin.deploy(treasury.address, merchantPool.address);
    await spark.waitForDeployment();

    const fundAmount = 1_000_000n * 10n ** 18n;
    await spark.connect(treasury).transfer(alice.address, fundAmount);
    await spark.connect(treasury).transfer(bob.address, fundAmount);

    return {
      spark,
      owner,
      treasury,
      merchantPool,
      alice,
      bob,
      merchant,
      keeper,
      other,
    };
  }

  // ============ Constructor ============
  describe("Constructor", function () {
    it("reverts when treasury or merchantPool is the zero address", async function () {
      const [owner, treasury, merchantPool] = await ethers.getSigners();
      const SparkCoin = await ethers.getContractFactory("SparkCoin");

      await expect(
        SparkCoin.deploy(ethers.ZeroAddress, merchantPool.address)
      ).to.be.revertedWith("Zero address");

      await expect(
        SparkCoin.deploy(treasury.address, ethers.ZeroAddress)
      ).to.be.revertedWith("Zero address");
    });
  });

  // ============ getUserFeeTier ============
  describe("getUserFeeTier()", function () {
    it("returns tier 0 / 0% reduction for a fresh user, and reflects tier growth as volume accrues", async function () {
      const { spark, alice, bob } = await loadFixture(deployFixture);

      let [tier, reduction] = await spark.getUserFeeTier(bob.address);
      expect(tier).to.equal(0n);
      expect(reduction).to.equal(0n);

      // Push alice's volume past the $10k tier via ordinary transfers to bob.
      const amount = 20_000n * 10n ** 18n;
      await spark.connect(alice).transfer(bob.address, amount);

      [tier, reduction] = await spark.getUserFeeTier(alice.address);
      expect(tier).to.equal(1n);
      expect(reduction).to.equal(25n);
    });

    it("resets the effective volume/tier to 0 once the 30-day window has elapsed", async function () {
      const { spark, alice, bob } = await loadFixture(deployFixture);

      const amount = 20_000n * 10n ** 18n;
      await spark.connect(alice).transfer(bob.address, amount);

      let [tier] = await spark.getUserFeeTier(alice.address);
      expect(tier).to.equal(1n);

      await time.increase(31 * 24 * 60 * 60);

      [tier] = await spark.getUserFeeTier(alice.address);
      expect(tier).to.equal(0n);
    });
  });

  // ============ cancelSubscription ============
  describe("cancelSubscription()", function () {
    it("cancels an active subscription, emits SubscriptionCanceled, and reverts on a second cancel", async function () {
      const { spark, alice, merchant } = await loadFixture(deployFixture);
      await spark.connect(merchant).registerMerchant(0);

      const amount = 100n * 10n ** 18n;
      const interval = 7 * 24 * 60 * 60;
      await spark
        .connect(alice)
        .createSubscription(merchant.address, amount, interval, 3);

      await expect(spark.connect(alice).cancelSubscription(0))
        .to.emit(spark, "SubscriptionCanceled")
        .withArgs(alice.address, 0);

      const sub = await spark.subscriptions(alice.address, 0);
      expect(sub.active).to.equal(false);

      await expect(
        spark.connect(alice).cancelSubscription(0)
      ).to.be.revertedWith("Inactive");
    });

    it("a canceled subscription can no longer be processed", async function () {
      const { spark, alice, merchant } = await loadFixture(deployFixture);
      await spark.connect(merchant).registerMerchant(0);

      const amount = 100n * 10n ** 18n;
      const interval = 7 * 24 * 60 * 60;
      await spark
        .connect(alice)
        .createSubscription(merchant.address, amount, interval, 3);
      await spark.connect(alice).cancelSubscription(0);

      await time.increase(interval);
      await expect(
        spark.connect(alice).processSubscription(alice.address, 0)
      ).to.be.revertedWith("Inactive");
    });
  });

  // ============ Admin setters ============
  describe("Admin setters", function () {
    it("setTreasury(): owner can update, reverts on zero address and for non-owner", async function () {
      const { spark, owner, alice, other } = await loadFixture(deployFixture);

      await spark.connect(owner).setTreasury(other.address);
      expect(await spark.treasury()).to.equal(other.address);

      await expect(
        spark.connect(owner).setTreasury(ethers.ZeroAddress)
      ).to.be.revertedWith("Zero address");

      await expect(spark.connect(alice).setTreasury(alice.address)).to.be
        .reverted; // non-owner
    });

    it("setMerchantRewardsPool(): owner can update, reverts on zero address and for non-owner", async function () {
      const { spark, owner, alice, other } = await loadFixture(
        deployFixture
      );

      await spark.connect(owner).setMerchantRewardsPool(other.address);
      expect(await spark.merchantRewardsPool()).to.equal(other.address);

      await expect(
        spark.connect(owner).setMerchantRewardsPool(ethers.ZeroAddress)
      ).to.be.revertedWith("Zero address");

      await expect(
        spark.connect(alice).setMerchantRewardsPool(alice.address)
      ).to.be.reverted; // non-owner
    });

    it("setAuthorizedKeeper(): reverts on zero-address keeper", async function () {
      const { spark, owner } = await loadFixture(deployFixture);
      await expect(
        spark.connect(owner).setAuthorizedKeeper(ethers.ZeroAddress, true)
      ).to.be.revertedWith("Zero address");
    });

    it("distributeAirdrop(): owner can batch-send from treasury, reverts on length mismatch and for non-owner", async function () {
      const { spark, owner, treasury, alice, bob, other } = await loadFixture(
        deployFixture
      );

      const amt1 = 10n * 10n ** 18n;
      const amt2 = 20n * 10n ** 18n;
      const aliceBefore = await spark.balanceOf(alice.address);
      const bobBefore = await spark.balanceOf(bob.address);

      await spark
        .connect(owner)
        .distributeAirdrop([alice.address, bob.address], [amt1, amt2]);

      expect(await spark.balanceOf(alice.address)).to.equal(
        aliceBefore + amt1
      );
      expect(await spark.balanceOf(bob.address)).to.equal(bobBefore + amt2);

      await expect(
        spark.connect(owner).distributeAirdrop([alice.address], [amt1, amt2])
      ).to.be.revertedWith("Length mismatch");

      await expect(
        spark.connect(other).distributeAirdrop([alice.address], [amt1])
      ).to.be.reverted; // non-owner
    });
  });

  // ============ Merchant system reverts ============
  describe("Merchant system reverts", function () {
    it("registerMerchant() reverts on double registration", async function () {
      const { spark, merchant } = await loadFixture(deployFixture);
      await spark.connect(merchant).registerMerchant(0);
      await expect(
        spark.connect(merchant).registerMerchant(0)
      ).to.be.revertedWith("Already registered");
    });

    it("upgradeMerchantTier() reverts for a non-merchant, for a non-increasing/out-of-range tier, and for insufficient volume", async function () {
      const { spark, alice, merchant } = await loadFixture(deployFixture);

      await expect(
        spark.connect(alice).upgradeMerchantTier(1)
      ).to.be.revertedWith("Not a merchant");

      await spark.connect(merchant).registerMerchant(0);

      await expect(
        spark.connect(merchant).upgradeMerchantTier(0)
      ).to.be.revertedWith("Invalid upgrade");
      await expect(
        spark.connect(merchant).upgradeMerchantTier(4)
      ).to.be.revertedWith("Invalid upgrade");

      // Merchant has 0 tracked volume so far -> insufficient for Silver (tier 1).
      await expect(
        spark.connect(merchant).upgradeMerchantTier(1)
      ).to.be.revertedWith("Insufficient volume");
    });

    it("verifyMerchantTier() reverts for a non-merchant, for an invalid tier, and for a non-owner caller", async function () {
      const { spark, owner, alice, merchant } = await loadFixture(
        deployFixture
      );

      await expect(
        spark.connect(owner).verifyMerchantTier(alice.address, 1)
      ).to.be.revertedWith("Not a merchant");

      await spark.connect(merchant).registerMerchant(0);

      await expect(
        spark.connect(owner).verifyMerchantTier(merchant.address, 4)
      ).to.be.revertedWith("Invalid tier");

      await expect(
        spark.connect(alice).verifyMerchantTier(merchant.address, 2)
      ).to.be.reverted; // non-owner
    });
  });

  // ============ batchTransfer / createSubscription / processSubscription reverts ============
  describe("batchTransfer() reverts", function () {
    it("reverts when a recipient is the zero address", async function () {
      const { spark, alice, bob } = await loadFixture(deployFixture);
      await expect(
        spark
          .connect(alice)
          .batchTransfer(
            [bob.address, ethers.ZeroAddress],
            [10n * 10n ** 18n, 10n * 10n ** 18n]
          )
      ).to.be.revertedWith("Zero address in batch");
    });
  });

  describe("createSubscription() reverts", function () {
    it("reverts on zero-address merchant, invalid params, and an unregistered merchant", async function () {
      const { spark, alice, merchant, other } = await loadFixture(
        deployFixture
      );

      await expect(
        spark
          .connect(alice)
          .createSubscription(ethers.ZeroAddress, 100n, 1000n, 3n)
      ).to.be.revertedWith("Zero address");

      await expect(
        spark.connect(alice).createSubscription(merchant.address, 0n, 1000n, 3n)
      ).to.be.revertedWith("Invalid params");
      await expect(
        spark
          .connect(alice)
          .createSubscription(merchant.address, 100n, 0n, 3n)
      ).to.be.revertedWith("Invalid params");
      await expect(
        spark
          .connect(alice)
          .createSubscription(merchant.address, 100n, 1000n, 0n)
      ).to.be.revertedWith("Invalid params");

      // `other` is neither a registered merchant nor the treasury.
      await expect(
        spark
          .connect(alice)
          .createSubscription(other.address, 100n, 1000n, 3n)
      ).to.be.revertedWith("Unregistered merchant");
    });

    it("allows the treasury as a subscription merchant even though it never self-registers", async function () {
      const { spark, alice, treasury } = await loadFixture(deployFixture);
      await expect(
        spark
          .connect(alice)
          .createSubscription(treasury.address, 100n, 1000n, 3n)
      ).to.not.be.reverted;
    });
  });

  describe("processSubscription() reverts", function () {
    it("reverts when called before the next payment is due", async function () {
      const { spark, alice, merchant } = await loadFixture(deployFixture);
      await spark.connect(merchant).registerMerchant(0);
      await spark
        .connect(alice)
        .createSubscription(merchant.address, 100n * 10n ** 18n, 7 * 24 * 60 * 60, 3);

      await expect(
        spark.connect(alice).processSubscription(alice.address, 0)
      ).to.be.revertedWith("Too early");
    });

    it("reverts when the subscriber's balance is insufficient", async function () {
      const { spark, alice, bob, merchant } = await loadFixture(
        deployFixture
      );
      await spark.connect(merchant).registerMerchant(0);

      // bob has funds but will send them all away first so the subscription can't be paid.
      const bobBalance = await spark.balanceOf(bob.address);
      await spark.connect(bob).transfer(alice.address, bobBalance);

      const interval = 1;
      await spark
        .connect(bob)
        .createSubscription(merchant.address, 1_000_000n * 10n ** 18n, interval, 1);
      await time.increase(interval + 1);

      await expect(
        spark.connect(bob).processSubscription(bob.address, 0)
      ).to.be.revertedWith("Insufficient balance");
    });
  });

  // ============ Dust-amount fee branches ============
  describe("Dust-amount transfers (fee/cashback/merchantReward all round to 0)", function () {
    it("a 1-wei transfer skips the entire fee-settlement path (fee == 0)", async function () {
      const { spark, alice, bob } = await loadFixture(deployFixture);

      const bobBefore = await spark.balanceOf(bob.address);
      const treasuryBefore = await spark.balanceOf(
        await spark.treasury()
      );

      await spark.connect(alice).transfer(bob.address, 1n);

      // Full 1 wei arrives net (no fee deducted), and no cashback/merchant-reward legs
      // fire since fee == 0 means the guarded settlement branch never executes.
      expect(await spark.balanceOf(bob.address)).to.equal(bobBefore + 1n);
      expect(await spark.balanceOf(await spark.treasury())).to.equal(
        treasuryBefore
      );
    });
  });

  // ============ treasury / merchantRewardsPool skip-branches in _update() ============
  describe("_update() treasury / merchantRewardsPool skip branches", function () {
    it("a transfer FROM the merchantRewardsPool skips fee logic entirely", async function () {
      const { spark, merchantPool, alice } = await loadFixture(
        deployFixture
      );
      const amount = 1000n * 10n ** 18n;
      const aliceBefore = await spark.balanceOf(alice.address);

      await spark.connect(merchantPool).transfer(alice.address, amount);

      // No fee taken: alice receives the full gross amount.
      expect(await spark.balanceOf(alice.address)).to.equal(
        aliceBefore + amount
      );
    });

    it("a transfer TO the merchantRewardsPool skips fee logic entirely", async function () {
      const { spark, merchantPool, alice } = await loadFixture(
        deployFixture
      );
      const amount = 1000n * 10n ** 18n;
      const poolBefore = await spark.balanceOf(merchantPool.address);

      await spark.connect(alice).transfer(merchantPool.address, amount);

      expect(await spark.balanceOf(merchantPool.address)).to.equal(
        poolBefore + amount
      );
    });
  });
});
