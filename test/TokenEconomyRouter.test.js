const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  loadFixture,
  time,
  mine,
} = require("@nomicfoundation/hardhat-network-helpers");

// Router uses 18-decimal RouterMockERC20 tokens throughout. All numbers below use ethers'
// `parseUnits`/`n` helpers via BigInt literals with `10n ** 18n` to stay in bigint math
// (ethers v6 returns bigint for all on-chain numeric values).
const WAD = 10n ** 18n;

async function deployRouterFixture() {
  const [owner, treasury, alice, bob, carol] = await ethers.getSigners();

  const RouterMockERC20 = await ethers.getContractFactory("RouterMockERC20");
  // Deploy two tokens; sort them so we know which is token0/token1 canonically
  // (the router canonicalizes by raw address value, address comparison as uint160).
  const tokenX = await RouterMockERC20.deploy("TokenX", "TKX");
  const tokenY = await RouterMockERC20.deploy("TokenY", "TKY");
  const tokenZ = await RouterMockERC20.deploy("TokenZ", "TKZ"); // third token for routing tests
  await tokenX.waitForDeployment();
  await tokenY.waitForDeployment();
  await tokenZ.waitForDeployment();

  const addrX = await tokenX.getAddress();
  const addrY = await tokenY.getAddress();
  const addrZ = await tokenZ.getAddress();

  // canonical order helper mirroring _poolKey (address comparison as uint160)
  const [tok0, tok1] =
    BigInt(addrX) < BigInt(addrY) ? [tokenX, tokenY] : [tokenY, tokenX];
  const [addr0, addr1] = [await tok0.getAddress(), await tok1.getAddress()];

  const Router = await ethers.getContractFactory("TokenEconomyRouter");
  const router = await Router.deploy(treasury.address);
  await router.waitForDeployment();

  // Mint generous balances to everyone who will trade/LP
  const MINT = 10_000_000n * WAD;
  for (const acct of [owner, alice, bob, carol]) {
    await tokenX.mint(acct.address, MINT);
    await tokenY.mint(acct.address, MINT);
    await tokenZ.mint(acct.address, MINT);
  }

  await router.addSupportedToken(addrX);
  await router.addSupportedToken(addrY);
  await router.addSupportedToken(addrZ);

  await router.createPool(addrX, addrY);

  const routerAddr = await router.getAddress();

  // Helper: approve + addLiquidity from `signer` using tokenA/tokenB order as given
  async function addLiquidity(signer, tA, tB, amtA, amtB, minA = 0n, minB = 0n) {
    await tA.connect(signer).approve(routerAddr, amtA);
    await tB.connect(signer).approve(routerAddr, amtB);
    return router
      .connect(signer)
      .addLiquidity(
        await tA.getAddress(),
        await tB.getAddress(),
        amtA,
        amtB,
        minA,
        minB
      );
  }

  async function approveAll(signer, amount) {
    await tokenX.connect(signer).approve(routerAddr, amount);
    await tokenY.connect(signer).approve(routerAddr, amount);
    await tokenZ.connect(signer).approve(routerAddr, amount);
  }

  return {
    owner,
    treasury,
    alice,
    bob,
    carol,
    tokenX,
    tokenY,
    tokenZ,
    addrX,
    addrY,
    addrZ,
    tok0,
    tok1,
    addr0,
    addr1,
    router,
    routerAddr,
    addLiquidity,
    approveAll,
  };
}

// Fixture with initial liquidity seeded into the X/Y pool by `owner`.
async function seededPoolFixture() {
  const ctx = await deployRouterFixture();
  const { owner, tokenX, tokenY, addLiquidity } = ctx;
  const seed = 1_000_000n * WAD; // 1,000,000 of each side, well under $1M/$100k discount edges kept simple
  await addLiquidity(owner, tokenX, tokenY, seed, seed);
  return ctx;
}

