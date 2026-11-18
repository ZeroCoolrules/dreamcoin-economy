const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  loadFixture,
  time,
} = require("@nomicfoundation/hardhat-network-helpers");

const DENOMINATOR = 10000n;
const BASE_COLLATERAL_RATIO = 20000n;
const MAX_SUPPLY = 10_000_000n * 10n ** 18n;

describe("GuardCoin (GC-01..GC-07)", function () {
  async function deployFixture() {
    const [owner, treasury, oracle1, oracle2, userA, userB, attacker] =
      await ethers.getSigners();

    // Collateral token: 18 decimals, e.g. a WETH-like asset.
    const GuardCollateralMockERC20 = await ethers.getContractFactory("GuardCollateralMockERC20");
    const collateral = await GuardCollateralMockERC20.deploy("Wrapped Something", "WSMT", 18);
    await collateral.waitForDeployment();

    // Price feed: 8 decimals like a real Chainlink feed, $2000 per collateral token.
    const GuardMockAggregatorV3 = await ethers.getContractFactory("GuardMockAggregatorV3");
    const priceFeed = await GuardMockAggregatorV3.deploy(8, 2000n * 10n ** 8n);
    await priceFeed.waitForDeployment();

    const GuardCoin = await ethers.getContractFactory("GuardCoin");
    const guard = await GuardCoin.deploy(treasury.address, oracle1.address);
    await guard.waitForDeployment();

    // Register the collateral asset with its price feed (GC-05 required arg).
    await guard
      .connect(owner)
      .addCollateralAsset(await collateral.getAddress(), 10000, await priceFeed.getAddress());

    // Fund bonder(s) with collateral.
    await collateral.mint(userA.address, 1000n * 10n ** 18n);
    await collateral.mint(userB.address, 1000n * 10n ** 18n);
    await collateral
      .connect(userA)
      .approve(await guard.getAddress(), ethers.MaxUint256);
    await collateral
      .connect(userB)
      .approve(await guard.getAddress(), ethers.MaxUint256);

    // FIX GC-08 deploy requirement: bond() pays out of the treasury's bonding allocation,
    // so the treasury must approve GuardCoin to pull it.
    await guard.connect(treasury).approve(await guard.getAddress(), ethers.MaxUint256);

    return {
      owner,
      treasury,
      oracle1,
      oracle2,
      userA,
      userB,
      attacker,
      collateral,
      priceFeed,
      guard,
    };
  }

  // Helper: expected GUARD minted for `amountTokens` (18-decimals) of collateral at
  // `priceUsd8dec` (8-decimals) under BASE_COLLATERAL_RATIO / 5% bond discount.
  function expectedGuardAmount(amountTokens, priceUsd8dec) {
    const collateralValue = (amountTokens * priceUsd8dec * 10n ** 18n) / 10n ** 18n / 10n ** 8n;
    const backingValue = (collateralValue * DENOMINATOR) / BASE_COLLATERAL_RATIO;
    const discount = 500n; // BOND_DISCOUNT_BASE at 200% ratio
    return backingValue + (backingValue * discount) / DENOMINATOR;
  }

  // ==========================================================================
  // GC-01 — rebase balanceOf/_update conversion conflict
  // ==========================================================================
  describe("GC-01 — rebase share/token conversion is consistent across balanceOf, transfer, mint, burn", function () {
    it("balances stay internally consistent after a rebase (distributeYield) through a transfer", async function () {
      const { guard, owner, userA, userB, collateral, priceFeed } = await loadFixture(deployFixture);

      const bondAmount = 1n * 10n ** 18n;
      await guard.connect(userA).bond(await collateral.getAddress(), bondAmount);

      const preRebaseBalance = await guard.balanceOf(userA.address);
      expect(preRebaseBalance).to.equal(expectedGuardAmount(bondAmount, 2000n * 10n ** 8n));

      // Rebase: double the index by distributing yield equal to current totalSupply.
      const supplyBefore = await guard.totalSupply();
      await guard.connect(owner).distributeYield(supplyBefore);

      const postRebaseBalance = await guard.balanceOf(userA.address);
      // Index doubled -> display balance should double (within 1 wei rounding).
      expect(postRebaseBalance).to.be.closeTo(preRebaseBalance * 2n, 2n);

      // Now transfer HALF of the rebased (display-token) balance to userB. On the
      // unpatched contract, balanceOf() double-scaled by `index` while _update()
      // ALSO divided by `index`, so this transfer would move a corrupted amount of
      // shares and leave both balances wrong. On the fixed contract the transferred
      // *display* amount must land exactly on the receiver and be deducted exactly
      // from the sender (module rounding dust).
      const transferAmount = postRebaseBalance / 2n;
      await guard.connect(userA).transfer(userB.address, transferAmount);

      const userABalanceAfter = await guard.balanceOf(userA.address);
      const userBBalanceAfter = await guard.balanceOf(userB.address);

      expect(userBBalanceAfter).to.be.closeTo(transferAmount, 2n);
      expect(userABalanceAfter).to.be.closeTo(postRebaseBalance - transferAmount, 2n);

      // Total supply of the two accounts must still sum close to what it was
      // (nothing created/destroyed by a pure transfer).
      expect(userABalanceAfter + userBBalanceAfter).to.be.closeTo(postRebaseBalance, 4n);
    });

    it("requestRedemption burns exactly the requested display-token amount post-rebase", async function () {
      const { guard, owner, userA, collateral } = await loadFixture(deployFixture);

      const bondAmount = 2n * 10n ** 18n;
      await guard.connect(userA).bond(await collateral.getAddress(), bondAmount);

      // Rebase up.
      const supplyBefore = await guard.totalSupply();
      await guard.connect(owner).distributeYield(supplyBefore / 4n);

      const balBefore = await guard.balanceOf(userA.address);
      const burnAmount = balBefore / 3n;

      await guard.connect(userA).requestRedemption(await collateral.getAddress(), burnAmount);

      const balAfter = await guard.balanceOf(userA.address);
      // On the buggy double-conversion, this delta would be wildly off (either far
      // too large or far too small depending on index direction). Fixed contract:
      // delta ~= burnAmount, within rounding dust.
      expect(balBefore - balAfter).to.be.closeTo(burnAmount, 2n);
    });
  });

  // ==========================================================================
  // GC-02 — depositToInsuranceFund does nothing / unrestricted
  // ==========================================================================
  describe("GC-02 — depositToInsuranceFund requires real transfer and authorized caller", function () {
    it("reverts when called by an unauthorized address", async function () {
      const { guard, attacker } = await loadFixture(deployFixture);
      await expect(
        guard.connect(attacker).depositToInsuranceFund(1n)
      ).to.be.revertedWith("GuardCoin: not authorized");
    });

    it("treasury deposit actually moves GUARD tokens and increments insuranceFundBalance by the exact amount", async function () {
      const { guard, treasury } = await loadFixture(deployFixture);

      const depositAmount = 1000n * 10n ** 18n;
      const guardAddr = await guard.getAddress();

      await guard.connect(treasury).approve(guardAddr, depositAmount);

      const treasuryBalBefore = await guard.balanceOf(treasury.address);
      const contractBalBefore = await guard.balanceOf(guardAddr);
      const fundBefore = await guard.insuranceFundBalance();

      await expect(guard.connect(treasury).depositToInsuranceFund(depositAmount))
        .to.emit(guard, "InsuranceFundDeposit")
        .withArgs(treasury.address, depositAmount);

      const treasuryBalAfter = await guard.balanceOf(treasury.address);
      const contractBalAfter = await guard.balanceOf(guardAddr);
      const fundAfter = await guard.insuranceFundBalance();

      // Real token movement (this is what the unpatched version never did).
      expect(treasuryBalBefore - treasuryBalAfter).to.be.closeTo(depositAmount, 2n);
      expect(contractBalAfter - contractBalBefore).to.be.closeTo(depositAmount, 2n);
      expect(fundAfter - fundBefore).to.equal(depositAmount);
    });

    it("reverts if the caller has not approved GuardCoin to pull the tokens", async function () {
      const { guard, treasury } = await loadFixture(deployFixture);
      // Revoke the fixture's bonding approval so there is no allowance at all.
      await guard.connect(treasury).approve(await guard.getAddress(), 0n);
      await expect(guard.connect(treasury).depositToInsuranceFund(1n)).to.be.reverted;
    });
  });

  // ==========================================================================
  // GC-03 — insurance payouts must use a settled reward-per-share accumulator,
  // not a retroactive replay against current balance.
  // ==========================================================================
  describe("GC-03 — insurance payout accumulator cannot be retroactively claimed by new buyers", function () {
    it("a holder who buys in AFTER a payout round accrues nothing for that round", async function () {
      const { guard, owner, treasury, userA, userB } = await loadFixture(deployFixture);
      const guardAddr = await guard.getAddress();

      // userA already holds tokens (transferred from treasury) BEFORE the payout.
      const holdAmount = 10_000n * 10n ** 18n;
      await guard.connect(treasury).transfer(userA.address, holdAmount);

      const payoutAmount = 300_000n * 10n ** 18n; // within 20% of insurance fund (max = 400,000)
      await guard.connect(owner).distributeInsurancePayout(payoutAmount, "test crash");

      // userA held shares during the payout -> should have pending rewards.
      const pendingA = await guard.pendingRewards(userA.address);
      expect(pendingA).to.be.gt(0n);

      // userB buys in AFTER the payout round already happened.
      await guard.connect(treasury).transfer(userB.address, holdAmount);
      const pendingB = await guard.pendingRewards(userB.address);
      expect(pendingB).to.equal(0n);
    });

    it("claimPayouts pays exactly the settled amount, zeroes it, and cannot be claimed twice", async function () {
      const { guard, owner, treasury, userA } = await loadFixture(deployFixture);
      const guardAddr = await guard.getAddress();

      const holdAmount = 10_000n * 10n ** 18n;
      await guard.connect(treasury).transfer(userA.address, holdAmount);

      const payoutAmount = 300_000n * 10n ** 18n;
      await guard.connect(owner).distributeInsurancePayout(payoutAmount, "test crash 2");

      const pending = await guard.pendingRewards(userA.address);
      expect(pending).to.be.gt(0n);

      // treasury must fund the claim (claimPayouts pulls from treasury).
      await guard.connect(treasury).approve(guardAddr, ethers.MaxUint256);

      const balBefore = await guard.balanceOf(userA.address);
      await expect(guard.connect(userA).claimPayouts())
        .to.emit(guard, "PayoutClaimed")
        .withArgs(userA.address, pending);
      const balAfter = await guard.balanceOf(userA.address);

      expect(balAfter - balBefore).to.be.closeTo(pending, 2n);
      expect(await guard.pendingRewards(userA.address)).to.equal(0n);

      // Second claim with nothing pending must revert.
      await expect(guard.connect(userA).claimPayouts()).to.be.revertedWith(
        "No payouts to claim"
      );
    });

    it("settling on transfer preserves a seller's already-earned rewards even after their shares drop to zero", async function () {
      const { guard, owner, treasury, userA, userB } = await loadFixture(deployFixture);

      const holdAmount = 10_000n * 10n ** 18n;
      await guard.connect(treasury).transfer(userA.address, holdAmount);

      await guard.connect(owner).distributeInsurancePayout(200_000n * 10n ** 18n, "round 1");

      const pendingBeforeSell = await guard.pendingRewards(userA.address);
      expect(pendingBeforeSell).to.be.gt(0n);

      // userA sells (transfers away) their entire GUARD balance.
      const balA = await guard.balanceOf(userA.address);
      await guard.connect(userA).transfer(userB.address, balA);

      // Rewards earned before the sale must still be claimable afterward.
      const pendingAfterSell = await guard.pendingRewards(userA.address);
      expect(pendingAfterSell).to.equal(pendingBeforeSell);
    });
  });

  // ==========================================================================
  // GC-04 — raw `.call` with no return-value checks replaced by SafeERC20
  // ==========================================================================
  describe("GC-04 — token transfers use SafeERC20 and revert loudly on a false return", function () {
    it("bond() reverts (does not silently succeed) when the collateral token returns false from transferFrom", async function () {
      const { guard, owner, userA } = await loadFixture(deployFixture);

      const GuardFalseReturnERC20 = await ethers.getContractFactory("GuardFalseReturnERC20");
      const badToken = await GuardFalseReturnERC20.deploy();
      await badToken.waitForDeployment();

      const GuardMockAggregatorV3 = await ethers.getContractFactory("GuardMockAggregatorV3");
      const feed = await GuardMockAggregatorV3.deploy(8, 2000n * 10n ** 8n);
      await feed.waitForDeployment();

      await guard
        .connect(owner)
        .addCollateralAsset(await badToken.getAddress(), 10000, await feed.getAddress());

      await badToken.transfer(userA.address, 100n * 10n ** 18n);
      await badToken.connect(userA).approve(await guard.getAddress(), ethers.MaxUint256);

      // Old raw `.call` ignored the `false` return and would have minted GUARD for
      // free with zero real collateral moved. SafeERC20 must revert instead.
      await expect(
        guard.connect(userA).bond(await badToken.getAddress(), 1n * 10n ** 18n)
      ).to.be.reverted;
    });

    it("happy-path collateral transfer (well-behaved ERC20) still succeeds via safeTransferFrom", async function () {
      const { guard, userA, collateral } = await loadFixture(deployFixture);
      await expect(
        guard.connect(userA).bond(await collateral.getAddress(), 1n * 10n ** 18n)
      ).to.not.be.reverted;
    });
  });

  // ==========================================================================
  // GC-05 — fake 1:1 collateral valuation replaced by real oracle pricing
  // ==========================================================================
  describe("GC-05 — collateral is valued via Chainlink-compatible oracle with staleness checks", function () {
    it("computes GUARD minted using the real oracle price, not a fake 1:1 passthrough", async function () {
      const { guard, userA, collateral } = await loadFixture(deployFixture);

      const bondAmount = 3n * 10n ** 18n;
      const expected = expectedGuardAmount(bondAmount, 2000n * 10n ** 8n);

      const tx = await guard.connect(userA).bond(await collateral.getAddress(), bondAmount);
      const receipt = await tx.wait();
      const bondedEvent = receipt.logs
        .map((l) => {
          try {
            return guard.interface.parseLog(l);
          } catch {
            return null;
          }
        })
        .find((e) => e && e.name === "Bonded");

      expect(bondedEvent.args.guardAmount).to.equal(expected);
      // A fake 1:1 valuation would have produced collateralValue == bondAmount
      // (3e18), not 3 * $2000 = 6000e18 — assert it's clearly oracle-priced.
      expect(bondedEvent.args.collateralValue).to.equal(3n * 2000n * 10n ** 18n);
    });

    it("reverts with a stale price when the feed hasn't updated within the staleness window", async function () {
      const { guard, userA, collateral, priceFeed } = await loadFixture(deployFixture);

      await time.increase(3600 + 1); // priceStalenessThreshold default is 1 hour

      await expect(
        guard.connect(userA).bond(await collateral.getAddress(), 1n * 10n ** 18n)
      ).to.be.revertedWith("Stale price");
    });

    it("reverts on a non-positive oracle answer", async function () {
      const { guard, userA, collateral, priceFeed } = await loadFixture(deployFixture);
      await priceFeed.setAnswer(0n);
      await expect(
        guard.connect(userA).bond(await collateral.getAddress(), 1n * 10n ** 18n)
      ).to.be.revertedWith("Invalid price");
    });

    it("addCollateralAsset requires a non-zero price feed argument (new required param)", async function () {
      const { guard, owner, collateral } = await loadFixture(deployFixture);
      const GuardCollateralMockERC20 = await ethers.getContractFactory("GuardCollateralMockERC20");
      const otherToken = await GuardCollateralMockERC20.deploy("Other", "OTH", 18);
      await otherToken.waitForDeployment();

      await expect(
        guard.connect(owner).addCollateralAsset(await otherToken.getAddress(), 5000, ethers.ZeroAddress)
      ).to.be.revertedWith("Zero price feed");
    });
  });

  // ==========================================================================
  // GC-06 — single-oracle circuit breaker replaced by multi-signer threshold +
  // timelocked owner override backstop
  // ==========================================================================
  describe("GC-06 — circuit breaker requires multi-oracle agreement, with a timelocked override backstop", function () {
    it("reverts when a non-oracle address submits a price", async function () {
      const { guard, attacker } = await loadFixture(deployFixture);
      await expect(
        guard.connect(attacker).checkCircuitBreaker(1n)
      ).to.be.revertedWith("GuardCoin: not oracle");
    });

    it("a single oracle vote does NOT trip the breaker once the threshold is raised above 1", async function () {
      const { guard, owner, oracle1, oracle2 } = await loadFixture(deployFixture);

      await guard.connect(owner).addOracle(oracle2.address);
      await guard.connect(owner).setOracleThreshold(2);

      const crashPrice = 4n * 10n ** 17n; // 0.4e18, a 60% drop from 1e18
      await guard.connect(oracle1).checkCircuitBreaker(crashPrice);

      expect(await guard.circuitBreakerActive()).to.equal(false);
    });

    it("circuit breaker trips once `oracleThreshold` distinct oracles agree within the vote window", async function () {
      const { guard, owner, oracle1, oracle2 } = await loadFixture(deployFixture);

      await guard.connect(owner).addOracle(oracle2.address);
      await guard.connect(owner).setOracleThreshold(2);

      const crashPrice = 4n * 10n ** 17n;
      await guard.connect(oracle1).checkCircuitBreaker(crashPrice);
      expect(await guard.circuitBreakerActive()).to.equal(false);

      await guard.connect(oracle2).checkCircuitBreaker(crashPrice);
      expect(await guard.circuitBreakerActive()).to.equal(true);
      expect(await guard.currentCollateralRatio()).to.equal(30000n);
    });

    it("an oracle cannot vote twice in the same round to fake consensus", async function () {
      const { guard, owner, oracle1, oracle2 } = await loadFixture(deployFixture);
      await guard.connect(owner).addOracle(oracle2.address);
      await guard.connect(owner).setOracleThreshold(2);

      const crashPrice = 4n * 10n ** 17n;
      await guard.connect(oracle1).checkCircuitBreaker(crashPrice);
      await expect(
        guard.connect(oracle1).checkCircuitBreaker(crashPrice)
      ).to.be.revertedWith("Already voted this round");
    });

    it("owner emergency override is timelocked: cannot execute before OVERRIDE_TIMELOCK elapses", async function () {
      const { guard, owner } = await loadFixture(deployFixture);

      await guard.connect(owner).proposeCircuitBreakerOverride(true);
      await expect(guard.connect(owner).executeCircuitBreakerOverride()).to.be.revertedWith(
        "Timelock active"
      );

      await time.increase(2 * 24 * 3600 + 1);
      await expect(guard.connect(owner).executeCircuitBreakerOverride())
        .to.emit(guard, "CircuitBreakerOverrideExecuted")
        .withArgs(true);
      expect(await guard.circuitBreakerActive()).to.equal(true);
    });
  });

  // ==========================================================================
  // GC-07 — collateral array never shrinks (now swap-and-pop)
  // ==========================================================================
  describe("GC-07 — removeCollateralAsset shrinks the array via swap-and-pop", function () {
    it("array length decreases and the removed asset is no longer valid collateral", async function () {
      const { guard, owner, collateral } = await loadFixture(deployFixture);

      const GuardCollateralMockERC20 = await ethers.getContractFactory("GuardCollateralMockERC20");
      const GuardMockAggregatorV3 = await ethers.getContractFactory("GuardMockAggregatorV3");

      const tokenB = await GuardCollateralMockERC20.deploy("B", "B", 18);
      await tokenB.waitForDeployment();
      const feedB = await GuardMockAggregatorV3.deploy(8, 1000n * 10n ** 8n);
      await feedB.waitForDeployment();
      await guard.connect(owner).addCollateralAsset(await tokenB.getAddress(), 5000, await feedB.getAddress());

      const tokenC = await GuardCollateralMockERC20.deploy("C", "C", 18);
      await tokenC.waitForDeployment();
      const feedC = await GuardMockAggregatorV3.deploy(8, 1n * 10n ** 8n);
      await feedC.waitForDeployment();
      await guard.connect(owner).addCollateralAsset(await tokenC.getAddress(), 5000, await feedC.getAddress());

      // Now 3 assets registered: collateral(0), tokenB(1), tokenC(2).
      expect(await guard.collateralAssets(0)).to.exist;
      const lenBefore = await getCollateralArrayLength(guard);
      expect(lenBefore).to.equal(3);

      // Remove the middle one (index 1, tokenB). Swap-and-pop moves tokenC into
      // slot 1 and shrinks the array to length 2 (unpatched version would keep
      // length 3 forever with a permanently "soft-deleted" entry).
      await guard.connect(owner).removeCollateralAsset(1);

      const lenAfter = await getCollateralArrayLength(guard);
      expect(lenAfter).to.equal(2);

      // tokenB is no longer valid collateral for bonding.
      await tokenB.mint(owner.address, 10n * 10n ** 18n);
      await tokenB.approve(await guard.getAddress(), ethers.MaxUint256);
      await expect(
        guard.connect(owner).bond(await tokenB.getAddress(), 1n * 10n ** 18n)
      ).to.be.revertedWith("Invalid collateral");

      // tokenC (swapped into slot 1) is still valid and now resolves at index 1.
      const movedAsset = await guard.collateralAssets(1);
      expect(movedAsset.token).to.equal(await tokenC.getAddress());
    });

    async function getCollateralArrayLength(guard) {
      let i = 0;
      // Cheap linear probe since there's no explicit length getter; the public
      // array getter reverts once out of bounds.
      // eslint-disable-next-line no-constant-condition
      while (true) {
        try {
          await guard.collateralAssets(i);
          i++;
        } catch {
          break;
        }
      }
      return i;
    }
  });

  // ==========================================================================
  // Happy path — normal usage still works end to end
  // ==========================================================================
  describe("Happy path — bond, transfer, redeem, yield, insurance payout", function () {
    it("full lifecycle: bond -> transfer -> requestRedemption -> wait lock -> claimRedemption", async function () {
      const { guard, userA, userB, collateral } = await loadFixture(deployFixture);

      const bondAmount = 5n * 10n ** 18n;
      await guard.connect(userA).bond(await collateral.getAddress(), bondAmount);
      const guardBal = await guard.balanceOf(userA.address);
      expect(guardBal).to.be.gt(0n);

      // Transfer works normally.
      const sendAmount = guardBal / 5n;
      await guard.connect(userA).transfer(userB.address, sendAmount);
      expect(await guard.balanceOf(userB.address)).to.be.closeTo(sendAmount, 2n);

      // Request + claim redemption after the 14-day lock.
      const redeemAmount = await guard.balanceOf(userA.address);
      const collateralBefore = await collateral.balanceOf(userA.address);

      await guard.connect(userA).requestRedemption(await collateral.getAddress(), redeemAmount);

      await expect(guard.connect(userA).claimRedemption(0)).to.be.revertedWith(
        "Lock period active"
      );

      await time.increase(14 * 24 * 3600 + 1);
      await guard.connect(userA).claimRedemption(0);

      const collateralAfter = await collateral.balanceOf(userA.address);
      expect(collateralAfter).to.be.gt(collateralBefore);
      expect(await guard.balanceOf(userA.address)).to.equal(0n);
    });

    it("distributeYield increases every holder's display balance proportionally without breaking totalSupply accounting", async function () {
      const { guard, owner, userA, userB, collateral } = await loadFixture(deployFixture);

      await guard.connect(userA).bond(await collateral.getAddress(), 1n * 10n ** 18n);
      await guard.connect(userB).bond(await collateral.getAddress(), 1n * 10n ** 18n);

      const supplyBefore = await guard.totalSupply();
      const yieldAmount = supplyBefore / 10n; // 10% yield
      await guard.connect(owner).distributeYield(yieldAmount);

      const supplyAfter = await guard.totalSupply();
      expect(supplyAfter).to.be.closeTo(supplyBefore + yieldAmount, 4n);
    });

    it("insurance payout end to end: distribute -> settle -> claim, treasury funds the payout", async function () {
      const { guard, owner, treasury, userA } = await loadFixture(deployFixture);
      const guardAddr = await guard.getAddress();

      await guard.connect(treasury).transfer(userA.address, 50_000n * 10n ** 18n);
      await guard.connect(treasury).approve(guardAddr, ethers.MaxUint256);

      await guard.connect(owner).distributeInsurancePayout(300_000n * 10n ** 18n, "routine payout");

      const pending = await guard.pendingRewards(userA.address);
      expect(pending).to.be.gt(0n);

      const balBefore = await guard.balanceOf(userA.address);
      await guard.connect(userA).claimPayouts();
      const balAfter = await guard.balanceOf(userA.address);

      expect(balAfter - balBefore).to.be.closeTo(pending, 2n);
    });
  });

  // ==========================================================================
  // Invariants
  // ==========================================================================
  describe("Invariants", function () {
    it("sum of individual balances tracks totalSupply within rounding dust across bonds/transfers/rebases", async function () {
      const { guard, owner, userA, userB, collateral } = await loadFixture(deployFixture);

      await guard.connect(userA).bond(await collateral.getAddress(), 2n * 10n ** 18n);
      await guard.connect(userB).bond(await collateral.getAddress(), 3n * 10n ** 18n);

      await guard.connect(owner).distributeYield((await guard.totalSupply()) / 20n);
      await guard.connect(userA).transfer(userB.address, (await guard.balanceOf(userA.address)) / 3n);
      await guard.connect(owner).distributeYield((await guard.totalSupply()) / 20n);

      const balA = await guard.balanceOf(userA.address);
      const balB = await guard.balanceOf(userB.address);
      const treasuryBal = await guard.balanceOf(await (await ethers.getSigners())[1].getAddress());
      const contractBal = await guard.balanceOf(await guard.getAddress());
      const total = await guard.totalSupply();

      expect(balA + balB + treasuryBal + contractBal).to.be.closeTo(total, 10n);
    });

    it("reward-per-share accumulator never decreases", async function () {
      const { guard, owner, treasury, userA } = await loadFixture(deployFixture);
      await guard.connect(treasury).transfer(userA.address, 10_000n * 10n ** 18n);

      const before = await guard.rewardPerShareStored();
      await guard.connect(owner).distributeInsurancePayout(100_000n * 10n ** 18n, "r1");
      const mid = await guard.rewardPerShareStored();
      expect(mid).to.be.gte(before);

      await guard.connect(owner).distributeInsurancePayout(100_000n * 10n ** 18n, "r2");
      const after = await guard.rewardPerShareStored();
      expect(after).to.be.gte(mid);
    });

    it("nobody can claim insurance payouts twice for the same accrued amount", async function () {
      const { guard, owner, treasury, userA } = await loadFixture(deployFixture);
      const guardAddr = await guard.getAddress();

      await guard.connect(treasury).transfer(userA.address, 10_000n * 10n ** 18n);
      await guard.connect(treasury).approve(guardAddr, ethers.MaxUint256);
      await guard.connect(owner).distributeInsurancePayout(100_000n * 10n ** 18n, "r1");

      await guard.connect(userA).claimPayouts();
      const balAfterFirstClaim = await guard.balanceOf(userA.address);

      await expect(guard.connect(userA).claimPayouts()).to.be.revertedWith(
        "No payouts to claim"
      );
      expect(await guard.balanceOf(userA.address)).to.equal(balAfterFirstClaim);
    });

    it("GC-08: totalSupply never exceeds MAX_SUPPLY — bond() pays from the treasury allocation, no post-genesis mint", async function () {
      const { guard, collateral, userA, userB, treasury } = await loadFixture(deployFixture);
      const MAX = await guard.MAX_SUPPLY();
      expect(await guard.totalSupply()).to.equal(MAX);
      const tBefore = await guard.balanceOf(treasury.address);
      for (let i = 0; i < 5; i++) {
        await guard.connect(userA).bond(await collateral.getAddress(), 10n * 10n ** 18n);
        await guard.connect(userB).bond(await collateral.getAddress(), 7n * 10n ** 18n);
        expect(await guard.totalSupply()).to.be.lte(MAX);
      }
      const received = (await guard.balanceOf(userA.address)) + (await guard.balanceOf(userB.address));
      expect(received).to.be.gt(0n);
      expect(tBefore - (await guard.balanceOf(treasury.address))).to.be.closeTo(received, 10n);
    });

    it("GC-08: bond() reverts once the treasury bonding allowance is revoked (cannot fall back to minting)", async function () {
      const { guard, collateral, userA, treasury } = await loadFixture(deployFixture);
      await guard.connect(treasury).approve(await guard.getAddress(), 0n);
      const supply = await guard.totalSupply();
      await expect(guard.connect(userA).bond(await collateral.getAddress(), 1n * 10n ** 18n)).to.be.reverted;
      expect(await guard.totalSupply()).to.equal(supply);
    });
  });
});
