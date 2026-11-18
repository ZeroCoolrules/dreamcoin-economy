const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  loadFixture,
  time,
} = require("@nomicfoundation/hardhat-network-helpers");

// ============================================================================
// Coverage-focused suite for GuardCoin.sol.
// Complements test/GuardCoin.test.js (NOT modified) by exercising:
//   - every admin setter's onlyOwner-success AND non-owner-revert path
//   - every require() revert branch not already hit by the baseline suite
//   - circuit breaker trip -> reset (checkCircuitBreaker) and the
//     activate/deactivate branches of executeCircuitBreakerOverride
//   - view helpers (getCollateralValue, getBondingDiscount across all tiers,
//     getUserBonds, getPayoutHistory, pendingRewards, getBackingPerToken)
//   - the legacy setOracle() no-op branch
// Reuses the existing test-only mocks under contracts/test/ (already present,
// not modified): GuardCollateralMockERC20, GuardMockAggregatorV3,
// GuardFalseReturnERC20.
// ============================================================================

const DENOMINATOR = 10000n;
const BASE_COLLATERAL_RATIO = 20000n;
const MIN_COLLATERAL_RATIO = 15000n;
const MAX_COLLATERAL_RATIO = 30000n;
const OVERRIDE_TIMELOCK = 2 * 24 * 60 * 60; // 2 days
const ORACLE_VOTE_WINDOW = 15 * 60; // 15 minutes

