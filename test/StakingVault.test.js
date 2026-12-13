const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  loadFixture,
  time,
} = require("@nomicfoundation/hardhat-network-helpers");

const DENOMINATOR = 10000n;
const MIN_STAKE = ethers.parseUnits("100", 18);

describe("StakingVault", function () {
  // ---------------------------------------------------------------------
  // Fixture
  // ---------------------------------------------------------------------
  async function deployFixture() {
    const [owner, treasury, alice, bob, carol] = await ethers.getSigners();

    const MockERC20 = await ethers.getContractFactory("StakingVaultMockERC20");
    const stakeToken = await MockERC20.deploy("Stake Token", "STK");
    const rewardA = await MockERC20.deploy("Reward A", "RWA");
    const rewardB = await MockERC20.deploy("Reward B", "RWB");

    const StakingVault = await ethers.getContractFactory("StakingVault");
    const vault = await StakingVault.deploy(treasury.address);

    // Register the pool (stake token) and two reward tokens.
    // rewardPerSecond values chosen so A:B ratio is 1:2 (used to prove SV-02's
    // per-token accounting is not an average).
    const rateA = ethers.parseUnits("1", 18); // 1 RWA / second / share (pre-alloc weighting)
    const rateB = ethers.parseUnits("2", 18); // 2 RWB / second / share

    await vault.connect(owner).addPool(await stakeToken.getAddress(), 100);
    await vault.connect(owner).addRewardToken(await rewardA.getAddress(), rateA);
    await vault.connect(owner).addRewardToken(await rewardB.getAddress(), rateB);

    // Mint stake tokens to users and approve the vault.
    for (const user of [alice, bob, carol]) {
      await stakeToken.mint(user.address, ethers.parseUnits("1000000", 18));
      await stakeToken
        .connect(user)
        .approve(await vault.getAddress(), ethers.MaxUint256);
    }

    // Fund reward reserves generously so pure "does the math work" tests
    // aren't gated by SV-05's reserve checks (SV-05 gets its own dedicated,
    // deliberately under-funded tests below).
    const bigFund = ethers.parseUnits("10000000", 18);
    await rewardA.mint(owner.address, bigFund);
    await rewardB.mint(owner.address, bigFund);
    await rewardA.connect(owner).approve(await vault.getAddress(), ethers.MaxUint256);
    await rewardB.connect(owner).approve(await vault.getAddress(), ethers.MaxUint256);
    await vault.connect(owner).depositRewards(await rewardA.getAddress(), bigFund);
    await vault.connect(owner).depositRewards(await rewardB.getAddress(), bigFund);

    return {
      owner,
      treasury,
      alice,
      bob,
      carol,
      stakeToken,
      rewardA,
      rewardB,
      vault,
      rateA,
      rateB,
    };
  }

  // A second fixture: a *self-reward* pool where the stake token doubles as
  // a registered reward token, needed to exercise the auto-compound branch
  // (SV-03), which only fires when rt.token == stakeToken.
  async function selfRewardFixture() {
    const [owner, treasury, alice, bob] = await ethers.getSigners();

    const MockERC20 = await ethers.getContractFactory("StakingVaultMockERC20");
    const stakeToken = await MockERC20.deploy("Self Stake/Reward", "SSR");

    const StakingVault = await ethers.getContractFactory("StakingVault");
    const vault = await StakingVault.deploy(treasury.address);

    const rate = ethers.parseUnits("1", 18);
    await vault.connect(owner).addPool(await stakeToken.getAddress(), 100);
    await vault.connect(owner).addRewardToken(await stakeToken.getAddress(), rate);

    for (const user of [alice, bob]) {
      await stakeToken.mint(user.address, ethers.parseUnits("1000000", 18));
      await stakeToken
        .connect(user)
        .approve(await vault.getAddress(), ethers.MaxUint256);
    }

    return { owner, treasury, alice, bob, stakeToken, vault, rate };
  }

  // -----------------------------------------------------------------------
  // SV-01 — userTotalStaked mapping shape
  // -----------------------------------------------------------------------
  describe("SV-01 — userTotalStaked is a nested (stakeToken => user => amount) mapping", function () {
    it("compiles/exposes the two-key public getter and tracks totals correctly across stake/unstake", async function () {
      const { vault, stakeToken, alice, bob } = await loadFixture(deployFixture);
      const stAddr = await stakeToken.getAddress();

      // The whole point of SV-01: this call must be a two-argument getter.
      // On the unpatched (single-key) mapping this line would not even compile.
      expect(await vault.userTotalStaked(stAddr, alice.address)).to.equal(0n);

      await vault.connect(alice).stake(stAddr, MIN_STAKE * 3n, 0, false);
      await vault.connect(bob).stake(stAddr, MIN_STAKE * 5n, 0, false);

      // Independent per-user accounting under the same stake token (pool).
      expect(await vault.userTotalStaked(stAddr, alice.address)).to.equal(MIN_STAKE * 3n);
      expect(await vault.userTotalStaked(stAddr, bob.address)).to.equal(MIN_STAKE * 5n);
      expect(await vault.getUserTotalStaked(stAddr, alice.address)).to.equal(MIN_STAKE * 3n);

      await vault.connect(alice).unstake(stAddr, 0);
      expect(await vault.userTotalStaked(stAddr, alice.address)).to.equal(0n);
      // Bob's accounting must be untouched by Alice's unstake.
      expect(await vault.userTotalStaked(stAddr, bob.address)).to.equal(MIN_STAKE * 5n);
    });
  });

  // -----------------------------------------------------------------------
  // SV-02 — independent per-(stake, rewardToken) debt, no averaging, no
  // over-payout of pre-stake historical rewards.
  // -----------------------------------------------------------------------
  describe("SV-02 — per-token reward debt (no averaging, no backdated over-payout)", function () {
    it("pays two active reward tokens proportional to their own rates, not an average", async function () {
      const { vault, stakeToken, rewardA, rewardB, alice, bob } = await loadFixture(
        deployFixture
      );
      const stAddr = await stakeToken.getAddress();

      await vault.connect(alice).stake(stAddr, MIN_STAKE * 10n, 0, false);

      const ONE_DAY = 24n * 60n * 60n;
      await time.increase(ONE_DAY);

      // Bob's stake call triggers _updatePool(stAddr), advancing accRewardPerShare
      // for both reward tokens by (elapsed * rate) since alice was the sole staker.
      await vault.connect(bob).stake(stAddr, MIN_STAKE, 0, false);

      const balABefore = await rewardA.balanceOf(alice.address);
      const balBBefore = await rewardB.balanceOf(alice.address);

      await vault.connect(alice).claimRewards(stAddr, 0);

      const netA = (await rewardA.balanceOf(alice.address)) - balABefore;
      const netB = (await rewardB.balanceOf(alice.address)) - balBBefore;

      expect(netA).to.be.gt(0n);
      expect(netB).to.be.gt(0n);

      // rateB is exactly 2x rateA and both tokens accrued over the identical
      // window against the identical stake/pool, so net payouts must also be
      // ~2x. If the old buggy "averaged single rewardDebt" logic were still
      // in place, both tokens would incorrectly share one debt value derived
      // from a sum/length average and this ratio would be wrong.
      const ratio = (netB * 1000n) / netA;
      expect(ratio).to.be.closeTo(2000n, 5n); // 2.000 +/- 0.005
    });

    it("does NOT retroactively pay a newly-created stake for reward accrued before it existed", async function () {
      const { vault, stakeToken, rewardA, rewardB, alice, bob } = await loadFixture(
        deployFixture
      );
      const stAddr = await stakeToken.getAddress();

      // Alice stakes alone and lets substantial reward accrue into
      // rewardTokens[i].accRewardPerShare.
      await vault.connect(alice).stake(stAddr, MIN_STAKE * 10n, 0, false);
      await time.increase(10n * 24n * 60n * 60n); // 10 days

      // Bob stakes now -- this both advances the pool (crystallizing a large
      // accRewardPerShare) and seeds Bob's own debt. On the ORIGINAL buggy
      // contract, new stakes were seeded from the always-zero `pool.accRewardPerShare`
      // field instead of the live `rewardTokens[i].accRewardPerShare`, so a
      // brand new staker could immediately claim the entire historical
      // accumulator * amount for free.
      //
      // To get a deterministic zero-elapsed-time check (rather than being at
      // the mercy of Hardhat's auto-mined 1-second block gaps, which would
      // themselves accrue a small *legitimate* reward and pollute the
      // assertion), batch the stake + claim into the SAME block by disabling
      // automine for these two txs.
      const balABefore = await rewardA.balanceOf(bob.address);
      const balBBefore = await rewardB.balanceOf(bob.address);

      await ethers.provider.send("evm_setAutomine", [false]);
      try {
        await vault.connect(bob).stake(stAddr, MIN_STAKE * 10n, 0, false);
        await vault.connect(bob).claimRewards(stAddr, 0);
        await ethers.provider.send("evm_mine", []);
      } finally {
        await ethers.provider.send("evm_setAutomine", [true]);
      }

      const gotA = (await rewardA.balanceOf(bob.address)) - balABefore;
      const gotB = (await rewardB.balanceOf(bob.address)) - balBBefore;

      // Bob must receive exactly nothing for the 10 days of history that
      // predate his stake: both txs landed in the same block (zero elapsed
      // time since his stake was seeded), so any nonzero payout here could
      // only come from a backdated-debt bug.
      expect(gotA).to.equal(0n);
      expect(gotB).to.equal(0n);
    });
  });

  // -----------------------------------------------------------------------
  // SV-03 — auto-compound must be reserve-backed, never conjure principal.
  // -----------------------------------------------------------------------
  describe("SV-03 — auto-compound is solvency-checked against rewardReserves", function () {
    it("reverts the compound (and the whole claim) if the reward reserve can't cover it", async function () {
      const { vault, stakeToken, owner, alice } = await loadFixture(selfRewardFixture);
      const stAddr = await stakeToken.getAddress();

      // Deliberately fund ZERO reserve for the self-reward token.
      await vault.connect(alice).stake(stAddr, MIN_STAKE * 10n, 0, true /* autoCompound */);
      await time.increase(24n * 60n * 60n);

      await expect(
        vault.connect(alice).claimRewards(stAddr, 0)
      ).to.be.revertedWith("Insufficient reward reserve");
    });

    it("on success, compounds without inflating the vault's real token balance beyond what it holds", async function () {
      const { vault, stakeToken, owner, alice } = await loadFixture(selfRewardFixture);
      const stAddr = await stakeToken.getAddress();
      const vaultAddr = await vault.getAddress();

      // Fund the self-reward reserve generously.
      const fund = ethers.parseUnits("100000", 18);
      await stakeToken.mint(owner.address, fund);
      await stakeToken.connect(owner).approve(vaultAddr, fund);
      await vault.connect(owner).depositRewards(stAddr, fund);

      await vault.connect(alice).stake(stAddr, MIN_STAKE * 10n, 0, true /* autoCompound */);
      await time.increase(24n * 60n * 60n);

      const reserveBefore = await vault.rewardReserves(stAddr);
      const vaultBalBefore = await stakeToken.balanceOf(vaultAddr);
      const stakeBefore = (await vault.userStakes(stAddr, alice.address, 0)).amount;
      const poolBefore = (await vault.pools(stAddr)).totalStaked;

      await vault.connect(alice).claimRewards(stAddr, 0);

      const reserveAfter = await vault.rewardReserves(stAddr);
      const vaultBalAfter = await stakeToken.balanceOf(vaultAddr);
      const stakeAfter = (await vault.userStakes(stAddr, alice.address, 0)).amount;
      const poolAfter = (await vault.pools(stAddr)).totalStaked;

      const compounded = stakeAfter - stakeBefore;
      expect(compounded).to.be.gt(0n);

      // Principal grew by exactly the amount pulled out of the reserve ledger
      // (reclassified, not newly transferred/minted) -- this is the
      // solvency-preserving accounting SV-03 requires.
      expect(reserveBefore - reserveAfter).to.equal(compounded);
      expect(poolAfter - poolBefore).to.equal(compounded);

      // Crucially: the contract's REAL on-chain token balance must not have
      // changed from the compound itself (no external transfer happened),
      // proving no principal was conjured out of thin air.
      expect(vaultBalAfter).to.equal(vaultBalBefore);

      // Global solvency invariant for this self-reward token: real balance
      // held by the vault must be >= what it now owes as staked principal
      // plus what remains promised as reward reserve.
      expect(vaultBalAfter).to.be.gte(poolAfter + reserveAfter);
    });
  });

  // -----------------------------------------------------------------------
  // SV-04 — empty stake slots are pruned (swap-and-pop), not left forever.
  // -----------------------------------------------------------------------
  describe("SV-04 — unstake() prunes the emptied slot via swap-and-pop", function () {
    it("shrinks the stakes array and preserves the moved stake's data/debt", async function () {
      const { vault, stakeToken, rewardA, alice } = await loadFixture(deployFixture);
      const stAddr = await stakeToken.getAddress();

      await vault.connect(alice).stake(stAddr, MIN_STAKE, 0, false); // index 0
      await vault.connect(alice).stake(stAddr, MIN_STAKE * 2n, 1, false); // index 1 (7d lock)
      await vault.connect(alice).stake(stAddr, MIN_STAKE * 3n, 0, false); // index 2

      expect(await vault.getUserStakeCount(stAddr, alice.address)).to.equal(3n);

      await time.increase(2n * 24n * 60n * 60n);

      // Unstake index 0 -> swap-and-pop should move former index 2 into slot 0.
      await vault.connect(alice).unstake(stAddr, 0);

      expect(await vault.getUserStakeCount(stAddr, alice.address)).to.equal(2n);

      const stakes = await vault.getUserStakes(stAddr, alice.address);
      expect(stakes.length).to.equal(2);
      // The moved stake (originally index 2, amount = 3x MIN_STAKE) must now
      // be readable/functional at index 0.
      const amounts = stakes.map((s) => s.amount);
      expect(amounts).to.include(MIN_STAKE * 2n); // untouched original index 1
      expect(amounts).to.include(MIN_STAKE * 3n); // moved former index 2

      // The moved stake's reward debt must have followed it: claiming from
      // its new index must not error and must not double/zero-out unfairly.
      // Find the index that now holds the amount == 3x MIN_STAKE stake.
      const movedIndex = amounts.findIndex((a) => a === MIN_STAKE * 3n);
      await expect(vault.connect(alice).claimRewards(stAddr, movedIndex)).to.not.be.reverted;

      // No permanent zero-amount ghost slots: every remaining slot has amount > 0.
      const stakesAfter = await vault.getUserStakes(stAddr, alice.address);
      for (const s of stakesAfter) {
        expect(s.amount).to.be.gt(0n);
      }
    });

    it("does not accumulate empty slots across many stake/unstake cycles", async function () {
      const { vault, stakeToken, alice } = await loadFixture(deployFixture);
      const stAddr = await stakeToken.getAddress();

      for (let i = 0; i < 5; i++) {
        await vault.connect(alice).stake(stAddr, MIN_STAKE, 0, false);
        expect(await vault.getUserStakeCount(stAddr, alice.address)).to.equal(1n);
        await vault.connect(alice).unstake(stAddr, 0);
        expect(await vault.getUserStakeCount(stAddr, alice.address)).to.equal(0n);
      }
    });
  });

  // -----------------------------------------------------------------------
  // SV-05 — reward reserve must cover a payout before it is promised/sent.
  // -----------------------------------------------------------------------
  describe("SV-05 — claims are gated on rewardReserves, deposits require a registered token", function () {
    it("depositRewards rejects tokens that were never registered via addRewardToken", async function () {
      const { vault, owner } = await loadFixture(deployFixture);
      const MockERC20 = await ethers.getContractFactory("StakingVaultMockERC20");
      const rogue = await MockERC20.deploy("Rogue", "RGE");
      await rogue.mint(owner.address, ethers.parseUnits("100", 18));
      await rogue.connect(owner).approve(await vault.getAddress(), ethers.MaxUint256);

      await expect(
        vault.connect(owner).depositRewards(await rogue.getAddress(), ethers.parseUnits("100", 18))
      ).to.be.revertedWith("Not a reward token");
    });

    it("reverts a claim when the reserve cannot cover the pending payout, and succeeds once funded", async function () {
      const [owner, treasury, alice] = await ethers.getSigners();
      const MockERC20 = await ethers.getContractFactory("StakingVaultMockERC20");
      const stakeToken = await MockERC20.deploy("Stake", "STK2");
      const rewardX = await MockERC20.deploy("RewardX", "RWX");

      const StakingVault = await ethers.getContractFactory("StakingVault");
      const vault = await StakingVault.deploy(treasury.address);
      const stAddr = await stakeToken.getAddress();
      const rxAddr = await rewardX.getAddress();

      await vault.connect(owner).addPool(stAddr, 100);
      await vault.connect(owner).addRewardToken(rxAddr, ethers.parseUnits("5", 18));

      await stakeToken.mint(alice.address, ethers.parseUnits("1000", 18));
      await stakeToken.connect(alice).approve(await vault.getAddress(), ethers.MaxUint256);

      // Deliberately DO NOT fund rewardReserves.
      await vault.connect(alice).stake(stAddr, MIN_STAKE, 0, false);
      await time.increase(24n * 60n * 60n);

      await expect(
        vault.connect(alice).claimRewards(stAddr, 0)
      ).to.be.revertedWith("Insufficient reward reserve");

      // Now fund the reserve generously and confirm the same claim succeeds.
      const fund = ethers.parseUnits("1000000", 18);
      await rewardX.mint(owner.address, fund);
      await rewardX.connect(owner).approve(await vault.getAddress(), fund);
      await vault.connect(owner).depositRewards(rxAddr, fund);

      await expect(vault.connect(alice).claimRewards(stAddr, 0)).to.not.be.reverted;
      expect(await rewardX.balanceOf(alice.address)).to.be.gt(0n);
    });
  });

  // -----------------------------------------------------------------------
  // Happy path — normal end-to-end usage still works.
  // -----------------------------------------------------------------------
  describe("SV-08 — fee-on-transfer stake/reward tokens are credited by amount received", function () {
    async function fotFixture() {
      const [owner, treasury, alice, bob] = await ethers.getSigners();
      const Fot = await ethers.getContractFactory("StakingVaultFeeOnTransferERC20");
      const token = await Fot.deploy();
      const vault = await (await ethers.getContractFactory("StakingVault")).deploy(treasury.address);
      const tAddr = await token.getAddress();
      const vAddr = await vault.getAddress();
      await vault.addPool(tAddr, 100);
      await vault.addRewardToken(tAddr, ethers.parseUnits("0.01", 18));
      for (const u of [owner, alice, bob]) {
        await token.mint(u.address, ethers.parseUnits("100000", 18));
        await token.connect(u).approve(vAddr, ethers.MaxUint256);
      }
      return { owner, treasury, alice, bob, token, vault, tAddr, vAddr };
    }

    async function owed(vault, tAddr) {
      return (await vault.pools(tAddr)).totalStaked + (await vault.rewardReserves(tAddr));
    }

    it("stake credits 99% of the requested amount when the token burns 1%", async function () {
      const { alice, vault, tAddr } = await loadFixture(fotFixture);
      const amt = ethers.parseUnits("1000", 18);
      await expect(vault.connect(alice).stake(tAddr, amt, 0, false))
        .to.emit(vault, "Staked")
        .withArgs(alice.address, tAddr, (amt * 99n) / 100n, 0, 10000);
      const s = await vault.getUserStakes(tAddr, alice.address);
      expect(s[0].amount).to.equal((amt * 99n) / 100n);
      expect(await vault.getUserTotalStaked(tAddr, alice.address)).to.equal((amt * 99n) / 100n);
      expect((await vault.pools(tAddr)).totalStaked).to.equal((amt * 99n) / 100n);
    });

    it("depositRewards reserves only what arrived", async function () {
      const { owner, vault, tAddr } = await loadFixture(fotFixture);
      const amt = ethers.parseUnits("500", 18);
      await vault.connect(owner).depositRewards(tAddr, amt);
      expect(await vault.rewardReserves(tAddr)).to.equal((amt * 99n) / 100n);
    });

    it("vault stays solvent through stake, claim and every unstake (the last staker gets paid)", async function () {
      const { owner, alice, bob, token, vault, tAddr, vAddr } = await loadFixture(fotFixture);
      await vault.connect(owner).depositRewards(tAddr, ethers.parseUnits("1000", 18));
      await vault.connect(alice).stake(tAddr, ethers.parseUnits("1000", 18), 0, false);
      await vault.connect(bob).stake(tAddr, ethers.parseUnits("2000", 18), 0, true);
      expect(await token.balanceOf(vAddr)).to.be.gte(await owed(vault, tAddr));

      await time.increase(3600);
      await vault.connect(alice).claimRewards(tAddr, 0);
      await vault.connect(bob).claimRewards(tAddr, 0); // auto-compound path
      expect(await token.balanceOf(vAddr)).to.be.gte(await owed(vault, tAddr));

      await time.increase(3600);
      await vault.connect(alice).unstake(tAddr, 0);
      await vault.connect(bob).unstake(tAddr, 0); // last one out must not revert
      expect((await vault.pools(tAddr)).totalStaked).to.equal(0n);
      expect(await token.balanceOf(vAddr)).to.be.gte(await vault.rewardReserves(tAddr));
    });
  });

  describe("Happy path", function () {
    it("stake -> accrue -> claim -> unstake works end to end with no lock (flexible tier)", async function () {
      const { vault, stakeToken, rewardA, rewardB, alice } = await loadFixture(deployFixture);
      const stAddr = await stakeToken.getAddress();

      const stakeAmount = MIN_STAKE * 20n;
      const balBefore = await stakeToken.balanceOf(alice.address);

      await vault.connect(alice).stake(stAddr, stakeAmount, 0, false);
      expect(await stakeToken.balanceOf(alice.address)).to.equal(balBefore - stakeAmount);

      await time.increase(5n * 24n * 60n * 60n);
      // trigger pool update + claim
      await vault.connect(alice).claimRewards(stAddr, 0);
      expect(await rewardA.balanceOf(alice.address)).to.be.gt(0n);
      expect(await rewardB.balanceOf(alice.address)).to.be.gt(0n);

      // Flexible tier (tierIndex 0, duration 0) => lockEnd already passed => no penalty.
      const beforeUnstake = await stakeToken.balanceOf(alice.address);
      await vault.connect(alice).unstake(stAddr, 0);
      expect(await stakeToken.balanceOf(alice.address)).to.equal(beforeUnstake + stakeAmount);
      expect(await vault.getUserTotalStaked(stAddr, alice.address)).to.equal(0n);
    });

    it("applies an early-withdrawal penalty for a locked tier withdrawn before lockEnd, and none once matured", async function () {
      const { vault, stakeToken, treasury, alice, bob } = await loadFixture(deployFixture);
      const stAddr = await stakeToken.getAddress();

      const stakeAmount = MIN_STAKE * 10n;

      // Alice: 7-day lock, unstakes immediately -> near-max penalty.
      await vault.connect(alice).stake(stAddr, stakeAmount, 1, false);
      const treasuryBefore = await stakeToken.balanceOf(treasury.address);
      const aliceBefore = await stakeToken.balanceOf(alice.address);
      await vault.connect(alice).unstake(stAddr, 0);
      const aliceReceived = (await stakeToken.balanceOf(alice.address)) - aliceBefore;
      const treasuryReceived = (await stakeToken.balanceOf(treasury.address)) - treasuryBefore;

      expect(aliceReceived).to.be.lt(stakeAmount);
      expect(treasuryReceived).to.be.gt(0n);
      expect(aliceReceived + treasuryReceived).to.equal(stakeAmount);

      // Bob: 7-day lock, waits until after lockEnd -> no penalty.
      await vault.connect(bob).stake(stAddr, stakeAmount, 1, false);
      await time.increase(8n * 24n * 60n * 60n);
      const bobBefore = await stakeToken.balanceOf(bob.address);
      await vault.connect(bob).unstake(stAddr, 0);
      const bobReceived = (await stakeToken.balanceOf(bob.address)) - bobBefore;
      expect(bobReceived).to.equal(stakeAmount);
    });

    it("claimAllRewards sweeps every active pool/stake for the caller", async function () {
      const { vault, stakeToken, rewardA, alice } = await loadFixture(deployFixture);
      const stAddr = await stakeToken.getAddress();

      await vault.connect(alice).stake(stAddr, MIN_STAKE, 0, false);
      await vault.connect(alice).stake(stAddr, MIN_STAKE * 2n, 0, false);
      await time.increase(3n * 24n * 60n * 60n);

      const before = await rewardA.balanceOf(alice.address);
      await vault.connect(alice).claimAllRewards();
      const after = await rewardA.balanceOf(alice.address);
      expect(after).to.be.gt(before);
    });
  });

  // -----------------------------------------------------------------------
  // Invariants
  // -----------------------------------------------------------------------
  describe("Invariants", function () {
    it("sum of active stake amounts always equals pool.totalStaked after a mixed sequence of stakes/unstakes", async function () {
      const { vault, stakeToken, alice, bob, carol } = await loadFixture(deployFixture);
      const stAddr = await stakeToken.getAddress();
      const users = [alice, bob, carol];

      // Deterministic pseudo-random-ish sequence of actions.
      const actions = [
        ["stake", 0, MIN_STAKE * 3n, 0],
        ["stake", 1, MIN_STAKE * 5n, 2],
        ["stake", 2, MIN_STAKE * 2n, 0],
        ["wait"],
        ["stake", 0, MIN_STAKE * 1n, 0],
        ["unstake", 1, 0],
        ["stake", 2, MIN_STAKE * 4n, 1],
        ["wait"],
        ["unstake", 0, 0],
        ["unstake", 2, 0],
      ];

      for (const act of actions) {
        if (act[0] === "wait") {
          await time.increase(2n * 24n * 60n * 60n);
          continue;
        }
        const user = users[act[1]];
        if (act[0] === "stake") {
          await vault.connect(user).stake(stAddr, act[2], act[3], false);
        } else if (act[0] === "unstake") {
          const stakes = await vault.getUserStakes(stAddr, user.address);
          if (stakes.length > Number(act[2])) {
            await vault.connect(user).unstake(stAddr, act[2]);
          }
        }
      }

      let sum = 0n;
      for (const user of users) {
        const stakes = await vault.getUserStakes(stAddr, user.address);
        for (const s of stakes) sum += s.amount;
      }
      const pool = await vault.pools(stAddr);
      expect(sum).to.equal(pool.totalStaked);

      // Also cross-check per-user bookkeeping (userTotalStaked) matches the
      // sum of that user's own stake slots (SV-01 correctness invariant).
      for (const user of users) {
        const stakes = await vault.getUserStakes(stAddr, user.address);
        const userSum = stakes.reduce((acc, s) => acc + s.amount, 0n);
        expect(await vault.getUserTotalStaked(stAddr, user.address)).to.equal(userSum);
      }
    });

    it("a reward accumulator (accRewardPerShare) never decreases over time", async function () {
      const { vault, stakeToken, rewardA, alice, bob } = await loadFixture(deployFixture);
      const stAddr = await stakeToken.getAddress();

      await vault.connect(alice).stake(stAddr, MIN_STAKE * 4n, 0, false);

      let prev = (await vault.rewardTokens(0)).accRewardPerShare;
      for (let i = 0; i < 4; i++) {
        await time.increase(24n * 60n * 60n);
        // Any stake/unstake/claim call triggers _updatePool.
        await vault.connect(bob).stake(stAddr, MIN_STAKE, 0, false);
        const cur = (await vault.rewardTokens(0)).accRewardPerShare;
        expect(cur).to.be.gte(prev);
        prev = cur;
      }
    });

    it("nobody can claim the same accrued reward twice back-to-back", async function () {
      const { vault, stakeToken, rewardA, alice } = await loadFixture(deployFixture);
      const stAddr = await stakeToken.getAddress();

      await vault.connect(alice).stake(stAddr, MIN_STAKE * 10n, 0, false);
      await time.increase(3n * 24n * 60n * 60n);

      await vault.connect(alice).claimRewards(stAddr, 0);
      const balAfterFirst = await rewardA.balanceOf(alice.address);

      // Immediately after the claim, the view-only pendingRewards() must
      // report (~)zero outstanding for this stake -- proving debt was fully
      // settled and a second claim wouldn't pay out again. We use the view
      // function (no state change, no block/timestamp advance) rather than
      // firing a second on-chain claim tx, so the assertion is not polluted
      // by Hardhat's normal 1-second-per-block auto-mine gap (which would
      // itself legitimately accrue a tiny nonzero reward and give a false
      // failure here).
      const [, amounts] = await vault.pendingRewards(stAddr, alice.address, 0);
      expect(amounts[0]).to.equal(0n);

      // And an actual second claim transaction pays out nothing NEW beyond
      // whatever the 1-second block gap legitimately accrues (i.e. it must
      // be far smaller than the first claim, not a repeat of it).
      await vault.connect(alice).claimRewards(stAddr, 0);
      const balAfterSecond = await rewardA.balanceOf(alice.address);
      const secondPayout = balAfterSecond - balAfterFirst;
      const firstPayout = balAfterFirst; // alice started with 0 rewardA
      expect(secondPayout).to.be.lt(firstPayout / 1000n); // must be negligible vs. the real 3-day claim
    });

    it("solvency: vault's real reward-token balance never falls below its outstanding rewardReserves ledger", async function () {
      const { vault, stakeToken, rewardA, rewardB, alice, bob } = await loadFixture(
        deployFixture
      );
      const stAddr = await stakeToken.getAddress();
      const vaultAddr = await vault.getAddress();

      await vault.connect(alice).stake(stAddr, MIN_STAKE * 6n, 0, false);
      await vault.connect(bob).stake(stAddr, MIN_STAKE * 4n, 0, false);

      for (let i = 0; i < 3; i++) {
        await time.increase(2n * 24n * 60n * 60n);
        await vault.connect(alice).claimRewards(stAddr, 0);
        await vault.connect(bob).claimRewards(stAddr, 0);

        const rABal = await rewardA.balanceOf(vaultAddr);
        const rBBal = await rewardB.balanceOf(vaultAddr);
        expect(rABal).to.be.gte(await vault.rewardReserves(await rewardA.getAddress()));
        expect(rBBal).to.be.gte(await vault.rewardReserves(await rewardB.getAddress()));
      }
    });
  });
});
