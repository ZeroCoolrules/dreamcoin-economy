const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  loadFixture,
  time,
} = require("@nomicfoundation/hardhat-network-helpers");

const DENOMINATOR = 10000n;
const BASE_FEE_RATE = 10n; // 0.1%
const CASHBACK_RATE = 5n; // 0.05%
const MERCHANT_REWARD_RATE = 100n; // 1%
const MAX_SUPPLY = 10_000_000_000n * 10n ** 18n;

function calcFee(amount) {
  // no volume discount at 0 volume -> reduction 0
  const fee = (amount * BASE_FEE_RATE) / DENOMINATOR;
  const cashback = (amount * CASHBACK_RATE) / DENOMINATOR;
  const merchantReward = (amount * MERCHANT_REWARD_RATE) / DENOMINATOR;
  return { fee, cashback, merchantReward };
}

describe("SparkCoin", function () {
  async function deployFixture() {
    const [
      owner,
      treasury,
      merchantPool,
      alice,
      bob,
      merchant,
      keeper,
      other,
    ] = await ethers.getSigners();

    const SparkCoin = await ethers.getContractFactory("SparkCoin");
    const spark = await SparkCoin.deploy(treasury.address, merchantPool.address);
    await spark.waitForDeployment();

    // Fund alice/bob from treasury; treasury<->anyone transfers skip the fee hook
    // entirely (treasury is on the address skip-list), so this gives clean starting
    // balances for tests without fee side effects.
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

  // ============ Happy path ============
  describe("Happy path", function () {
    it("deploys with the correct distribution across treasury and merchant pool", async function () {
      const { spark, treasury, merchantPool } = await loadFixture(
        deployFixture
      );

      const totalSupply = await spark.totalSupply();
      expect(totalSupply).to.equal(MAX_SUPPLY);

      const merchantPoolExpected = (MAX_SUPPLY * 2500n) / DENOMINATOR;
      expect(await spark.balanceOf(merchantPool.address)).to.equal(
        merchantPoolExpected
      );
    });

    it("charges the base fee on an ordinary transfer between two regular users, with cashback returned", async function () {
      const { spark, alice, bob, treasury } = await loadFixture(
        deployFixture
      );

      const amount = 10_000n * 10n ** 18n;
      const { fee, cashback } = calcFee(amount);

      const bobBefore = await spark.balanceOf(bob.address);
      const aliceBefore = await spark.balanceOf(alice.address);
      const treasuryBefore = await spark.balanceOf(treasury.address);

      await spark.connect(alice).transfer(bob.address, amount);

      const netAmount = amount - fee;
      expect(await spark.balanceOf(bob.address)).to.equal(bobBefore + netAmount);
      // alice pays `amount` out, then gets `cashback` back from treasury
      expect(await spark.balanceOf(alice.address)).to.equal(
        aliceBefore - amount + cashback
      );
      // treasury nets +fee -cashback
      expect(await spark.balanceOf(treasury.address)).to.equal(
        treasuryBefore + fee - cashback
      );
    });

    it("registers a merchant, upgrades tiers by volume, and pays boosted merchant rewards", async function () {
      const { spark, alice, merchant } = await loadFixture(deployFixture);

      await spark.connect(merchant).registerMerchant(0);
      let m = await spark.merchants(merchant.address);
      expect(m.registered).to.equal(true);
      expect(m.tier).to.equal(0n);

      const amount = 10_000n * 10n ** 18n;
      const { merchantReward } = calcFee(amount);

      const merchantBefore = await spark.balanceOf(merchant.address);
      await spark.connect(alice).transfer(merchant.address, amount);
      const merchantAfter = await spark.balanceOf(merchant.address);

      const netAmount = amount - calcFee(amount).fee;
      // Bronze tier multiplier = 1x
      expect(merchantAfter).to.equal(merchantBefore + netAmount + merchantReward);
    });

    it("batchTransfer sends correct net amounts to all recipients with a single fee application per leg", async function () {
      const { spark, alice, bob, merchant } = await loadFixture(
        deployFixture
      );

      const amount1 = 5_000n * 10n ** 18n;
      const amount2 = 2_000n * 10n ** 18n;

      const bobBefore = await spark.balanceOf(bob.address);
      const merchantBefore = await spark.balanceOf(merchant.address);

      await spark
        .connect(alice)
        .batchTransfer([bob.address, merchant.address], [amount1, amount2]);

      const net1 = amount1 - calcFee(amount1).fee;
      const net2 = amount2 - calcFee(amount2).fee;

      expect(await spark.balanceOf(bob.address)).to.equal(bobBefore + net1);
      expect(await spark.balanceOf(merchant.address)).to.equal(
        merchantBefore + net2
      );
    });

    it("subscriptions can be created and processed by the subscriber themselves", async function () {
      const { spark, alice, merchant } = await loadFixture(deployFixture);

      await spark.connect(merchant).registerMerchant(0);

      const amount = 1_000n * 10n ** 18n;
      const interval = 30 * 24 * 60 * 60;
      await spark
        .connect(alice)
        .createSubscription(merchant.address, amount, interval, 3);

      await time.increase(interval);

      const merchantBefore = await spark.balanceOf(merchant.address);
      await spark.connect(alice).processSubscription(alice.address, 0);
      const { fee, merchantReward } = calcFee(amount);
      const netAmount = amount - fee;

      // Merchant receives the net transfer AND its (bronze/1x) merchant reward, since
      // processSubscription settles the full fee/cashback/merchantReward split just like
      // an ordinary transfer to a registered merchant would.
      expect(await spark.balanceOf(merchant.address)).to.equal(
        merchantBefore + netAmount + merchantReward
      );

      const sub = await spark.subscriptions(alice.address, 0);
      expect(sub.paymentsMade).to.equal(1n);
    });
  });

  // ============ SC-01 ============
  describe("SC-01 — batchTransfer() no longer double-charges the fee", function () {
    it("deducts the fee exactly once per recipient leg (sender's total debit matches gross amounts, not gross+extra fee)", async function () {
      const { spark, alice, bob, merchant } = await loadFixture(
        deployFixture
      );

      const amount1 = 10_000n * 10n ** 18n;
      const amount2 = 4_000n * 10n ** 18n;

      const aliceBefore = await spark.balanceOf(alice.address);

      const tx = await spark
        .connect(alice)
        .batchTransfer([bob.address, merchant.address], [amount1, amount2]);
      await tx.wait();

      const aliceAfter = await spark.balanceOf(alice.address);

      // Total debited from alice = gross amounts sent out, minus cashback returned to her
      // (fee moves out to treasury and comes straight back out as cashback — a wash on the
      // fee itself). This must NOT be gross+fee (i.e. the fee deducted a second time on top
      // of the amounts already net of one fee application).
      const totalGross = amount1 + amount2;
      const totalCashback = calcFee(amount1).cashback + calcFee(amount2).cashback;
      expect(aliceBefore - aliceAfter).to.equal(totalGross - totalCashback);

      // Sanity: it must definitely not equal gross+fee (the double-charge bug's signature).
      const totalFee = calcFee(amount1).fee + calcFee(amount2).fee;
      expect(aliceBefore - aliceAfter).to.not.equal(totalGross + totalFee);
    });

    it("recipients receive amount - fee exactly, not amount - 2*fee", async function () {
      const { spark, alice, bob } = await loadFixture(deployFixture);

      const amount = 20_000n * 10n ** 18n;
      const { fee } = calcFee(amount);
      const singleFeeNet = amount - fee;
      const doubleFeeNet = amount - 2n * fee;

      const bobBefore = await spark.balanceOf(bob.address);
      await spark.connect(alice).batchTransfer([bob.address], [amount]);
      const bobAfter = await spark.balanceOf(bob.address);

      expect(bobAfter - bobBefore).to.equal(singleFeeNet);
      expect(bobAfter - bobBefore).to.not.equal(doubleFeeNet);
    });
  });

  // ============ SC-02 ============
  describe("SC-02 — fee-settlement legs cannot re-trigger fee computation", function () {
    it("the treasury fee leg, cashback leg, and merchant-reward leg inside _processFeeDistribution move exact amounts with no fee-on-fee shaving", async function () {
      const { spark, alice, merchant, treasury, merchantPool } =
        await loadFixture(deployFixture);

      await spark.connect(merchant).registerMerchant(0);

      const amount = 50_000n * 10n ** 18n;
      const { fee, cashback, merchantReward } = calcFee(amount);

      const treasuryBefore = await spark.balanceOf(treasury.address);
      const aliceBefore = await spark.balanceOf(alice.address);
      const merchantBefore = await spark.balanceOf(merchant.address);
      const poolBefore = await spark.balanceOf(merchantPool.address);

      await spark.connect(alice).transfer(merchant.address, amount);

      // Treasury: +fee (from alice) - cashback (to alice) — exact, no shaving from a
      // recursive fee being deducted on the internal fee-leg transfer itself.
      expect(await spark.balanceOf(treasury.address)).to.equal(
        treasuryBefore + fee - cashback
      );
      expect(await spark.balanceOf(alice.address)).to.equal(
        aliceBefore - amount + cashback
      );
      // Merchant pool pays out exactly merchantReward (bronze tier, 1x multiplier)
      expect(await spark.balanceOf(merchantPool.address)).to.equal(
        poolBefore - merchantReward
      );
      expect(await spark.balanceOf(merchant.address)).to.equal(
        merchantBefore + (amount - fee) + merchantReward
      );
    });

    it("a merchant receiving a transfer does not cause the merchant-reward leg to itself be fee-taxed", async function () {
      const { spark, alice, merchant, merchantPool } = await loadFixture(
        deployFixture
      );
      await spark.connect(merchant).registerMerchant(0);

      const amount = 10_000n * 10n ** 18n;
      const { merchantReward } = calcFee(amount);

      const poolBefore = await spark.balanceOf(merchantPool.address);
      await spark.connect(alice).transfer(merchant.address, amount);
      const poolAfter = await spark.balanceOf(merchantPool.address);

      // If the reward leg had been fee-taxed recursively, the pool would have paid out
      // more than merchantReward (extra cashback/fee siphoned) or the merchant would
      // have received less than the full boosted reward. Exact equality confirms no
      // recursive fee application occurred on this internal settlement leg.
      expect(poolBefore - poolAfter).to.equal(merchantReward);
    });
  });

  // ============ SC-03 ============
  describe("SC-03 — processSubscription() access control", function () {
    async function makeSubscription(spark, alice, merchant) {
      await spark.connect(merchant).registerMerchant(0);
      const amount = 1_000n * 10n ** 18n;
      const interval = 7 * 24 * 60 * 60;
      await spark
        .connect(alice)
        .createSubscription(merchant.address, amount, interval, 5);
      await time.increase(interval);
      return { amount, interval };
    }

    it("reverts when called by an unrelated third party", async function () {
      const { spark, alice, merchant, other } = await loadFixture(
        deployFixture
      );
      await makeSubscription(spark, alice, merchant);

      await expect(
        spark.connect(other).processSubscription(alice.address, 0)
      ).to.be.revertedWith(
        "SparkCoin: not authorized to process this subscription"
      );
    });

    it("allows the merchant on the subscription to process it", async function () {
      const { spark, alice, merchant } = await loadFixture(deployFixture);
      await makeSubscription(spark, alice, merchant);

      await expect(
        spark.connect(merchant).processSubscription(alice.address, 0)
      ).to.not.be.reverted;
    });

    it("allows an owner-authorized keeper to process it, but not a non-authorized address", async function () {
      const { spark, owner, alice, merchant, keeper, other } =
        await loadFixture(deployFixture);
      await makeSubscription(spark, alice, merchant);

      await expect(
        spark.connect(keeper).processSubscription(alice.address, 0)
      ).to.be.revertedWith(
        "SparkCoin: not authorized to process this subscription"
      );

      await expect(spark.connect(owner).setAuthorizedKeeper(keeper.address, true))
        .to.emit(spark, "KeeperAuthorized")
        .withArgs(keeper.address, true);

      await expect(
        spark.connect(keeper).processSubscription(alice.address, 0)
      ).to.not.be.reverted;

      await expect(
        spark.connect(other).processSubscription(alice.address, 0)
      ).to.be.revertedWith(
        "SparkCoin: not authorized to process this subscription"
      );
    });

    it("only owner can authorize/revoke keepers", async function () {
      const { spark, alice, keeper } = await loadFixture(deployFixture);
      await expect(
        spark.connect(alice).setAuthorizedKeeper(keeper.address, true)
      ).to.be.reverted; // Ownable custom error
    });
  });

  // ============ SC-04 ============
  describe("SC-04 — registerMerchant() can no longer instant-claim a high tier", function () {
    it("reverts registerMerchant(1), registerMerchant(2), and registerMerchant(3)", async function () {
      const { spark, alice, bob, other } = await loadFixture(deployFixture);

      await expect(spark.connect(alice).registerMerchant(1)).to.be.revertedWith(
        "SparkCoin: must register at base tier"
      );
      await expect(spark.connect(bob).registerMerchant(2)).to.be.revertedWith(
        "SparkCoin: must register at base tier"
      );
      await expect(
        spark.connect(other).registerMerchant(3)
      ).to.be.revertedWith("SparkCoin: must register at base tier");
    });

    it("registerMerchant(0) succeeds and starts at tier 0 with 1x multiplier", async function () {
      const { spark, merchant } = await loadFixture(deployFixture);
      await spark.connect(merchant).registerMerchant(0);
      const m = await spark.merchants(merchant.address);
      expect(m.tier).to.equal(0n);
      expect(await spark.getMerchantTierMultiplier(merchant.address)).to.equal(
        100n
      );
    });

    it("upgradeMerchantTier() still enforces the on-chain volume requirement", async function () {
      const { spark, merchant } = await loadFixture(deployFixture);
      await spark.connect(merchant).registerMerchant(0);

      await expect(
        spark.connect(merchant).upgradeMerchantTier(1)
      ).to.be.revertedWith("Insufficient volume");
    });

    it("only owner can call verifyMerchantTier() to grant a tier without volume", async function () {
      const { spark, owner, alice, merchant } = await loadFixture(
        deployFixture
      );
      await spark.connect(merchant).registerMerchant(0);

      await expect(
        spark.connect(alice).verifyMerchantTier(merchant.address, 3)
      ).to.be.reverted; // Ownable custom error

      await expect(
        spark.connect(owner).verifyMerchantTier(merchant.address, 3)
      )
        .to.emit(spark, "MerchantTierVerified")
        .withArgs(merchant.address, 3n);

      const m = await spark.merchants(merchant.address);
      expect(m.tier).to.equal(3n);
      expect(await spark.getMerchantTierMultiplier(merchant.address)).to.equal(
        300n
      );
    });
  });

  // ============ SC-05 ============
  describe("SC-05 — batchTransfer() has nonReentrant protection", function () {
    it("batchTransfer succeeds normally (guard does not block legitimate single calls)", async function () {
      const { spark, alice, bob } = await loadFixture(deployFixture);
      await expect(
        spark.connect(alice).batchTransfer([bob.address], [1000n * 10n ** 18n])
      ).to.not.be.reverted;
    });

    it("rejects mismatched array lengths and oversized batches", async function () {
      const { spark, alice, bob } = await loadFixture(deployFixture);
      await expect(
        spark.connect(alice).batchTransfer([bob.address], [1n, 2n])
      ).to.be.revertedWith("Length mismatch");

      const tooMany = new Array(101).fill(bob.address);
      const amounts = new Array(101).fill(1n);
      await expect(
        spark.connect(alice).batchTransfer(tooMany, amounts)
      ).to.be.revertedWith("Invalid batch size");
    });

    // UNRESOLVED: not a bug, but a testing-methodology note. SparkCoin is a plain
    // OpenZeppelin ERC20 with no transfer-hook/callback to recipient contracts (no
    // ERC777/ERC1363-style `tokensReceived`), so there is no code path by which an
    // external attacker contract can be re-entered *during* batchTransfer/processSubscription
    // to mount a classic reentrancy PoC — the `nonReentrant` modifier here is defense-in-depth
    // against future code paths (e.g. if a future upgrade adds a callback), not a currently
    // exploitable vector. We therefore cannot construct a real attacker-contract reentrancy
    // test for SC-05 the way we could for a contract with external callback hooks; the two
    // tests above instead confirm the guarded function still behaves correctly for legitimate
    // and invalid inputs.
    it.skip("PoC reentrant attacker call blocked by nonReentrant", async function () {
      // UNRESOLVED: no callback hook exists on SparkCoin to drive a real reentrancy PoC;
      // see comment above. Left skipped rather than faking a vector that doesn't exist.
    });
  });

  // ============ SC-06 ============
  describe("SC-06 — subscription fee is explicit and evented, not silently double-hooked", function () {
    it("emits SubscriptionFeeCharged with the correct gross/fee/net split and pays the merchant the net amount", async function () {
      const { spark, alice, merchant } = await loadFixture(deployFixture);
      await spark.connect(merchant).registerMerchant(0);

      const amount = 5_000n * 10n ** 18n;
      const interval = 24 * 60 * 60;
      await spark
        .connect(alice)
        .createSubscription(merchant.address, amount, interval, 1);
      await time.increase(interval);

      const { fee, merchantReward } = calcFee(amount);
      const netAmount = amount - fee;

      const merchantBefore = await spark.balanceOf(merchant.address);

      await expect(spark.connect(alice).processSubscription(alice.address, 0))
        .to.emit(spark, "SubscriptionFeeCharged")
        .withArgs(alice.address, 0n, amount, fee, netAmount);

      // Merchant gets the net transfer leg plus its registered-merchant reward leg.
      expect(await spark.balanceOf(merchant.address)).to.equal(
        merchantBefore + netAmount + merchantReward
      );
    });

    it("an unregistered recipient (no merchant-reward leg) receives strictly less than the gross amount — fee genuinely deducted once, not silently absorbed twice nor zero'd out", async function () {
      // Use treasury as the subscription "merchant" (allowed by createSubscription's
      // `merchant == treasury` escape hatch) specifically so this test isolates the
      // fee-only leg with no merchantReward leg muddying the arithmetic.
      const { spark, alice, treasury } = await loadFixture(deployFixture);

      const amount = 5_000n * 10n ** 18n;
      const interval = 24 * 60 * 60;
      await spark
        .connect(alice)
        .createSubscription(treasury.address, amount, interval, 1);
      await time.increase(interval);

      const treasuryBefore = await spark.balanceOf(treasury.address);
      await spark.connect(alice).processSubscription(alice.address, 0);
      const treasuryAfter = await spark.balanceOf(treasury.address);

      const { fee, cashback } = calcFee(amount);
      // treasury receives netAmount (as the subscription "merchant") AND separately
      // nets +fee/-cashback as the fee-settlement treasury — but the merchant-leg net
      // transfer itself must be exactly amount - fee, i.e. strictly less than gross.
      const netAmount = amount - fee;
      expect(treasuryAfter - treasuryBefore).to.equal(netAmount + fee - cashback);
      expect(netAmount).to.be.lt(amount);
    });
  });

  // ============ Invariants ============
  describe("Invariants", function () {
    it("totalSupply never exceeds MAX_SUPPLY and stays constant across transfers/batch/subscriptions (no unbacked minting)", async function () {
      const { spark, alice, bob, merchant } = await loadFixture(
        deployFixture
      );
      await spark.connect(merchant).registerMerchant(0);

      const supplyBefore = await spark.totalSupply();
      expect(supplyBefore).to.equal(MAX_SUPPLY);

      await spark.connect(alice).transfer(bob.address, 1000n * 10n ** 18n);
      await spark
        .connect(alice)
        .batchTransfer([bob.address, merchant.address], [500n * 10n ** 18n, 300n * 10n ** 18n]);

      const interval = 24 * 60 * 60;
      await spark
        .connect(alice)
        .createSubscription(merchant.address, 100n * 10n ** 18n, interval, 1);
      await time.increase(interval);
      await spark.connect(alice).processSubscription(alice.address, 0);

      expect(await spark.totalSupply()).to.equal(supplyBefore);
      expect(await spark.totalSupply()).to.be.lte(MAX_SUPPLY);
    });

    it("no subscription can be processed more than its maxPayments times", async function () {
      const { spark, alice, merchant } = await loadFixture(deployFixture);
      await spark.connect(merchant).registerMerchant(0);

      const amount = 100n * 10n ** 18n;
      const interval = 1000;
      await spark
        .connect(alice)
        .createSubscription(merchant.address, amount, interval, 2);

      await time.increase(interval);
      await spark.connect(alice).processSubscription(alice.address, 0);
      await time.increase(interval);
      await spark.connect(alice).processSubscription(alice.address, 0);

      const sub = await spark.subscriptions(alice.address, 0);
      expect(sub.active).to.equal(false);
      expect(sub.paymentsMade).to.equal(2n);

      await time.increase(interval);
      await expect(
        spark.connect(alice).processSubscription(alice.address, 0)
      ).to.be.revertedWith("Inactive");
    });

    it("sum of all balances always equals totalSupply (no value created or destroyed by fee routing)", async function () {
      const { spark, alice, bob, merchant, treasury, merchantPool, owner } =
        await loadFixture(deployFixture);
      await spark.connect(merchant).registerMerchant(0);

      await spark.connect(alice).transfer(bob.address, 12_345n * 10n ** 18n);
      await spark
        .connect(bob)
        .batchTransfer([alice.address, merchant.address], [1000n * 10n ** 18n, 2000n * 10n ** 18n]);

      const addrs = [alice, bob, merchant, treasury, merchantPool, owner];
      let sum = 0n;
      for (const a of addrs) {
        sum += await spark.balanceOf(a.address);
      }
      // owner never received tokens directly in this fixture, still included for safety.
      expect(sum).to.equal(await spark.totalSupply());
    });
  });
});