describe("GuardCoin coverage — admin setters, revert branches, circuit breaker state machine, views", function () {
  async function deployFixture() {
    const [owner, treasury, oracle1, oracle2, userA, userB, attacker, sink] =
      await ethers.getSigners();

    const GuardCollateralMockERC20 = await ethers.getContractFactory("GuardCollateralMockERC20");
    const collateral = await GuardCollateralMockERC20.deploy("Wrapped Something", "WSMT", 18);
    await collateral.waitForDeployment();

    const GuardMockAggregatorV3 = await ethers.getContractFactory("GuardMockAggregatorV3");
    const priceFeed = await GuardMockAggregatorV3.deploy(8, 2000n * 10n ** 8n);
    await priceFeed.waitForDeployment();

    const GuardCoin = await ethers.getContractFactory("GuardCoin");
    const guard = await GuardCoin.deploy(treasury.address, oracle1.address);
    await guard.waitForDeployment();

    await guard
      .connect(owner)
      .addCollateralAsset(await collateral.getAddress(), 10000, await priceFeed.getAddress());

    await collateral.mint(userA.address, 1000n * 10n ** 18n);
    await collateral.mint(userB.address, 1000n * 10n ** 18n);
    await collateral.connect(userA).approve(await guard.getAddress(), ethers.MaxUint256);
    await collateral.connect(userB).approve(await guard.getAddress(), ethers.MaxUint256);

    // Bonding pays out of the treasury's pre-minted allocation.
    await guard.connect(treasury).approve(await guard.getAddress(), ethers.MaxUint256);

    return {
      owner,
      treasury,
      oracle1,
      oracle2,
      userA,
      userB,
      attacker,
      sink,
      collateral,
      priceFeed,
      guard,
    };
  }

  async function expectOwnableRevert(promise, guard, caller) {
    await expect(promise)
      .to.be.revertedWithCustomError(guard, "OwnableUnauthorizedAccount")
      .withArgs(caller.address);
  }

  // ==========================================================================
  // Constructor
  // ==========================================================================
  describe("constructor", function () {
    it("reverts with 'Zero address' when treasury is address(0)", async function () {
      const [, treasury, oracle1] = await ethers.getSigners();
      const GuardCoin = await ethers.getContractFactory("GuardCoin");
      await expect(
        GuardCoin.deploy(ethers.ZeroAddress, oracle1.address)
      ).to.be.revertedWith("Zero address");
    });

    it("reverts with 'Zero address' when oracle is address(0)", async function () {
      const [, treasury] = await ethers.getSigners();
      const GuardCoin = await ethers.getContractFactory("GuardCoin");
      await expect(
        GuardCoin.deploy(treasury.address, ethers.ZeroAddress)
      ).to.be.revertedWith("Zero address");
    });

    it("uses the renamed display name 'Custovyn' (CSTV) while identifier stays GuardCoin", async function () {
      const { guard } = await loadFixture(deployFixture);
      expect(await guard.name()).to.equal("Custovyn");
      expect(await guard.symbol()).to.equal("CSTV");
    });
  });

  // ==========================================================================
  // bond() revert branches
  // ==========================================================================
  describe("bond() reverts", function () {
    it("reverts with 'Zero amount' when amount is 0", async function () {
      const { guard, userA, collateral } = await loadFixture(deployFixture);
      await expect(
        guard.connect(userA).bond(await collateral.getAddress(), 0)
      ).to.be.revertedWith("Zero amount");
    });

    it("reverts with 'Invalid collateral' for an unregistered token", async function () {
      const { guard, userA } = await loadFixture(deployFixture);
      const GuardCollateralMockERC20 = await ethers.getContractFactory("GuardCollateralMockERC20");
      const rogue = await GuardCollateralMockERC20.deploy("Rogue", "RGE", 18);
      await expect(
        guard.connect(userA).bond(await rogue.getAddress(), 1n)
      ).to.be.revertedWith("Invalid collateral");
    });

    it("reverts with 'Circuit breaker active' while tripped", async function () {
      const { guard, owner, oracle1, userA, collateral } = await loadFixture(deployFixture);
      // Trip the circuit breaker: oracleThreshold defaults to 1, single oracle vote suffices.
      await guard.connect(oracle1).checkCircuitBreaker(3n * 10n ** 17n); // 70% drop from 1e18
      expect(await guard.circuitBreakerActive()).to.equal(true);

      await expect(
        guard.connect(userA).bond(await collateral.getAddress(), 1n * 10n ** 18n)
      ).to.be.revertedWith("Circuit breaker active");
    });

    it("reverts with 'Bonding reserve exhausted' once the treasury's bonding allocation is drained", async function () {
      const { guard, treasury, sink, userA, collateral } = await loadFixture(deployFixture);
      // Drain the treasury's GUARD balance so balanceOf(treasury) < guardAmount.
      const treasuryBal = await guard.balanceOf(treasury.address);
      await guard.connect(treasury).transfer(sink.address, treasuryBal);
      expect(await guard.balanceOf(treasury.address)).to.equal(0n);

      await expect(
        guard.connect(userA).bond(await collateral.getAddress(), 1n * 10n ** 18n)
      ).to.be.revertedWith("Bonding reserve exhausted");
    });
  });

  // ==========================================================================
  // requestRedemption() revert branches
  // ==========================================================================
  describe("requestRedemption() reverts", function () {
    it("reverts with 'Zero amount'", async function () {
      const { guard, userA, collateral } = await loadFixture(deployFixture);
      await expect(
        guard.connect(userA).requestRedemption(await collateral.getAddress(), 0)
      ).to.be.revertedWith("Zero amount");
    });

    it("reverts with 'Insufficient GUARD' when caller holds less than requested", async function () {
      const { guard, userA, collateral } = await loadFixture(deployFixture);
      await expect(
        guard.connect(userA).requestRedemption(await collateral.getAddress(), 1n)
      ).to.be.revertedWith("Insufficient GUARD");
    });

    it("reverts with 'Invalid collateral' for an unregistered token", async function () {
      const { guard, userA, collateral } = await loadFixture(deployFixture);
      await guard.connect(userA).bond(await collateral.getAddress(), 1n * 10n ** 18n);
      const GuardCollateralMockERC20 = await ethers.getContractFactory("GuardCollateralMockERC20");
      const rogue = await GuardCollateralMockERC20.deploy("Rogue", "RGE", 18);
      const bal = await guard.balanceOf(userA.address);
      await expect(
        guard.connect(userA).requestRedemption(await rogue.getAddress(), bal)
      ).to.be.revertedWith("Invalid collateral");
    });

    it("reverts with 'Insufficient collateral' when requesting more than the pool holds", async function () {
      const { guard, owner, treasury, userA, userB, collateral } = await loadFixture(deployFixture);
      // userA bonds a small amount, userB bonds a large amount (adds more collateralDeposits),
      // then userA transfers enough GUARD from userB's bond to try to redeem more than the pool holds
      // for a scenario. Simpler: userA redeems slightly more collateral value than deposited by using
      // requestRedemption right after a tiny bond, requesting an amount whose implied collateral needs
      // exceed collateralDeposits (impossible to naturally exceed one's own deposit-backed GUARD, so we
      // drain the collateral pool by having userA redeem twice in a row -- second time pool is empty
      // but userA still (nominally) can't have leftover GUARD backed by nothing since 1:1 minted-per-bond).
      // Instead: bond via userA, then also bond via userB (so collateralDeposits pool grows), have
      // treasury directly reduce the pool via a separate valid redemption path is not exposed, so we
      // simulate insufficient collateral by requesting redemption for an amount priced (via a huge
      // ratio bump) above what the deposits can cover.
      await guard.connect(userA).bond(await collateral.getAddress(), 1n * 10n ** 18n);
      const guardBal = await guard.balanceOf(userA.address);

      // Push currentCollateralRatio to MAX so requested collateralValue per GUARD triples,
      // which can push the computed collateralAmount above collateralDeposits[token].
      await guard.connect(owner).setCollateralRatio(MAX_COLLATERAL_RATIO);

      await expect(
        guard.connect(userA).requestRedemption(await collateral.getAddress(), guardBal)
      ).to.be.revertedWith("Insufficient collateral");
    });
  });

  // ==========================================================================
  // claimRedemption() revert + success branches
  // ==========================================================================
  describe("claimRedemption() reverts and success", function () {
    it("reverts with 'Invalid index' when the queue is empty", async function () {
      const { guard, userA } = await loadFixture(deployFixture);
      await expect(guard.connect(userA).claimRedemption(0)).to.be.revertedWith("Invalid index");
    });

    // NOTE: the bonding discount (BOND_DISCOUNT_BASE) means guardAmount minted on
    // bond() is always slightly MORE than the GUARD that maps 1:1 back onto the
    // deposited collateral at the same ratio. Redeeming the full bonded balance
    // therefore genuinely reverts with "Insufficient collateral" (also exercised
    // directly in the requestRedemption() revert-branch test above). To reach
    // claimRedemption()'s own branches we request redemption of a partial amount
    // that fits within collateralDeposits, mirroring the pattern already used by
    // the baseline suite's "full lifecycle" test.
    it("reverts with 'Lock period active' before REDEEM_LOCK_DAYS elapses", async function () {
      const { guard, userA, collateral } = await loadFixture(deployFixture);
      await guard.connect(userA).bond(await collateral.getAddress(), 1n * 10n ** 18n);
      const bal = await guard.balanceOf(userA.address);
      await guard.connect(userA).requestRedemption(await collateral.getAddress(), bal / 2n);
      await expect(guard.connect(userA).claimRedemption(0)).to.be.revertedWith("Lock period active");
    });

    it("reverts with 'Already fulfilled' on a second claim of the same request", async function () {
      const { guard, userA, collateral } = await loadFixture(deployFixture);
      await guard.connect(userA).bond(await collateral.getAddress(), 1n * 10n ** 18n);
      const bal = await guard.balanceOf(userA.address);
      await guard.connect(userA).requestRedemption(await collateral.getAddress(), bal / 2n);
      await time.increase(14 * 24 * 60 * 60 + 1);
      await guard.connect(userA).claimRedemption(0);
      await expect(guard.connect(userA).claimRedemption(0)).to.be.revertedWith("Already fulfilled");
    });

    it("succeeds and emits RedemptionFulfilled after the lock period, transferring collateral back", async function () {
      const { guard, userA, collateral } = await loadFixture(deployFixture);
      await guard.connect(userA).bond(await collateral.getAddress(), 10n * 10n ** 18n);
      const bal = await guard.balanceOf(userA.address);
      await guard.connect(userA).requestRedemption(await collateral.getAddress(), bal / 2n);
      await time.increase(14 * 24 * 60 * 60 + 1);
      const balBefore = await collateral.balanceOf(userA.address);
      await expect(guard.connect(userA).claimRedemption(0)).to.emit(guard, "RedemptionFulfilled");
      const balAfter = await collateral.balanceOf(userA.address);
      expect(balAfter).to.be.gt(balBefore);
    });
  });

  // ==========================================================================
  // distributeInsurancePayout() revert branches + onlyOwner
  // ==========================================================================
  describe("distributeInsurancePayout() reverts", function () {
    it("reverts for a non-owner caller", async function () {
      const { guard, attacker } = await loadFixture(deployFixture);
      await expectOwnableRevert(
        guard.connect(attacker).distributeInsurancePayout(1n, "x"),
        guard,
        attacker
      );
    });

    it("reverts with 'Exceeds max payout' above the 20% of insuranceFundBalance cap", async function () {
      const { guard, owner } = await loadFixture(deployFixture);
      const fundBal = await guard.insuranceFundBalance();
      const maxPayout = (fundBal * 2000n) / DENOMINATOR;
      await expect(
        guard.connect(owner).distributeInsurancePayout(maxPayout + 1n, "too much")
      ).to.be.revertedWith("Exceeds max payout");
    });

    it("reverts with 'Payout too small' when amountPerToken rounds to 0", async function () {
      const { guard, owner } = await loadFixture(deployFixture);
      // amountPerToken = amount * 1e18 / totalSupply(); with a huge totalSupply (1e7 * 1e18),
      // amount=1 wei rounds down to 0.
      await expect(
        guard.connect(owner).distributeInsurancePayout(1n, "dust")
      ).to.be.revertedWith("Payout too small");
    });

    it("succeeds for a valid amount and emits InsurancePayout", async function () {
      const { guard, owner } = await loadFixture(deployFixture);
      const fundBal = await guard.insuranceFundBalance();
      const amount = (fundBal * 2000n) / DENOMINATOR; // exactly at the cap
      await expect(guard.connect(owner).distributeInsurancePayout(amount, "crash payout"))
        .to.emit(guard, "InsurancePayout");
    });
  });

  // ==========================================================================
  // claimPayouts() revert branch
  // ==========================================================================
  it("claimPayouts() reverts with 'No payouts to claim' when nothing has accrued", async function () {
    const { guard, userA } = await loadFixture(deployFixture);
    await expect(guard.connect(userA).claimPayouts()).to.be.revertedWith("No payouts to claim");
  });

  // ==========================================================================
  // checkCircuitBreaker — access control, double-voting, and the reset branch
  // ==========================================================================
  describe("checkCircuitBreaker()", function () {
    it("reverts with 'GuardCoin: not oracle' for a non-oracle caller", async function () {
      const { guard, attacker } = await loadFixture(deployFixture);
      await expect(
        guard.connect(attacker).checkCircuitBreaker(1n)
      ).to.be.revertedWith("GuardCoin: not oracle");
    });

    it("reverts with 'Already voted this round' on a duplicate vote in the same round", async function () {
      const { guard, owner, oracle1, oracle2 } = await loadFixture(deployFixture);
      await guard.connect(owner).addOracle(oracle2.address);
      await guard.connect(owner).setOracleThreshold(2); // require 2 agreeing votes

      await guard.connect(oracle1).checkCircuitBreaker(5n * 10n ** 17n); // round starts, 1/2 votes
      expect(await guard.circuitBreakerActive()).to.equal(false); // not yet enough votes

      await expect(
        guard.connect(oracle1).checkCircuitBreaker(5n * 10n ** 17n)
      ).to.be.revertedWith("Already voted this round");
    });

    it("trips the breaker on sufficient price-drop agreement, then resets it on a small-drop round", async function () {
      const { guard, oracle1 } = await loadFixture(deployFixture);
      // Trip: 70% drop from the 1e18 initial lastKnownPrice, threshold defaults to 1.
      await expect(guard.connect(oracle1).checkCircuitBreaker(3n * 10n ** 17n))
        .to.emit(guard, "CircuitBreakerTriggered");
      expect(await guard.circuitBreakerActive()).to.equal(true);
      expect(await guard.currentCollateralRatio()).to.equal(MAX_COLLATERAL_RATIO);

      // Reset: small drop (< threshold/2 = 2500bps) from the new lastKnownPrice (3e17).
      await expect(guard.connect(oracle1).checkCircuitBreaker(298n * 10n ** 15n))
        .to.emit(guard, "CircuitBreakerReset");
      expect(await guard.circuitBreakerActive()).to.equal(false);
      expect(await guard.currentCollateralRatio()).to.equal(BASE_COLLATERAL_RATIO);
    });

    it("starts a fresh voting round once the ORACLE_VOTE_WINDOW has elapsed for the same price", async function () {
      const { guard, owner, oracle1, oracle2 } = await loadFixture(deployFixture);
      await guard.connect(owner).addOracle(oracle2.address);
      await guard.connect(owner).setOracleThreshold(2);

      await guard.connect(oracle1).checkCircuitBreaker(5n * 10n ** 17n); // 1/2 votes, round A
      await time.increase(ORACLE_VOTE_WINDOW + 1);
      // Same price after the window elapsed => new round starts, oracle1 can vote again.
      await expect(guard.connect(oracle1).checkCircuitBreaker(5n * 10n ** 17n)).to.not.be.reverted;
    });
  });

  // ==========================================================================
  // proposeCircuitBreakerOverride / executeCircuitBreakerOverride
  // ==========================================================================
  describe("circuit breaker owner override", function () {
    it("reverts propose/execute for non-owner callers", async function () {
      const { guard, attacker } = await loadFixture(deployFixture);
      await expectOwnableRevert(
        guard.connect(attacker).proposeCircuitBreakerOverride(true),
        guard,
        attacker
      );
      await expectOwnableRevert(
        guard.connect(attacker).executeCircuitBreakerOverride(),
        guard,
        attacker
      );
    });

    it("reverts with 'No override pending' when nothing was proposed", async function () {
      const { guard, owner } = await loadFixture(deployFixture);
      await expect(
        guard.connect(owner).executeCircuitBreakerOverride()
      ).to.be.revertedWith("No override pending");
    });

    it("reverts with 'Timelock active' before OVERRIDE_TIMELOCK elapses", async function () {
      const { guard, owner } = await loadFixture(deployFixture);
      await guard.connect(owner).proposeCircuitBreakerOverride(true);
      await expect(
        guard.connect(owner).executeCircuitBreakerOverride()
      ).to.be.revertedWith("Timelock active");
    });

    it("activates the breaker (pendingOverrideActivate && !circuitBreakerActive branch)", async function () {
      const { guard, owner } = await loadFixture(deployFixture);
      expect(await guard.circuitBreakerActive()).to.equal(false);
      await guard.connect(owner).proposeCircuitBreakerOverride(true);
      await time.increase(OVERRIDE_TIMELOCK + 1);
      await expect(guard.connect(owner).executeCircuitBreakerOverride())
        .to.emit(guard, "CircuitBreakerTriggered")
        .and.to.emit(guard, "CircuitBreakerOverrideExecuted")
        .withArgs(true);
      expect(await guard.circuitBreakerActive()).to.equal(true);
      expect(await guard.overridePending()).to.equal(false);
    });

    it("deactivates the breaker (!pendingOverrideActivate && circuitBreakerActive branch)", async function () {
      const { guard, owner } = await loadFixture(deployFixture);
      await guard.connect(owner).proposeCircuitBreakerOverride(true);
      await time.increase(OVERRIDE_TIMELOCK + 1);
      await guard.connect(owner).executeCircuitBreakerOverride();
      expect(await guard.circuitBreakerActive()).to.equal(true);

      await guard.connect(owner).proposeCircuitBreakerOverride(false);
      await time.increase(OVERRIDE_TIMELOCK + 1);
      await expect(guard.connect(owner).executeCircuitBreakerOverride())
        .to.emit(guard, "CircuitBreakerReset")
        .and.to.emit(guard, "CircuitBreakerOverrideExecuted")
        .withArgs(false);
      expect(await guard.circuitBreakerActive()).to.equal(false);
    });

    it("no-ops (emits only CircuitBreakerOverrideExecuted) when activate matches current state", async function () {
      const { guard, owner } = await loadFixture(deployFixture);
      // circuitBreakerActive is already false; proposing/executing 'false' hits neither branch.
      await guard.connect(owner).proposeCircuitBreakerOverride(false);
      await time.increase(OVERRIDE_TIMELOCK + 1);
      await expect(guard.connect(owner).executeCircuitBreakerOverride())
        .to.emit(guard, "CircuitBreakerOverrideExecuted")
        .withArgs(false);
      expect(await guard.circuitBreakerActive()).to.equal(false);
    });
  });

  // ==========================================================================
  // addOracle / removeOracle / setOracleThreshold
  // ==========================================================================
  describe("oracle set management", function () {
    it("addOracle: onlyOwner revert, zero-address revert, already-oracle revert, and success", async function () {
      const { guard, owner, attacker, oracle2 } = await loadFixture(deployFixture);
      await expectOwnableRevert(guard.connect(attacker).addOracle(oracle2.address), guard, attacker);

      await expect(guard.connect(owner).addOracle(ethers.ZeroAddress)).to.be.revertedWith("Zero address");

      await expect(guard.connect(owner).addOracle(oracle2.address))
        .to.emit(guard, "OracleAdded")
        .withArgs(oracle2.address);
      expect(await guard.isOracle(oracle2.address)).to.equal(true);
      expect(await guard.oracleCount()).to.equal(2n);

      await expect(guard.connect(owner).addOracle(oracle2.address)).to.be.revertedWith("Already oracle");
    });

    it("removeOracle: onlyOwner revert, not-oracle revert, would-break-threshold revert, and success", async function () {
      const { guard, owner, attacker, oracle1, oracle2 } = await loadFixture(deployFixture);
      await expectOwnableRevert(guard.connect(attacker).removeOracle(oracle1.address), guard, attacker);

      await expect(guard.connect(owner).removeOracle(oracle2.address)).to.be.revertedWith("Not oracle");

      // oracleThreshold defaults to 1 and oracle1 is the only oracle: removing it would
      // break the threshold (oracleCount-1=0 < threshold=1).
      await expect(guard.connect(owner).removeOracle(oracle1.address)).to.be.revertedWith(
        "Would break threshold"
      );

      // Add a second oracle so removal is now safe.
      await guard.connect(owner).addOracle(oracle2.address);
      await expect(guard.connect(owner).removeOracle(oracle2.address))
        .to.emit(guard, "OracleRemoved")
        .withArgs(oracle2.address);
      expect(await guard.isOracle(oracle2.address)).to.equal(false);
      expect(await guard.oracleCount()).to.equal(1n);
    });

    it("setOracleThreshold: onlyOwner revert, invalid (0) revert, invalid (> oracleCount) revert, and success", async function () {
      const { guard, owner, attacker, oracle2 } = await loadFixture(deployFixture);
      await expectOwnableRevert(guard.connect(attacker).setOracleThreshold(1), guard, attacker);

      await expect(guard.connect(owner).setOracleThreshold(0)).to.be.revertedWith("Invalid threshold");
      await expect(guard.connect(owner).setOracleThreshold(5)).to.be.revertedWith("Invalid threshold");

      await guard.connect(owner).addOracle(oracle2.address);
      await expect(guard.connect(owner).setOracleThreshold(2))
        .to.emit(guard, "OracleThresholdUpdated")
        .withArgs(2);
      expect(await guard.oracleThreshold()).to.equal(2n);
    });

    it("setOracle (legacy): onlyOwner revert, zero-address revert, adds a new oracle, and no-ops for an existing one", async function () {
      const { guard, owner, attacker, oracle1, oracle2 } = await loadFixture(deployFixture);
      await expectOwnableRevert(guard.connect(attacker).setOracle(oracle2.address), guard, attacker);
      await expect(guard.connect(owner).setOracle(ethers.ZeroAddress)).to.be.revertedWith("Zero address");

      await expect(guard.connect(owner).setOracle(oracle2.address))
        .to.emit(guard, "OracleAdded")
        .withArgs(oracle2.address);
      expect(await guard.oracleCount()).to.equal(2n);

      // Calling again with an already-registered oracle must be a silent no-op:
      // no event, oracleCount unchanged (covers the `if (!isOracle[_oracle])` false branch).
      await expect(guard.connect(owner).setOracle(oracle1.address)).to.not.emit(guard, "OracleAdded");
      expect(await guard.oracleCount()).to.equal(2n);
    });
  });

  // ==========================================================================
  // distributeYield revert + onlyOwner
  // ==========================================================================
  describe("distributeYield()", function () {
    it("reverts for non-owner", async function () {
      const { guard, attacker } = await loadFixture(deployFixture);
      await expectOwnableRevert(guard.connect(attacker).distributeYield(1n), guard, attacker);
    });

    it("reverts with 'Invalid' for a zero yieldAmount", async function () {
      const { guard, owner } = await loadFixture(deployFixture);
      await expect(guard.connect(owner).distributeYield(0)).to.be.revertedWith("Invalid");
    });
  });

  // ==========================================================================
  // addCollateralAsset / removeCollateralAsset / setCollateralRatio /
  // setCollateralPriceFeed / setPriceStalenessThreshold
  // ==========================================================================
  describe("collateral asset admin", function () {
    it("addCollateralAsset: onlyOwner revert and every require branch", async function () {
      const { guard, owner, attacker, priceFeed, collateral } = await loadFixture(deployFixture);
      const GuardCollateralMockERC20 = await ethers.getContractFactory("GuardCollateralMockERC20");
      const fresh = await GuardCollateralMockERC20.deploy("Fresh", "FRS", 18);

      await expectOwnableRevert(
        guard.connect(attacker).addCollateralAsset(await fresh.getAddress(), 1, await priceFeed.getAddress()),
        guard,
        attacker
      );

      await expect(
        guard.connect(owner).addCollateralAsset(ethers.ZeroAddress, 1, await priceFeed.getAddress())
      ).to.be.revertedWith("Zero address");

      await expect(
        guard.connect(owner).addCollateralAsset(await fresh.getAddress(), 0, await priceFeed.getAddress())
      ).to.be.revertedWith("Zero weight");

      await expect(
        guard.connect(owner).addCollateralAsset(await fresh.getAddress(), 1, ethers.ZeroAddress)
      ).to.be.revertedWith("Zero price feed");

      // Already added: `collateral` was registered in the fixture.
      await expect(
        guard.connect(owner).addCollateralAsset(await collateral.getAddress(), 1, await priceFeed.getAddress())
      ).to.be.revertedWith("Already added");
    });

    it("removeCollateralAsset: onlyOwner revert, invalid index revert, and swap-and-pop success", async function () {
      const { guard, owner, attacker, collateral, priceFeed } = await loadFixture(deployFixture);
      await expectOwnableRevert(guard.connect(attacker).removeCollateralAsset(0), guard, attacker);
      await expect(guard.connect(owner).removeCollateralAsset(5)).to.be.revertedWith("Invalid index");

      await expect(guard.connect(owner).removeCollateralAsset(0))
        .to.emit(guard, "CollateralRemoved")
        .withArgs(await collateral.getAddress());
      expect(await guard.getCollateralValue()).to.equal(0n); // no bonds occurred, still 0
      // Now this token is no longer valid collateral.
      await expect(
        guard.connect(owner).addCollateralAsset(await collateral.getAddress(), 1, await priceFeed.getAddress())
      ).to.not.be.reverted; // re-addable since collateralIndexOf was cleared
    });

    it("setCollateralRatio: onlyOwner revert, out-of-range reverts (below MIN and above MAX), and success", async function () {
      const { guard, owner, attacker } = await loadFixture(deployFixture);
      await expectOwnableRevert(guard.connect(attacker).setCollateralRatio(MIN_COLLATERAL_RATIO), guard, attacker);

      await expect(
        guard.connect(owner).setCollateralRatio(MIN_COLLATERAL_RATIO - 1n)
      ).to.be.revertedWith("Out of range");
      await expect(
        guard.connect(owner).setCollateralRatio(MAX_COLLATERAL_RATIO + 1n)
      ).to.be.revertedWith("Out of range");

      await expect(guard.connect(owner).setCollateralRatio(MAX_COLLATERAL_RATIO))
        .to.emit(guard, "CollateralRatioUpdated")
        .withArgs(MAX_COLLATERAL_RATIO);
      expect(await guard.currentCollateralRatio()).to.equal(MAX_COLLATERAL_RATIO);
    });

    it("setCollateralPriceFeed: onlyOwner revert, unknown-collateral revert, zero-feed revert, and success", async function () {
      const { guard, owner, attacker, collateral } = await loadFixture(deployFixture);
      const GuardMockAggregatorV3 = await ethers.getContractFactory("GuardMockAggregatorV3");
      const newFeed = await GuardMockAggregatorV3.deploy(8, 2100n * 10n ** 8n);
      const GuardCollateralMockERC20 = await ethers.getContractFactory("GuardCollateralMockERC20");
      const unknown = await GuardCollateralMockERC20.deploy("Unknown", "UNK", 18);

      await expectOwnableRevert(
        guard.connect(attacker).setCollateralPriceFeed(await collateral.getAddress(), await newFeed.getAddress()),
        guard,
        attacker
      );

      await expect(
        guard.connect(owner).setCollateralPriceFeed(await unknown.getAddress(), await newFeed.getAddress())
      ).to.be.revertedWith("Unknown collateral");

      await expect(
        guard.connect(owner).setCollateralPriceFeed(await collateral.getAddress(), ethers.ZeroAddress)
      ).to.be.revertedWith("Zero price feed");

      await expect(
        guard.connect(owner).setCollateralPriceFeed(await collateral.getAddress(), await newFeed.getAddress())
      )
        .to.emit(guard, "PriceFeedUpdated")
        .withArgs(await collateral.getAddress(), await newFeed.getAddress());

      const [, , , storedFeed] = await guard.collateralAssets(0);
      expect(storedFeed).to.equal(await newFeed.getAddress());
    });

    it("setPriceStalenessThreshold: onlyOwner revert, zero revert, and success", async function () {
      const { guard, owner, attacker } = await loadFixture(deployFixture);
      await expectOwnableRevert(guard.connect(attacker).setPriceStalenessThreshold(1), guard, attacker);
      await expect(guard.connect(owner).setPriceStalenessThreshold(0)).to.be.revertedWith("Zero");

      await guard.connect(owner).setPriceStalenessThreshold(3600 * 4);
      expect(await guard.priceStalenessThreshold()).to.equal(3600 * 4);
    });
  });

  // ==========================================================================
  // setCircuitBreakerThreshold
  // ==========================================================================
  describe("setCircuitBreakerThreshold()", function () {
    it("reverts for non-owner, zero, and > 8000; succeeds within range", async function () {
      const { guard, owner, attacker } = await loadFixture(deployFixture);
      await expectOwnableRevert(guard.connect(attacker).setCircuitBreakerThreshold(100), guard, attacker);
      await expect(guard.connect(owner).setCircuitBreakerThreshold(0)).to.be.revertedWith("0-80%");
      await expect(guard.connect(owner).setCircuitBreakerThreshold(8001)).to.be.revertedWith("0-80%");

      await guard.connect(owner).setCircuitBreakerThreshold(8000);
      expect(await guard.circuitBreakerThreshold()).to.equal(8000n);
    });
  });

  // ==========================================================================
  // View helpers
  // ==========================================================================
  describe("view helpers", function () {
    it("getCollateralValue mirrors totalCollateralValue and grows with bonding", async function () {
      const { guard, userA, collateral } = await loadFixture(deployFixture);
      expect(await guard.getCollateralValue()).to.equal(0n);
      await guard.connect(userA).bond(await collateral.getAddress(), 1n * 10n ** 18n);
      expect(await guard.getCollateralValue()).to.equal(await guard.totalCollateralValue());
      expect(await guard.getCollateralValue()).to.be.gt(0n);
    });

    it("getBondingDiscount tracks _getBondDiscount across every collateral-ratio tier", async function () {
      const { guard, owner } = await loadFixture(deployFixture);
      // 200% (base, deploy default) -> 5%
      expect(await guard.getBondingDiscount()).to.equal(500n);

      // >= 250% -> 10%
      await guard.connect(owner).setCollateralRatio(25000n);
      expect(await guard.getBondingDiscount()).to.equal(1000n);

      // >= 175% and < 200% -> 3%
      await guard.connect(owner).setCollateralRatio(17500n);
      expect(await guard.getBondingDiscount()).to.equal(300n);

      // < 175% (down to MIN 150%) -> 1%
      await guard.connect(owner).setCollateralRatio(MIN_COLLATERAL_RATIO);
      expect(await guard.getBondingDiscount()).to.equal(100n);
    });

    it("getUserBonds returns every bond entry for a user, empty for a fresh address", async function () {
      const { guard, userA, userB, collateral } = await loadFixture(deployFixture);
      expect(await guard.getUserBonds(userB.address)).to.deep.equal([]);
      await guard.connect(userA).bond(await collateral.getAddress(), 1n * 10n ** 18n);
      await guard.connect(userA).bond(await collateral.getAddress(), 2n * 10n ** 18n);
      const bondsList = await guard.getUserBonds(userA.address);
      expect(bondsList.length).to.equal(2);
    });

    it("getPayoutHistory grows with each distributeInsurancePayout call", async function () {
      const { guard, owner } = await loadFixture(deployFixture);
      expect((await guard.getPayoutHistory()).length).to.equal(0);
      const fundBal = await guard.insuranceFundBalance();
      const amount = (fundBal * 1000n) / DENOMINATOR; // 10% of fund, within the 20% cap
      await guard.connect(owner).distributeInsurancePayout(amount, "round 1");
      const history = await guard.getPayoutHistory();
      expect(history.length).to.equal(1);
      expect(history[0].reason).to.equal("round 1");
      expect(history[0].totalPaid).to.equal(amount);
    });

    it("pendingRewards previews the exact amount claimPayouts() later pays", async function () {
      const { guard, owner, treasury, userA, collateral } = await loadFixture(deployFixture);
      await guard.connect(userA).bond(await collateral.getAddress(), 5n * 10n ** 18n);

      const fundBal = await guard.insuranceFundBalance();
      const amount = (fundBal * 1500n) / DENOMINATOR;
      await guard.connect(owner).distributeInsurancePayout(amount, "preview test");

      const preview = await guard.pendingRewards(userA.address);
      expect(preview).to.be.gt(0n);

      await expect(guard.connect(userA).claimPayouts())
        .to.emit(guard, "PayoutClaimed")
        .withArgs(userA.address, preview);

      expect(await guard.pendingRewards(userA.address)).to.equal(0n);
    });

    it("getBackingPerToken returns 0 backing-per-token proportionally and reflects deposited collateral", async function () {
      const { guard, userA, collateral } = await loadFixture(deployFixture);
      // Before any bonding, totalCollateralValue is 0 -> backing per token is 0.
      expect(await guard.getBackingPerToken()).to.equal(0n);

      await guard.connect(userA).bond(await collateral.getAddress(), 10n * 10n ** 18n);
      const backing = await guard.getBackingPerToken();
      const expected = ((await guard.totalCollateralValue()) * 10n ** 18n) / (await guard.totalSupply());
      expect(backing).to.equal(expected);
      expect(backing).to.be.gt(0n);
    });
  });
});