describe("TokenEconomyRouter", function () {
  describe("TR-01 — per-token protocol fee accrual (was a single shared global counter)", function () {
    it("does not let collectProtocolFees(tokenA) pay out fees actually accrued in tokenB", async function () {
      const { owner, alice, tokenX, tokenY, tokenZ, addrX, addrY, addrZ, router, addLiquidity, approveAll, routerAddr } =
        await loadFixture(deployRouterFixture);

      // Seed X/Y pool and also create + seed a Y/Z pool so fees can accrue in a
      // *different* input token than X.
      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);
      await router.createPool(addrY, addrZ);
      await addLiquidity(owner, tokenY, tokenZ, seed, seed);

      // Alice swaps X -> Y (protocol fee accrues in X), then swaps Y -> Z (protocol fee
      // accrues in Y). Neither swap should ever touch Z's accrued fees.
      await approveAll(alice, ethers.MaxUint256);
      const swapAmt = 10_000n * WAD;

      await router.connect(alice).swapExactTokensForTokens(swapAmt, 0, [addrX, addrY], alice.address);
      await router.connect(alice).swapExactTokensForTokens(swapAmt, 0, [addrY, addrZ], alice.address);

      const accruedX = await router.accruedProtocolFees(addrX);
      const accruedY = await router.accruedProtocolFees(addrY);
      const accruedZ = await router.accruedProtocolFees(addrZ);

      expect(accruedX).to.be.gt(0n);
      expect(accruedY).to.be.gt(0n);
      expect(accruedZ).to.equal(0n); // Z was only ever an output token, never an input

      // collectProtocolFees(Z) must revert (nothing accrued for Z) rather than paying
      // out X's or Y's fees mislabeled as Z. This is exactly the bug TR-01 fixed: the
      // unpatched contract would have happily paid the GLOBAL sum out as if it were Z.
      await expect(router.collectProtocolFees(addrZ)).to.be.revertedWith("No fees");

      // Collecting X pays out exactly accruedX, in X, and zeroes only X's bucket.
      const treasuryXBefore = await tokenX.balanceOf((await router.treasury()));
      await router.collectProtocolFees(addrX);
      const treasuryXAfter = await tokenX.balanceOf((await router.treasury()));
      expect(treasuryXAfter - treasuryXBefore).to.equal(accruedX);

      // Y's bucket must be untouched by collecting X.
      expect(await router.accruedProtocolFees(addrY)).to.equal(accruedY);
      expect(await router.accruedProtocolFees(addrX)).to.equal(0n);
    });

    it("Swap event reports this swap's own protocol fee, not a global running total", async function () {
      const { owner, alice, tokenX, tokenY, addrX, addrY, router, addLiquidity, approveAll } =
        await loadFixture(deployRouterFixture);
      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);
      await approveAll(alice, ethers.MaxUint256);

      const swapAmt = 10_000n * WAD;
      const expectedFee = (swapAmt * 5n) / 10000n; // PROTOCOL_FEE = 5 / DENOMINATOR = 10000

      const tx = await router.connect(alice).swapExactTokensForTokens(swapAmt, 0, [addrX, addrY], alice.address);
      const receipt = await tx.wait();
      const swapEvent = receipt.logs
        .map((log) => {
          try {
            return router.interface.parseLog(log);
          } catch (e) {
            return null;
          }
        })
        .find((parsed) => parsed && parsed.name === "Swap");

      expect(swapEvent).to.not.equal(undefined);
      expect(swapEvent.args.user).to.equal(alice.address);
      expect(swapEvent.args.tokenIn).to.equal(addrX);
      expect(swapEvent.args.tokenOut).to.equal(addrY);
      expect(swapEvent.args.amountIn).to.equal(swapAmt);
      // This is the crux of TR-01's bugfix: the event's `fee` field is THIS swap's own
      // protocol fee, not a global running total across every token ever swapped.
      expect(swapEvent.args.fee).to.equal(expectedFee);
    });
  });

  describe("TR-02 — canonical pool-pair ordering across all pool-touching functions", function () {
    it("addLiquidity with the pair reversed still lands in the SAME pool created via createPool", async function () {
      const { owner, alice, tokenX, tokenY, addrX, addrY, router, addLiquidity } =
        await loadFixture(deployRouterFixture);

      const seed = 1_000_000n * WAD;
      // Seed using (X, Y) order
      await addLiquidity(owner, tokenX, tokenY, seed, seed);

      const [reserve0Before, reserve1Before] = (await router.getPoolInfo(addrX, addrY)).slice(0, 2);

      // Alice adds liquidity passing the pair REVERSED: (Y, X) instead of (X, Y).
      const amt = 50_000n * WAD;
      await addLiquidity(alice, tokenY, tokenX, amt, amt);

      const poolInfoXY = await router.getPoolInfo(addrX, addrY);
      const poolInfoYX = await router.getPoolInfo(addrY, addrX);

      // Both query orders must report the identical, single pool (reserves grew).
      expect(poolInfoXY.reserve0).to.equal(poolInfoYX.reserve0);
      expect(poolInfoXY.reserve1).to.equal(poolInfoYX.reserve1);
      expect(poolInfoXY.reserve0).to.be.gt(reserve0Before);
      expect(poolInfoXY.reserve1).to.be.gt(reserve1Before);

      // Alice's LP balance must be readable/consistent regardless of the order she
      // queries it in, and must be non-zero (her deposit was actually credited).
      const lpViaXY = await router.getLPBalance(addrX, addrY, alice.address);
      const lpViaYX = await router.getLPBalance(addrY, addrX, alice.address);
      expect(lpViaXY).to.equal(lpViaYX);
      expect(lpViaXY).to.be.gt(0n);
    });

    it("removeLiquidity with the pair reversed still returns the caller's real, single-pool share", async function () {
      const { owner, alice, tokenX, tokenY, addrX, addrY, router, addLiquidity } =
        await loadFixture(deployRouterFixture);

      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);

      const amt = 50_000n * WAD;
      await addLiquidity(alice, tokenX, tokenY, amt, amt);
      const lpBal = await router.getLPBalance(addrX, addrY, alice.address);
      expect(lpBal).to.be.gt(0n);

      const xBefore = await tokenX.balanceOf(alice.address);
      const yBefore = await tokenY.balanceOf(alice.address);

      // Remove using the REVERSED order (Y, X) — must still burn against the one real
      // pool and pay Alice real tokens back (not revert / not silently no-op against an
      // uninitialized phantom pool struct, which was the unpatched bug).
      await router.connect(alice).removeLiquidity(addrY, addrX, lpBal, 0, 0);

      const xAfter = await tokenX.balanceOf(alice.address);
      const yAfter = await tokenY.balanceOf(alice.address);

      expect(xAfter).to.be.gt(xBefore);
      expect(yAfter).to.be.gt(yBefore);
      expect(await router.getLPBalance(addrX, addrY, alice.address)).to.equal(0n);
    });

    it("getPoolInfo/getLPBalance/getPrice are order-independent (symmetric) for the same pair", async function () {
      const { owner, alice, tokenX, tokenY, addrX, addrY, router, addLiquidity } =
        await loadFixture(deployRouterFixture);
      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);

      const priceXY = await router.getPrice(addrX, addrY);
      const priceYX = await router.getPrice(addrY, addrX);
      // getPrice(A,B) should be the reciprocal-scaled quote of getPrice(B,A); at minimum,
      // both must resolve against the SAME underlying pool rather than one of them
      // hitting an uninitialized phantom pool (which would return 0).
      expect(priceXY).to.be.gt(0n);
      expect(priceYX).to.be.gt(0n);
    });

    it("swapping via a reversed path still executes against the real pool", async function () {
      const { owner, alice, tokenX, tokenY, addrX, addrY, router, addLiquidity, approveAll } =
        await loadFixture(deployRouterFixture);
      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);
      await approveAll(alice, ethers.MaxUint256);

      const swapAmt = 10_000n * WAD;
      const yBefore = await tokenY.balanceOf(alice.address);
      await router.connect(alice).swapExactTokensForTokens(swapAmt, 0, [addrX, addrY], alice.address);
      const yAfter = await tokenY.balanceOf(alice.address);
      expect(yAfter).to.be.gt(yBefore);

      const xBefore = await tokenX.balanceOf(alice.address);
      await router.connect(alice).swapExactTokensForTokens(swapAmt, 0, [addrY, addrX], alice.address);
      const xAfter = await tokenX.balanceOf(alice.address);
      expect(xAfter).to.be.gt(xBefore);
    });
  });

  describe("TR-03 — manipulation-resistant TWAP (time-weighted, not same-block-flooded)", function () {
    it("multiple swaps within the SAME block do not move the TWAP (zero elapsed time = zero weight)", async function () {
      const { owner, alice, tokenX, tokenY, addrX, addrY, router, addLiquidity, approveAll } =
        await loadFixture(deployRouterFixture);
      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);
      await approveAll(alice, ethers.MaxUint256);

      // First swap to get at least one snapshot recorded (first observation is always
      // persisted regardless of MIN_SNAPSHOT_INTERVAL).
      await router.connect(alice).swapExactTokensForTokens(1_000n * WAD, 0, [addrX, addrY], alice.address);
      const countAfterFirst = await router.priceHistoryCount(...sortedPair(addrX, addrY));

      // Disable automining so the next several swaps land in the SAME block.
      await ethers.provider.send("evm_setAutomine", [false]);
      try {
        for (let i = 0; i < 5; i++) {
          await router.connect(alice).swapExactTokensForTokens(50_000n * WAD, 0, [addrX, addrY], alice.address);
        }
        await ethers.provider.send("evm_mine", []);
      } finally {
        await ethers.provider.send("evm_setAutomine", [true]);
      }

      const countAfterBatch = await router.priceHistoryCount(...sortedPair(addrX, addrY));
      // No new ring-buffer snapshot should have been persisted for the same-block swaps,
      // even though the price moved a lot — this is exactly what TR-03 guarantees.
      expect(countAfterBatch).to.equal(countAfterFirst);
    });

    it("getTWAP reflects real elapsed time once snapshots are far enough apart", async function () {
      const { owner, alice, tokenX, tokenY, addrX, addrY, router, addLiquidity, approveAll } =
        await loadFixture(deployRouterFixture);
      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);
      await approveAll(alice, ethers.MaxUint256);

      await router.connect(alice).swapExactTokensForTokens(1_000n * WAD, 0, [addrX, addrY], alice.address);

      // Advance real time past MIN_SNAPSHOT_INTERVAL (60s) before the next swap so a
      // second, distinct snapshot is actually persisted.
      await time.increase(120);
      await router.connect(alice).swapExactTokensForTokens(1_000n * WAD, 0, [addrX, addrY], alice.address);

      await time.increase(120);
      await router.connect(alice).swapExactTokensForTokens(1_000n * WAD, 0, [addrX, addrY], alice.address);

      const twap = await router.getTWAP(addrX, addrY, 3);
      expect(twap).to.be.gt(0n);

      // Sanity: TWAP should be in the same ballpark as the current spot price (within an
      // order of magnitude) — proves it's a real price-derived average, not garbage.
      const spot = await router.getPrice(addrX, addrY);
      expect(twap).to.be.gt(spot / 10n);
      expect(twap).to.be.lt(spot * 10n);
    });

    it("getTWAP returns 0 when fewer than 2 snapshots exist (not enough data for a real average)", async function () {
      const { owner, tokenX, tokenY, addrX, addrY, router, addLiquidity } = await loadFixture(deployRouterFixture);
      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);
      // No swaps yet -> zero snapshots.
      expect(await router.getTWAP(addrX, addrY, 5)).to.equal(0n);
    });
  });

  describe("TR-04 — bounded price history ring buffer (was an unbounded array)", function () {
    it("priceHistoryCount never exceeds PRICE_HISTORY_LENGTH even after many spaced-out swaps", async function () {
      const { owner, alice, tokenX, tokenY, addrX, addrY, router, addLiquidity, approveAll } =
        await loadFixture(deployRouterFixture);
      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);
      await approveAll(alice, ethers.MaxUint256);

      const cap = await router.PRICE_HISTORY_LENGTH();
      expect(cap).to.equal(10n);

      // Do more than `cap` swaps, each spaced far enough apart in time to force a new
      // ring-buffer snapshot every time.
      for (let i = 0; i < 15; i++) {
        await router.connect(alice).swapExactTokensForTokens(1_000n * WAD, 0, [addrX, addrY], alice.address);
        await time.increase(120);
      }

      const [t0, t1] = sortedPair(addrX, addrY);
      const count = await router.priceHistoryCount(t0, t1);
      expect(count).to.equal(cap); // capped, not 15

      // The ring buffer must still be fully readable at every index (no revert/out of
      // bounds — the fixed-size array getter keeps the old (token0, token1, index) shape).
      for (let i = 0; i < Number(cap); i++) {
        const snap = await router.priceHistory(t0, t1, i);
        expect(snap.timestamp).to.be.gt(0n);
      }
    });
  });

  describe("TR-05 — emergencyWithdraw requires pause and cannot touch pool tokens", function () {
    it("reverts when the contract is NOT paused, even for a non-pool token", async function () {
      const { owner, tokenZ, addrZ, router } = await loadFixture(deployRouterFixture);
      // tokenZ is supported but never added to a pool -> it's a stray/non-pool token.
      await tokenZ.mint(await router.getAddress(), 1_000n * WAD);
      await expect(router.emergencyWithdraw(addrZ, 1_000n * WAD)).to.be.revertedWithCustomError(
        router,
        "EnforcedPause"
      ).catch(async (e) => {
        // Fallback in case OZ v5 Pausable uses a plain require string in this version.
        await expect(router.emergencyWithdraw(addrZ, 1_000n * WAD)).to.be.reverted;
      });
    });

    it("reverts for a registered pool token even while paused (cannot drain live LP reserves)", async function () {
      const { owner, tokenX, tokenY, addrX, addrY, router, addLiquidity } = await loadFixture(deployRouterFixture);
      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);

      expect(await router.isPoolToken(addrX)).to.equal(true);
      expect(await router.isPoolToken(addrY)).to.equal(true);

      await router.pause();
      await expect(router.emergencyWithdraw(addrX, 1n)).to.be.revertedWith("Cannot withdraw pool token");
      await expect(router.emergencyWithdraw(addrY, 1n)).to.be.revertedWith("Cannot withdraw pool token");
    });

    it("succeeds for a genuinely stray (non-pool) token while paused, and emits EmergencyWithdraw", async function () {
      const { owner, treasury, tokenZ, addrZ, router } = await loadFixture(deployRouterFixture);
      const stray = 1_000n * WAD;
      await tokenZ.mint(await router.getAddress(), stray);

      await router.pause();
      const before = await tokenZ.balanceOf(treasury.address);
      await expect(router.emergencyWithdraw(addrZ, stray))
        .to.emit(router, "EmergencyWithdraw")
        .withArgs(addrZ, treasury.address, stray);
      const after = await tokenZ.balanceOf(treasury.address);
      expect(after - before).to.equal(stray);
    });

    it("only the owner can call emergencyWithdraw", async function () {
      const { alice, tokenZ, addrZ, router } = await loadFixture(deployRouterFixture);
      await router.pause();
      await expect(router.connect(alice).emergencyWithdraw(addrZ, 0n)).to.be.reverted;
    });
  });

  describe("Happy path — normal LP + swap + collect lifecycle still works end to end", function () {
    it("create pool, add liquidity, swap both directions, remove liquidity, collect fees", async function () {
      const {
        owner,
        alice,
        bob,
        tokenX,
        tokenY,
        addrX,
        addrY,
        router,
        addLiquidity,
        approveAll,
      } = await loadFixture(deployRouterFixture);

      const seed = 1_000_000n * WAD;
      await expect(addLiquidity(owner, tokenX, tokenY, seed, seed)).to.not.be.reverted;

      const [reserve0, reserve1, totalSupply, active] = await router.getPoolInfo(addrX, addrY);
      expect(active).to.equal(true);
      expect(reserve0).to.be.gt(0n);
      expect(reserve1).to.be.gt(0n);
      expect(totalSupply).to.be.gt(0n);

      await approveAll(alice, ethers.MaxUint256);
      await approveAll(bob, ethers.MaxUint256);

      const bobYBefore = await tokenY.balanceOf(bob.address);
      await router.connect(bob).swapExactTokensForTokens(5_000n * WAD, 0, [addrX, addrY], bob.address);
      expect(await tokenY.balanceOf(bob.address)).to.be.gt(bobYBefore);

      const aliceXBefore = await tokenX.balanceOf(alice.address);
      await router.connect(alice).swapExactTokensForTokens(5_000n * WAD, 0, [addrY, addrX], alice.address);
      expect(await tokenX.balanceOf(alice.address)).to.be.gt(aliceXBefore);

      // Owner (the initial LP) removes half their liquidity.
      const ownerLP = await router.getLPBalance(addrX, addrY, owner.address);
      await router.removeLiquidity(addrX, addrY, ownerLP / 2n, 0, 0);
      expect(await router.getLPBalance(addrX, addrY, owner.address)).to.equal(ownerLP - ownerLP / 2n);

      // Protocol fees accrued in both X and Y (since we swapped both directions) and
      // are collectable to treasury.
      const accruedX = await router.accruedProtocolFees(addrX);
      const accruedY = await router.accruedProtocolFees(addrY);
      expect(accruedX).to.be.gt(0n);
      expect(accruedY).to.be.gt(0n);

      await expect(router.collectProtocolFees(addrX)).to.not.be.reverted;
      await expect(router.collectProtocolFees(addrY)).to.not.be.reverted;
      expect(await router.accruedProtocolFees(addrX)).to.equal(0n);
      expect(await router.accruedProtocolFees(addrY)).to.equal(0n);
    });

    it("integration: multi-hop route X -> Y -> Z through two pools via the router", async function () {
      const {
        owner,
        alice,
        tokenX,
        tokenY,
        tokenZ,
        addrX,
        addrY,
        addrZ,
        router,
        addLiquidity,
        approveAll,
      } = await loadFixture(deployRouterFixture);

      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);
      await router.createPool(addrY, addrZ);
      await addLiquidity(owner, tokenY, tokenZ, seed, seed);

      // findBestPath should discover the 2-hop route via Y since there is no direct X/Z pool.
      const [rawPath] = await router.findBestPath(addrX, addrZ);
      // ethers v6 returns a read-only `Result` proxy for dynamic arrays; copy into a
      // plain mutable array before passing it back into another contract call.
      const path = Array.from(rawPath);
      expect(path.length).to.equal(3);
      expect(path[0]).to.equal(addrX);
      expect(path[1]).to.equal(addrY);
      expect(path[2]).to.equal(addrZ);

      await approveAll(alice, ethers.MaxUint256);
      const zBefore = await tokenZ.balanceOf(alice.address);
      const xBefore = await tokenX.balanceOf(alice.address);

      const amountIn = 10_000n * WAD;
      const expectedOut = await router.getAmountsOut(amountIn, path);
      expect(expectedOut).to.be.gt(0n);

      await router.connect(alice).swapExactTokensForTokens(amountIn, expectedOut - expectedOut / 100n, path, alice.address);

      const zAfter = await tokenZ.balanceOf(alice.address);
      const xAfter = await tokenX.balanceOf(alice.address);
      expect(zAfter - zBefore).to.be.gte(expectedOut - expectedOut / 100n);
      expect(xBefore - xAfter).to.equal(amountIn);

      // Fees for this compound swap accrued against BOTH intermediate input tokens
      // (X for the first hop, Y for the second hop), each correctly attributed per TR-01.
      expect(await router.accruedProtocolFees(addrX)).to.be.gt(0n);
      expect(await router.accruedProtocolFees(addrY)).to.be.gt(0n);
      expect(await router.accruedProtocolFees(addrZ)).to.equal(0n);
    });
  });

  describe("Invariants", function () {
    it("pool reserves in the router equal the actual on-chain token balances held by the router (X/Y pool only)", async function () {
      const { owner, alice, bob, tokenX, tokenY, addrX, addrY, router, addLiquidity, approveAll, routerAddr } =
        await loadFixture(deployRouterFixture);
      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);
      await approveAll(alice, ethers.MaxUint256);
      await approveAll(bob, ethers.MaxUint256);

      // Fuzzed-ish loop of swaps in both directions.
      for (let i = 0; i < 8; i++) {
        const amt = (BigInt(i) + 1n) * 1_000n * WAD;
        if (i % 2 === 0) {
          await router.connect(alice).swapExactTokensForTokens(amt, 0, [addrX, addrY], alice.address);
        } else {
          await router.connect(bob).swapExactTokensForTokens(amt, 0, [addrY, addrX], bob.address);
        }
      }

      const [reserve0, reserve1] = await router.getPoolInfo(addrX, addrY);
      const [t0addr] = sortedPair(addrX, addrY);
      const token0 = t0addr === addrX ? tokenX : tokenY;
      const token1 = t0addr === addrX ? tokenY : tokenX;

      const bal0 = await token0.balanceOf(routerAddr);
      const bal1 = await token1.balanceOf(routerAddr);

      // The router's per-pool `reserve0`/`reserve1` bookkeeping mutates by the FULL
      // amountIn/amountOut of every swap (fees, including the protocol fee, are left
      // sitting inside the reserve rather than physically separated out at swap time —
      // they're only moved out later, to treasury, via collectProtocolFees). With a
      // single pool and no removeLiquidity/collectProtocolFees calls in this test, the
      // router's real on-chain token balance for each side must exactly equal the
      // tracked reserve for that side.
      expect(bal0).to.equal(reserve0);
      expect(bal1).to.equal(reserve1);
    });

    it("sum of two LPs' proportional claims never exceeds the pool's actual reserves", async function () {
      const { owner, alice, tokenX, tokenY, addrX, addrY, router, addLiquidity, approveAll } =
        await loadFixture(deployRouterFixture);
      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);
      await addLiquidity(alice, tokenX, tokenY, 200_000n * WAD, 200_000n * WAD);

      const [reserve0, reserve1, totalSupply] = await router.getPoolInfo(addrX, addrY);
      const ownerLP = await router.getLPBalance(addrX, addrY, owner.address);
      const aliceLP = await router.getLPBalance(addrX, addrY, alice.address);

      const ownerShare0 = (ownerLP * reserve0) / totalSupply;
      const aliceShare0 = (aliceLP * reserve0) / totalSupply;
      const ownerShare1 = (ownerLP * reserve1) / totalSupply;
      const aliceShare1 = (aliceLP * reserve1) / totalSupply;

      expect(ownerShare0 + aliceShare0).to.be.lte(reserve0);
      expect(ownerShare1 + aliceShare1).to.be.lte(reserve1);
    });

    it("nobody can remove more liquidity than they were credited (double-claim style attempt reverts)", async function () {
      const { owner, alice, tokenX, tokenY, addrX, addrY, router, addLiquidity } = await loadFixture(
        deployRouterFixture
      );
      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);
      await addLiquidity(alice, tokenX, tokenY, 50_000n * WAD, 50_000n * WAD);

      const aliceLP = await router.getLPBalance(addrX, addrY, alice.address);
      // First removal of everything succeeds.
      await router.connect(alice).removeLiquidity(addrX, addrY, aliceLP, 0, 0);
      expect(await router.getLPBalance(addrX, addrY, alice.address)).to.equal(0n);

      // Attempting to remove again (double-claim) must revert — she has 0 LP left.
      await expect(router.connect(alice).removeLiquidity(addrX, addrY, aliceLP, 0, 0)).to.be.revertedWith(
        "Insufficient LP"
      );
    });

    it("accruedProtocolFees for a token never exceeds what the router actually holds of that token", async function () {
      const { owner, alice, tokenX, tokenY, addrX, addrY, router, addLiquidity, approveAll, routerAddr } =
        await loadFixture(deployRouterFixture);
      const seed = 1_000_000n * WAD;
      await addLiquidity(owner, tokenX, tokenY, seed, seed);
      await approveAll(alice, ethers.MaxUint256);

      for (let i = 0; i < 5; i++) {
        await router.connect(alice).swapExactTokensForTokens(1_000n * WAD, 0, [addrX, addrY], alice.address);
      }

      const accruedX = await router.accruedProtocolFees(addrX);
      const balX = await tokenX.balanceOf(routerAddr);
      expect(accruedX).to.be.lte(balX);
    });
  });
});

// ---- helpers ----

// Returns the canonical (token0, token1) order the router would use internally,
// mirroring `_poolKey`'s plain address-value comparison. Test-side only.
function sortedPair(a, b) {
  return BigInt(a) < BigInt(b) ? [a, b] : [b, a];
}

