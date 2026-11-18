const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  loadFixture,
  time,
} = require("@nomicfoundation/hardhat-network-helpers");

const ONE = 10n ** 18n;
const DAY = 24 * 60 * 60;
const LOCK = 7 * DAY;

// ActivityType enum order from ForgeCoin.sol
const ActivityType = {
  Gaming: 0,
  ContentCreation: 1,
  Referral: 2,
  BugBounty: 3,
  CommunityWork: 4,
  StakingBoost: 5,
  GovernanceVote: 6,
  LiquidityProvision: 7,
};

describe("ForgeCoin", function () {
  async function deployForgeFixture() {
    const [owner, treasury, earningContract, user1, user2, user3] =
      await ethers.getSigners();

    const ForgeCoin = await ethers.getContractFactory("ForgeCoin");
    const forge = await ForgeCoin.deploy(treasury.address, earningContract.address);
    await forge.waitForDeployment();

    // Real DREAM stand-in: fully-compliant ERC20.
    const MockDream = await ethers.getContractFactory("MockDream");
    const dream = await MockDream.deploy(1_000_000n * ONE);
    await dream.waitForDeployment();

    await forge.connect(owner).setDreamToken(await dream.getAddress());
    // Fund the ForgeCoin contract with enough DREAM to pay out conversions.
    await dream.transfer(await forge.getAddress(), 500_000n * ONE);

    return { forge, dream, owner, treasury, earningContract, user1, user2, user3 };
  }

  describe("Deployment", function () {
    it("mints 5% to treasury and 45% to itself, leaves 50% for earning", async function () {
      const { forge, treasury } = await loadFixture(deployForgeFixture);
      const MAX_SUPPLY = 500_000_000n * ONE;
      expect(await forge.balanceOf(treasury.address)).to.equal((MAX_SUPPLY * 500n) / 10000n);
      expect(await forge.balanceOf(await forge.getAddress())).to.equal((MAX_SUPPLY * 4500n) / 10000n);
      expect(await forge.totalSupply()).to.equal((MAX_SUPPLY * 5000n) / 10000n);
    });

    it("authorizes the treasury and the initial earning contract", async function () {
      const { forge, treasury, earningContract } = await loadFixture(deployForgeFixture);
      expect(await forge.authorizedEarners(treasury.address)).to.equal(true);
      expect(await forge.authorizedEarners(earningContract.address)).to.equal(true);
    });
  });

  // ==========================================================================
  // FC-01 — unchecked ERC20 return in claimConversion()
  // ==========================================================================
  describe("FC-01 — unchecked ERC20 return in claimConversion()", function () {
    async function badDreamFixture() {
      const base = await deployForgeFixture();
      const { forge, owner } = base;

      const BadDreamToken = await ethers.getContractFactory("BadDreamToken");
      const badDream = await BadDreamToken.deploy(1_000_000n * ONE);
      await badDream.waitForDeployment();

      await forge.connect(owner).setDreamToken(await badDream.getAddress());
      await badDream.transfer(await forge.getAddress(), 500_000n * ONE);

      return { ...base, badDream };
    }

    it("reverts claimConversion() instead of marking the request fulfilled when the DREAM transfer returns false", async function () {
      const { forge, treasury, badDream } = await loadFixture(badDreamFixture);

      // Treasury already holds a huge FORGE balance from mint (5% of MAX_SUPPLY).
      await forge.connect(treasury).requestConversion(1000n * ONE);

      // Make the underlying token silently "fail" (return false) instead of reverting.
      await badDream.setTransfersEnabled(false);

      await time.increase(LOCK + 1);

      await expect(forge.connect(treasury).claimConversion(0)).to.be.reverted;

      // The request must NOT have been consumed / marked claimed — the queue entry
      // is still there and can be claimed once the token starts behaving.
      const [, total] = await forge.getConversionQueuePage(treasury.address, 0, 10);
      expect(total).to.equal(1);
    });

    it("succeeds once the token behaves correctly again, and the user actually receives DREAM", async function () {
      const { forge, treasury, badDream } = await loadFixture(badDreamFixture);

      await forge.connect(treasury).requestConversion(1000n * ONE);
      await badDream.setTransfersEnabled(false);
      await time.increase(LOCK + 1);
      await expect(forge.connect(treasury).claimConversion(0)).to.be.reverted;

      await badDream.setTransfersEnabled(true);
      const before = await badDream.balanceOf(treasury.address);
      await forge.connect(treasury).claimConversion(0);
      const after = await badDream.balanceOf(treasury.address);
      expect(after).to.be.gt(before);
    });
  });

  // ==========================================================================
  // FC-02 — unbounded conversion queue (swap-and-pop index shifting)
  // ==========================================================================
  describe("FC-02 — unbounded conversion queue / swap-and-pop index shifting", function () {
    it("removes a claimed entry via swap-and-pop and shrinks the queue length", async function () {
      const { forge, treasury } = await loadFixture(deployForgeFixture);

      await forge.connect(treasury).requestConversion(1000n * ONE); // index 0 -> "A"
      await forge.connect(treasury).requestConversion(2000n * ONE); // index 1 -> "B"
      await forge.connect(treasury).requestConversion(3000n * ONE); // index 2 -> "C"

      expect(await forge.getConversionQueueLength(treasury.address)).to.equal(3);

      await time.increase(LOCK + 1);

      // Claim index 0 ("A"). Swap-and-pop moves the LAST element ("C") into slot 0.
      await forge.connect(treasury).claimConversion(0);

      expect(await forge.getConversionQueueLength(treasury.address)).to.equal(2);

      const [page] = await forge.getConversionQueuePage(treasury.address, 0, 10);
      // Slot 0 must now hold what used to be "C" (dreamAmount derived from 3000 FORGE)
      expect(page[0].dreamAmount).to.equal(3000n * ONE / 100n);
      // Slot 1 must still hold "B" (dreamAmount derived from 2000 FORGE), unmoved.
      expect(page[1].dreamAmount).to.equal(2000n * ONE / 100n);
    });

    it("lets the caller claim the shifted request using its NEW index after a swap-and-pop", async function () {
      const { forge, treasury } = await loadFixture(deployForgeFixture);

      await forge.connect(treasury).requestConversion(1000n * ONE); // A, index 0
      await forge.connect(treasury).requestConversion(2000n * ONE); // B, index 1
      await forge.connect(treasury).requestConversion(3000n * ONE); // C, index 2

      await time.increase(LOCK + 1);

      await forge.connect(treasury).claimConversion(0); // claims A; C moves to index 0

      // Now index 0 is "C" and index 1 is still "B". Claim both by their current index.
      await forge.connect(treasury).claimConversion(0); // claims C (was moved here)
      await forge.connect(treasury).claimConversion(0); // claims B (now the only / last entry)

      expect(await forge.getConversionQueueLength(treasury.address)).to.equal(0);
    });

    it("never runs out of gas / stays bounded: getPendingConversions works after many request+claim cycles", async function () {
      const { forge, treasury } = await loadFixture(deployForgeFixture);

      for (let i = 0; i < 10; i++) {
        await forge.connect(treasury).requestConversion(100n * ONE);
      }
      await time.increase(LOCK + 1);
      for (let i = 0; i < 10; i++) {
        // Always claim index 0; swap-and-pop keeps shrinking the queue from the front.
        await forge.connect(treasury).claimConversion(0);
      }

      expect(await forge.getConversionQueueLength(treasury.address)).to.equal(0);
      const [count, totalDream] = await forge.getPendingConversions(treasury.address);
      expect(count).to.equal(0);
      expect(totalDream).to.equal(0);
    });
  });

  // ==========================================================================
  // FC-03 — leaderless guilds via leaveGuild()
  // ==========================================================================
  describe("FC-03 — leaderless guilds via leaveGuild()", function () {
    async function fundUserFixture() {
      const base = await deployForgeFixture();
      const { forge, treasury, user1, user2 } = base;
      const GUILD_COST = await forge.GUILD_CREATION_COST();
      // Move enough FORGE from treasury's pre-mint to users so they can create/join guilds.
      await forge.connect(treasury).transfer(user1.address, GUILD_COST * 2n);
      await forge.connect(treasury).transfer(user2.address, GUILD_COST * 2n);
      return base;
    }

    it("reverts if the leader tries to leaveGuild() while other members remain", async function () {
      const { forge, user1, user2 } = await loadFixture(fundUserFixture);

      const tx = await forge.connect(user1).createGuild("Leaders");
      await tx.wait();
      const guildId = await forge.userGuild(user1.address);
      await forge.connect(user2).joinGuild(guildId);

      await expect(forge.connect(user1).leaveGuild()).to.be.revertedWith(
        "ForgeCoin: leader must transfer leadership or disband guild first"
      );
    });

    it("auto-disbands the guild when the leader is the LAST remaining member", async function () {
      const { forge, user1 } = await loadFixture(fundUserFixture);

      await forge.connect(user1).createGuild("SoloGuild");
      const guildId = await forge.userGuild(user1.address);

      await expect(forge.connect(user1).leaveGuild())
        .to.emit(forge, "GuildDisbanded")
        .withArgs(guildId);

      const info = await forge.getGuildInfo(guildId);
      expect(info.active).to.equal(false);
      expect(await forge.userGuild(user1.address)).to.equal(0);
    });

    it("allows the leader to leave after transferring leadership to a current member", async function () {
      const { forge, user1, user2 } = await loadFixture(fundUserFixture);

      await forge.connect(user1).createGuild("Transferable");
      const guildId = await forge.userGuild(user1.address);
      await forge.connect(user2).joinGuild(guildId);

      await expect(forge.connect(user1).transferGuildLeadership(user2.address))
        .to.emit(forge, "GuildLeadershipTransferred")
        .withArgs(guildId, user1.address, user2.address);

      await expect(forge.connect(user1).leaveGuild())
        .to.emit(forge, "GuildLeft")
        .withArgs(guildId, user1.address);

      const info = await forge.getGuildInfo(guildId);
      expect(info.leader).to.equal(user2.address);
      expect(info.active).to.equal(true);
    });

    it("disbandGuild() marks the guild inactive immediately, but the leader-lock in leaveGuild() is keyed off totalMembers, not active — so the leader still can't leaveGuild() until other members are gone", async function () {
      const { forge, user1, user2 } = await loadFixture(fundUserFixture);

      await forge.connect(user1).createGuild("Disbandable");
      const guildId = await forge.userGuild(user1.address);
      await forge.connect(user2).joinGuild(guildId);

      await expect(forge.connect(user1).disbandGuild())
        .to.emit(forge, "GuildDisbanded")
        .withArgs(guildId);

      let info = await forge.getGuildInfo(guildId);
      expect(info.active).to.equal(false);

      // Guild is inactive (no more guild bonuses), but leader still tied to it —
      // leaveGuild()'s leader-lock only checks totalMembers==1, not g.active.
      await expect(forge.connect(user1).leaveGuild()).to.be.revertedWith(
        "ForgeCoin: leader must transfer leadership or disband guild first"
      );

      // Once the other member leaves on their own, totalMembers drops to 1 and the
      // (already-disbanded) leader can finally leave too.
      await forge.connect(user2).leaveGuild();
      info = await forge.getGuildInfo(guildId);
      expect(info.totalMembers).to.equal(1);

      await expect(forge.connect(user1).leaveGuild()).to.not.be.reverted;
    });
  });

  // ==========================================================================
  // FC-04 — multiplicative stacking of bonuses (MAX_MULTIPLIER hard cap)
  // ==========================================================================
  describe("FC-04 — multiplicative stacking of bonuses", function () {
    it("clamps total reward to MAX_MULTIPLIER (5x) of the pre-bonus base reward even when other bonuses stack on top of a 5x season", async function () {
      const { forge, owner, treasury, earningContract, user1 } = await loadFixture(
        deployForgeFixture
      );

      // Start a 5x season (the maximum allowed).
      await forge.connect(owner).startSeason("Mega Season", 30 * DAY, 500);

      // First-ever activity call for this user already gets a +1% streak bonus
      // (lastActiveDay starts at 0, so `stats.lastActiveDay < day - 1` triggers streak=1).
      const baseReward = 10n * ONE; // ActivityType.Gaming baseReward=10 FORGE, units=1
      const maxReward = (baseReward * 500n) / 100n; // MAX_MULTIPLIER clamp = 5x base = 50 FORGE
      // Naive stacking (streak 1% then *5 season) would give 10.1 * 5 = 50.5 FORGE > cap.
      const uncappedWouldBe = (baseReward + (baseReward * 100n) / 10000n) * 500n / 100n;
      expect(uncappedWouldBe).to.be.gt(maxReward);

      const tx = await forge
        .connect(earningContract)
        .rewardActivity(user1.address, ActivityType.Gaming, 1);
      const receipt = await tx.wait();

      const event = receipt.logs
        .map((l) => {
          try {
            return forge.interface.parseLog(l);
          } catch {
            return null;
          }
        })
        .find((e) => e && e.name === "ActivityRewarded");

      expect(event.args.amount).to.equal(maxReward);
      expect(await forge.balanceOf(user1.address)).to.equal(maxReward);
    });

    it("does not clamp reward when no season/bonus stacking pushes it past MAX_MULTIPLIER", async function () {
      const { forge, earningContract, user1 } = await loadFixture(deployForgeFixture);

      // No season active, first-ever call: base 10 FORGE * (1 + 1% streak) = 10.1 FORGE,
      // well under the 5x=50 FORGE ceiling, so the clamp must NOT engage.
      const tx = await forge
        .connect(earningContract)
        .rewardActivity(user1.address, ActivityType.Gaming, 1);
      const receipt = await tx.wait();
      const event = receipt.logs
        .map((l) => {
          try {
            return forge.interface.parseLog(l);
          } catch {
            return null;
          }
        })
        .find((e) => e && e.name === "ActivityRewarded");

      const expected = (10n * ONE * 101n) / 100n; // 10 FORGE + 1% streak bonus
      expect(event.args.amount).to.equal(expected);
    });
  });

  // ==========================================================================
  // FC-05 — guild creation burn is an intentional, non-refundable sink
  // ==========================================================================
  describe("FC-05 — guild creation burn has no refund path (documented, not a code fix)", function () {
    it("burns GUILD_CREATION_COST FORGE on createGuild() and never mints it back on disbandGuild() or leaveGuild()", async function () {
      const { forge, treasury, user1 } = await loadFixture(deployForgeFixture);
      const GUILD_COST = await forge.GUILD_CREATION_COST();
      await forge.connect(treasury).transfer(user1.address, GUILD_COST * 2n);

      const supplyBefore = await forge.totalSupply();
      const balBefore = await forge.balanceOf(user1.address);

      await forge.connect(user1).createGuild("Sink");

      expect(await forge.totalSupply()).to.equal(supplyBefore - GUILD_COST);
      expect(await forge.balanceOf(user1.address)).to.equal(balBefore - GUILD_COST);

      await forge.connect(user1).disbandGuild();
      await forge.connect(user1).leaveGuild();

      // Balance/supply stay reduced permanently — no refund minted anywhere.
      expect(await forge.balanceOf(user1.address)).to.equal(balBefore - GUILD_COST);
      expect(await forge.totalSupply()).to.equal(supplyBefore - GUILD_COST);
    });
  });

  // ==========================================================================
  // Happy path — normal end-to-end usage must still work after the patch
  // ==========================================================================
  describe("Happy path", function () {
    it("earn -> join guild -> request conversion -> wait lock -> claim DREAM, end to end", async function () {
      const { forge, dream, treasury, earningContract, user1, user2 } = await loadFixture(
        deployForgeFixture
      );

      // 1. Earn FORGE through an authorized activity call.
      await forge.connect(earningContract).rewardActivity(user1.address, ActivityType.Gaming, 5);
      const earned = await forge.balanceOf(user1.address);
      expect(earned).to.be.gt(0);

      // 2. Fund user1 further from treasury so they clear the guild creation cost too.
      const GUILD_COST = await forge.GUILD_CREATION_COST();
      await forge.connect(treasury).transfer(user1.address, GUILD_COST);

      await forge.connect(user1).createGuild("Adventurers");
      const guildId = await forge.userGuild(user1.address);
      await forge.connect(user2).joinGuild(guildId);
      const info = await forge.getGuildInfo(guildId);
      expect(info.totalMembers).to.equal(2);

      // 3. Request + claim a DREAM conversion (using treasury's large pre-mint balance).
      await forge.connect(treasury).requestConversion(1000n * ONE);
      const [pendingCount, pendingDream] = await forge.getPendingConversions(treasury.address);
      expect(pendingCount).to.equal(1);
      expect(pendingDream).to.equal(10n * ONE); // 1000 FORGE / conversionRate(100)

      await time.increase(LOCK + 1);

      const dreamBefore = await dream.balanceOf(treasury.address);
      await expect(forge.connect(treasury).claimConversion(0))
        .to.emit(forge, "ConversionClaimed")
        .withArgs(treasury.address, 10n * ONE);
      const dreamAfter = await dream.balanceOf(treasury.address);
      expect(dreamAfter - dreamBefore).to.equal(10n * ONE);

      // 4. Unlock an achievement and confirm it's reflected.
      await forge.connect(earningContract).unlockAchievement(user1.address, 1);
      expect(await forge.hasAchievement(user1.address, 1)).to.equal(true);
    });
  });

  // ==========================================================================
  // Invariants
  // ==========================================================================
  describe("Invariants", function () {
    it("totalSupply never exceeds MAX_SUPPLY across many rewardActivity calls", async function () {
      const { forge, earningContract, user1, user2, user3 } = await loadFixture(
        deployForgeFixture
      );
      const MAX_SUPPLY = await forge.MAX_SUPPLY();

      for (let i = 0; i < 5; i++) {
        await forge.connect(earningContract).rewardActivity(user1.address, ActivityType.Gaming, 3);
        await forge.connect(earningContract).rewardActivity(user2.address, ActivityType.CommunityWork, 2);
        await forge.connect(earningContract).rewardActivity(user3.address, ActivityType.Referral, 1);
        await time.increase(DAY);
      }

      expect(await forge.totalSupply()).to.be.lte(MAX_SUPPLY);
    });

    it("userStats.totalEarned is monotonically non-decreasing per user", async function () {
      const { forge, earningContract, user1 } = await loadFixture(deployForgeFixture);

      let prev = 0n;
      for (let i = 0; i < 4; i++) {
        await forge.connect(earningContract).rewardActivity(user1.address, ActivityType.Gaming, 1);
        const stats = await forge.userStats(user1.address);
        expect(stats.totalEarned).to.be.gte(prev);
        prev = stats.totalEarned;
        await time.increase(DAY);
      }
    });

    it("a conversion request can never be claimed twice (swap-and-pop removal prevents double-claim)", async function () {
      const { forge, treasury } = await loadFixture(deployForgeFixture);

      await forge.connect(treasury).requestConversion(1000n * ONE);
      await time.increase(LOCK + 1);

      await forge.connect(treasury).claimConversion(0);
      // Queue is now empty; index 0 is out of bounds.
      await expect(forge.connect(treasury).claimConversion(0)).to.be.revertedWith(
        "Invalid index"
      );
    });

    it("conversion queue length only ever shrinks on claim, never grows unbounded from claimed tombstones", async function () {
      const { forge, treasury } = await loadFixture(deployForgeFixture);

      for (let i = 0; i < 5; i++) {
        await forge.connect(treasury).requestConversion(100n * ONE);
      }
      expect(await forge.getConversionQueueLength(treasury.address)).to.equal(5);

      await time.increase(LOCK + 1);
      await forge.connect(treasury).claimConversion(0);
      expect(await forge.getConversionQueueLength(treasury.address)).to.equal(4);
      await forge.connect(treasury).claimConversion(0);
      expect(await forge.getConversionQueueLength(treasury.address)).to.equal(3);
    });
  });
});
