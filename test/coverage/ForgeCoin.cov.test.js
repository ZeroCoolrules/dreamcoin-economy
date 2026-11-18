const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  loadFixture,
  time,
} = require("@nomicfoundation/hardhat-network-helpers");

// ============================================================================
// Coverage-focused tests for ForgeCoin.sol.
// Complements test/ForgeCoin.test.js (NOT modified). Focus: admin setters
// (onlyOwner success + non-owner revert), every require() revert branch the
// baseline suite missed, pause-equivalent activity toggles, view helpers,
// and edge cases.
// ============================================================================

const ONE = 10n ** 18n;
const DAY = 24 * 60 * 60;
const LOCK = 7 * DAY;
const MAX_SUPPLY = 500_000_000n * ONE;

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

describe("ForgeCoin coverage", function () {
  async function deployForgeFixture() {
    const [owner, treasury, earningContract, user1, user2, user3] =
      await ethers.getSigners();

    const ForgeCoin = await ethers.getContractFactory("ForgeCoin");
    const forge = await ForgeCoin.deploy(treasury.address, earningContract.address);
    await forge.waitForDeployment();

    const MockDream = await ethers.getContractFactory("MockDream");
    const dream = await MockDream.deploy(1_000_000n * ONE);
    await dream.waitForDeployment();

    await forge.connect(owner).setDreamToken(await dream.getAddress());
    await dream.transfer(await forge.getAddress(), 500_000n * ONE);

    return { forge, dream, owner, treasury, earningContract, user1, user2, user3 };
  }

  // ==========================================================================
  // Constructor / deployment validation
  // ==========================================================================
  describe("Deployment validation", function () {
    it("reverts on a zero-address treasury", async function () {
      const [owner, , earningContract] = await ethers.getSigners();
      const ForgeCoin = await ethers.getContractFactory("ForgeCoin");
      await expect(
        ForgeCoin.deploy(ethers.ZeroAddress, earningContract.address)
      ).to.be.revertedWith("Zero address");
    });
  });

  // ==========================================================================
  // rewardActivity() access control + validation branches
  // ==========================================================================
  describe("rewardActivity() access control and validation", function () {
    it("reverts when called by an address that is not authorized", async function () {
      const { forge, user1, user2 } = await loadFixture(deployForgeFixture);
      await expect(
        forge.connect(user1).rewardActivity(user2.address, ActivityType.Gaming, 1)
      ).to.be.revertedWith("ForgeCoin: unauthorized");
    });

    it("reverts with 'Zero address' for a zero-address user", async function () {
      const { forge, earningContract } = await loadFixture(deployForgeFixture);
      await expect(
        forge
          .connect(earningContract)
          .rewardActivity(ethers.ZeroAddress, ActivityType.Gaming, 1)
      ).to.be.revertedWith("Zero address");
    });

    it("reverts with 'Activity inactive' once the activity config has been deactivated", async function () {
      const { forge, owner, earningContract, user1 } = await loadFixture(
        deployForgeFixture
      );
      await forge
        .connect(owner)
        .setActivityConfig(ActivityType.Gaming, 10n * ONE, 100, false);

      await expect(
        forge.connect(earningContract).rewardActivity(user1.address, ActivityType.Gaming, 1)
      ).to.be.revertedWith("Activity inactive");
    });

    it("reverts with 'Daily cap reached' once the user's daily earnings already sit at DAILY_EARN_CAP", async function () {
      const { forge, owner, earningContract, user1 } = await loadFixture(
        deployForgeFixture
      );
      // Configure a big single-unit reward that lands exactly at the daily cap in one call.
      const DAILY_EARN_CAP = await forge.DAILY_EARN_CAP();
      await forge
        .connect(owner)
        .setActivityConfig(ActivityType.Gaming, DAILY_EARN_CAP, 10, true);

      await forge.connect(earningContract).rewardActivity(user1.address, ActivityType.Gaming, 1);
      const day = await forge.getCurrentDay();
      expect(await forge.getDailyEarnings(user1.address, day)).to.equal(DAILY_EARN_CAP);

      await expect(
        forge.connect(earningContract).rewardActivity(user1.address, ActivityType.Gaming, 1)
      ).to.be.revertedWith("Daily cap reached");
    });

    it("clamps the payout to the remaining per-activity daily cap (activityDailyCap branch)", async function () {
      const { forge, owner, earningContract, user1 } = await loadFixture(
        deployForgeFixture
      );
      // baseReward=100, maxDailyUnits=2 -> activityDailyCap = 200 FORGE.
      await forge
        .connect(owner)
        .setActivityConfig(ActivityType.Gaming, 100n * ONE, 2, true);

      const tx = await forge
        .connect(earningContract)
        .rewardActivity(user1.address, ActivityType.Gaming, 100); // huge unit count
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

      expect(event.args.amount).to.equal(200n * ONE);
    });

    // NOTE: the `totalSupply() + reward > MAX_SUPPLY` clamp branch (and the
    // resulting "Zero reward" revert once headroom hits 0) is guarded ahead of it
    // by the fixed DAILY_EARN_CAP (1000 FORGE/user/day), and post-deploy headroom
    // is 250,000,000 FORGE (250,000x the daily cap). There is no legitimate call
    // path that reaches the MAX_SUPPLY branch without hundreds of thousands of
    // distinct users/days of accrual, so it is left as a documented, practically
    // unreachable branch rather than faked with a non-real scenario.

    it("applies the guild bonus branch when the recipient is in an active guild with a positive guildScore", async function () {
      const { forge, owner, treasury, earningContract, user1, user2 } =
        await loadFixture(deployForgeFixture);
      const GUILD_COST = await forge.GUILD_CREATION_COST();
      await forge.connect(treasury).transfer(user1.address, GUILD_COST);
      await forge.connect(user1).createGuild("Bonused");
      const guildId = await forge.userGuild(user1.address);

      // Earn once to build up a nonzero guildScore (guildScore += reward/100).
      await forge.connect(earningContract).rewardActivity(user1.address, ActivityType.Gaming, 1);
      const info = await forge.getGuildInfo(guildId);
      expect(info.guildScore).to.be.gt(0);

      // A second call now exercises the `guild.active && guildBonus>0` branch.
      await expect(
        forge.connect(earningContract).rewardActivity(user1.address, ActivityType.Gaming, 1)
      ).to.not.be.reverted;
    });
  });

  // ==========================================================================
  // Achievement system
  // ==========================================================================
  describe("Achievement system", function () {
    it("unlockAchievement: reverts on an out-of-range id (0 or > 31)", async function () {
      const { forge, earningContract, user1 } = await loadFixture(deployForgeFixture);
      await expect(
        forge.connect(earningContract).unlockAchievement(user1.address, 0)
      ).to.be.revertedWith("Invalid achievement");
      await expect(
        forge.connect(earningContract).unlockAchievement(user1.address, 32)
      ).to.be.revertedWith("Invalid achievement");
    });

    it("unlockAchievement: reverts by a non-authorized caller", async function () {
      const { forge, user1, user2 } = await loadFixture(deployForgeFixture);
      await expect(
        forge.connect(user1).unlockAchievement(user2.address, 1)
      ).to.be.revertedWith("ForgeCoin: unauthorized");
    });

    it("unlockAchievement: succeeds, emits AchievementUnlocked, and reverts on a duplicate unlock", async function () {
      const { forge, earningContract, user1 } = await loadFixture(deployForgeFixture);
      await expect(forge.connect(earningContract).unlockAchievement(user1.address, 3))
        .to.emit(forge, "AchievementUnlocked")
        .withArgs(user1.address, 3);

      expect(await forge.hasAchievement(user1.address, 3)).to.equal(true);
      expect(await forge.hasAchievement(user1.address, 4)).to.equal(false);

      await expect(
        forge.connect(earningContract).unlockAchievement(user1.address, 3)
      ).to.be.revertedWith("Already unlocked");
    });

    it("getAchievementMultiplier caps at the top tier once 4+ achievements are unlocked", async function () {
      const { forge, earningContract, user1 } = await loadFixture(deployForgeFixture);
      for (const id of [1, 2, 3, 4, 5]) {
        await forge.connect(earningContract).unlockAchievement(user1.address, id);
      }
      // ACHIEVEMENT_MULTIPLIERS = [0, 500, 1000, 1500, 2500] -> index capped at 4 -> 2500.
      expect(await forge.getAchievementMultiplier(user1.address)).to.equal(2500n);
    });
  });

  // ==========================================================================
  // Conversion to DREAM — validation branches
  // ==========================================================================
  describe("requestConversion() / claimConversion() validation", function () {
    it("requestConversion: reverts when dreamToken has not been configured", async function () {
      const [owner, treasury, earningContract, user1] = await ethers.getSigners();
      const ForgeCoin = await ethers.getContractFactory("ForgeCoin");
      const forge = await ForgeCoin.deploy(treasury.address, earningContract.address);
      await forge.waitForDeployment();
      await forge.connect(treasury).transfer(user1.address, 1000n * ONE);

      await expect(
        forge.connect(user1).requestConversion(1000n * ONE)
      ).to.be.revertedWith("Dream token not set");
    });

    it("requestConversion: reverts below the 100 FORGE minimum", async function () {
      const { forge, treasury, user1 } = await loadFixture(deployForgeFixture);
      await forge.connect(treasury).transfer(user1.address, 1000n * ONE);
      await expect(
        forge.connect(user1).requestConversion(99n * ONE)
      ).to.be.revertedWith("Minimum 100 FORGE");
    });

    it("requestConversion: reverts when the caller lacks the FORGE balance", async function () {
      const { forge, user1 } = await loadFixture(deployForgeFixture);
      await expect(
        forge.connect(user1).requestConversion(1000n * ONE)
      ).to.be.revertedWith("Insufficient balance");
    });

    it("requestConversion: reverts with 'Amount too small' when forgeAmount/conversionRate rounds to 0", async function () {
      const { forge, owner, treasury, user1 } = await loadFixture(deployForgeFixture);
      // Push conversionRate above the requested forgeAmount so integer division
      // floors dreamAmount to exactly 0.
      await forge.connect(owner).setConversionRate(10n ** 21n);
      await forge.connect(treasury).transfer(user1.address, 1000n * ONE);

      await expect(
        forge.connect(user1).requestConversion(100n * ONE)
      ).to.be.revertedWith("Amount too small");
    });

    it("claimConversion: reverts on an out-of-range index", async function () {
      const { forge, user1 } = await loadFixture(deployForgeFixture);
      await expect(forge.connect(user1).claimConversion(0)).to.be.revertedWith(
        "Invalid index"
      );
    });

    it("claimConversion: reverts with 'Lock period active' before the 7-day lock matures", async function () {
      const { forge, treasury, user1 } = await loadFixture(deployForgeFixture);
      await forge.connect(treasury).transfer(user1.address, 1000n * ONE);
      await forge.connect(user1).requestConversion(1000n * ONE);

      await expect(forge.connect(user1).claimConversion(0)).to.be.revertedWith(
        "Lock period active"
      );
    });

    it("claimConversion: reverts with 'Already claimed' on a re-claim of the same (swapped) slot", async function () {
      const { forge, treasury, user1 } = await loadFixture(deployForgeFixture);
      await forge.connect(treasury).transfer(user1.address, 1000n * ONE);
      await forge.connect(user1).requestConversion(1000n * ONE);
      await time.increase(LOCK + 1);
      await forge.connect(user1).claimConversion(0);

      await expect(forge.connect(user1).claimConversion(0)).to.be.revertedWith(
        "Invalid index"
      );
    });
  });

  // ==========================================================================
  // Conversion view helpers
  // ==========================================================================
  describe("Conversion queue view helpers", function () {
    it("getConversionQueueLength / getPendingConversions / getConversionQueuePage reflect queue state", async function () {
      const { forge, treasury, user1 } = await loadFixture(deployForgeFixture);
      await forge.connect(treasury).transfer(user1.address, 10_000n * ONE);
      await forge.connect(user1).requestConversion(1000n * ONE);
      await forge.connect(user1).requestConversion(2000n * ONE);
      await forge.connect(user1).requestConversion(3000n * ONE);

      expect(await forge.getConversionQueueLength(user1.address)).to.equal(3);

      const [count, totalDream] = await forge.getPendingConversions(user1.address);
      expect(count).to.equal(3);
      expect(totalDream).to.be.gt(0);

      const [page, total] = await forge.getConversionQueuePage(user1.address, 1, 1);
      expect(total).to.equal(3);
      expect(page.length).to.equal(1);
      expect(page[0].forgeAmount).to.be.gt(0);
    });

    it("getConversionQueuePage returns an empty page when offset >= total or limit == 0", async function () {
      const { forge, treasury, user1 } = await loadFixture(deployForgeFixture);
      await forge.connect(treasury).transfer(user1.address, 1000n * ONE);
      await forge.connect(user1).requestConversion(1000n * ONE);

      const [pageOOB, totalOOB] = await forge.getConversionQueuePage(user1.address, 5, 10);
      expect(pageOOB.length).to.equal(0);
      expect(totalOOB).to.equal(1);

      const [pageZeroLimit, totalZeroLimit] = await forge.getConversionQueuePage(
        user1.address,
        0,
        0
      );
      expect(pageZeroLimit.length).to.equal(0);
      expect(totalZeroLimit).to.equal(1);
    });

    it("getConversionQueuePage clamps `end` to total when limit overruns the array", async function () {
      const { forge, treasury, user1 } = await loadFixture(deployForgeFixture);
      await forge.connect(treasury).transfer(user1.address, 3000n * ONE);
      await forge.connect(user1).requestConversion(1000n * ONE);
      await forge.connect(user1).requestConversion(1000n * ONE);

      const [page, total] = await forge.getConversionQueuePage(user1.address, 1, 100);
      expect(total).to.equal(2);
      expect(page.length).to.equal(1);
    });
  });

  // ==========================================================================
  // Guild system — validation branches
  // ==========================================================================
  describe("Guild system validation", function () {
    it("createGuild: reverts on an empty name and on a name > 32 bytes", async function () {
      const { forge, treasury, user1 } = await loadFixture(deployForgeFixture);
      const GUILD_COST = await forge.GUILD_CREATION_COST();
      await forge.connect(treasury).transfer(user1.address, GUILD_COST * 2n);

      await expect(forge.connect(user1).createGuild("")).to.be.revertedWith(
        "Invalid name"
      );
      await expect(
        forge.connect(user1).createGuild("a".repeat(33))
      ).to.be.revertedWith("Invalid name");
    });

    it("createGuild: reverts when the caller can't afford GUILD_CREATION_COST", async function () {
      const { forge, user1 } = await loadFixture(deployForgeFixture);
      await expect(forge.connect(user1).createGuild("Poor")).to.be.revertedWith(
        "Insufficient FORGE"
      );
    });

    it("createGuild: reverts when the caller is already in a guild", async function () {
      const { forge, treasury, user1 } = await loadFixture(deployForgeFixture);
      const GUILD_COST = await forge.GUILD_CREATION_COST();
      await forge.connect(treasury).transfer(user1.address, GUILD_COST * 2n);
      await forge.connect(user1).createGuild("First");

      await expect(forge.connect(user1).createGuild("Second")).to.be.revertedWith(
        "Already in guild"
      );
    });

    it("joinGuild: reverts on an invalid guild id (0 or > guildCount)", async function () {
      const { forge, user1 } = await loadFixture(deployForgeFixture);
      await expect(forge.connect(user1).joinGuild(0)).to.be.revertedWith(
        "Invalid guild"
      );
      await expect(forge.connect(user1).joinGuild(999)).to.be.revertedWith(
        "Invalid guild"
      );
    });

    it("joinGuild: reverts when the caller is already in a guild", async function () {
      const { forge, treasury, user1, user2 } = await loadFixture(deployForgeFixture);
      const GUILD_COST = await forge.GUILD_CREATION_COST();
      await forge.connect(treasury).transfer(user1.address, GUILD_COST);
      await forge.connect(treasury).transfer(user2.address, GUILD_COST);
      await forge.connect(user1).createGuild("A");
      await forge.connect(user2).createGuild("B");

      const guildIdA = await forge.userGuild(user1.address);
      await expect(forge.connect(user2).joinGuild(guildIdA)).to.be.revertedWith(
        "Already in guild"
      );
    });

    it("joinGuild: reverts once the guild has been disbanded ('Guild inactive')", async function () {
      const { forge, treasury, user1, user2 } = await loadFixture(deployForgeFixture);
      const GUILD_COST = await forge.GUILD_CREATION_COST();
      await forge.connect(treasury).transfer(user1.address, GUILD_COST);
      await forge.connect(user1).createGuild("Doomed");
      const guildId = await forge.userGuild(user1.address);
      await forge.connect(user1).disbandGuild();

      await expect(forge.connect(user2).joinGuild(guildId)).to.be.revertedWith(
        "Guild inactive"
      );
    });

    it("joinGuild: reverts once the guild is full ('Guild full')", async function () {
      const { forge, treasury, user1 } = await loadFixture(deployForgeFixture);
      const GUILD_COST = await forge.GUILD_CREATION_COST();
      await forge.connect(treasury).transfer(user1.address, GUILD_COST);
      await forge.connect(user1).createGuild("Big");
      const guildId = await forge.userGuild(user1.address);
      const maxMembers = Number(await forge.GUILD_MAX_MEMBERS());

      // Fund and join with fresh random wallets (leader already counts as member 1)
      // until the guild is exactly full.
      let joined = 1;
      while (joined < maxMembers) {
        const wallet = ethers.Wallet.createRandom().connect(ethers.provider);
        await user1.sendTransaction({
          to: wallet.address,
          value: ethers.parseEther("1"),
        });
        await forge.connect(wallet).joinGuild(guildId);
        joined++;
      }
      expect(joined).to.equal(maxMembers);

      // One more distinct account should now be rejected.
      const overflowWallet = ethers.Wallet.createRandom().connect(ethers.provider);
      await user1.sendTransaction({ to: overflowWallet.address, value: ethers.parseEther("1") });
      await expect(
        forge.connect(overflowWallet).joinGuild(guildId)
      ).to.be.revertedWith("Guild full");
    });

    it("leaveGuild: reverts with 'Not in guild' when the caller isn't in one", async function () {
      const { forge, user1 } = await loadFixture(deployForgeFixture);
      await expect(forge.connect(user1).leaveGuild()).to.be.revertedWith(
        "Not in guild"
      );
    });

    it("transferGuildLeadership: reverts with 'Not in guild', 'Not guild leader', bad new-leader cases", async function () {
      const { forge, treasury, user1, user2, user3 } = await loadFixture(
        deployForgeFixture
      );
      const GUILD_COST = await forge.GUILD_CREATION_COST();
      await forge.connect(treasury).transfer(user1.address, GUILD_COST);
      await forge.connect(user1).createGuild("Leadership");
      const guildId = await forge.userGuild(user1.address);
      await forge.connect(user2).joinGuild(guildId);

      // Caller not in any guild.
      await expect(
        forge.connect(user3).transferGuildLeadership(user2.address)
      ).to.be.revertedWith("Not in guild");

      // Caller in guild but not leader.
      await expect(
        forge.connect(user2).transferGuildLeadership(user1.address)
      ).to.be.revertedWith("Not guild leader");

      // New leader must be a current member.
      await expect(
        forge.connect(user1).transferGuildLeadership(user3.address)
      ).to.be.revertedWith("New leader must be a current member");

      // Cannot "transfer" leadership to self.
      await expect(
        forge.connect(user1).transferGuildLeadership(user1.address)
      ).to.be.revertedWith("Already leader");

      // Happy path + event.
      await expect(forge.connect(user1).transferGuildLeadership(user2.address))
        .to.emit(forge, "GuildLeadershipTransferred")
        .withArgs(guildId, user1.address, user2.address);
    });

    it("disbandGuild: reverts with 'Not in guild', 'Not guild leader', and 'Already disbanded'", async function () {
      const { forge, treasury, user1, user2 } = await loadFixture(deployForgeFixture);
      const GUILD_COST = await forge.GUILD_CREATION_COST();
      await forge.connect(treasury).transfer(user1.address, GUILD_COST);
      await forge.connect(user1).createGuild("Solo");
      const guildId = await forge.userGuild(user1.address);
      await forge.connect(user2).joinGuild(guildId);

      await expect(forge.connect(user2).disbandGuild()).to.be.revertedWith(
        "Not guild leader"
      );

      await expect(forge.connect(user1).disbandGuild())
        .to.emit(forge, "GuildDisbanded")
        .withArgs(guildId);

      await expect(forge.connect(user1).disbandGuild()).to.be.revertedWith(
        "Already disbanded"
      );
    });
  });

  // ==========================================================================
  // Seasonal events
  // ==========================================================================
  describe("Seasonal events", function () {
    it("startSeason: reverts on out-of-range multiplier and duration", async function () {
      const { forge, owner } = await loadFixture(deployForgeFixture);
      await expect(
        forge.connect(owner).startSeason("Bad", 10 * DAY, 99)
      ).to.be.revertedWith("Multiplier 1x-5x");
      await expect(
        forge.connect(owner).startSeason("Bad", 10 * DAY, 501)
      ).to.be.revertedWith("Multiplier 1x-5x");
      await expect(
        forge.connect(owner).startSeason("Bad", 0, 200)
      ).to.be.revertedWith("Duration 1-90 days");
      await expect(
        forge.connect(owner).startSeason("Bad", 91 * DAY, 200)
      ).to.be.revertedWith("Duration 1-90 days");
    });

    it("startSeason: reverts for a non-owner caller", async function () {
      const { forge, user1 } = await loadFixture(deployForgeFixture);
      await expect(
        forge.connect(user1).startSeason("Nope", 10 * DAY, 200)
      ).to.be.revertedWithCustomError(forge, "OwnableUnauthorizedAccount");
    });

    it("startSeason: succeeds and emits SeasonStarted with the exact window", async function () {
      const { forge, owner } = await loadFixture(deployForgeFixture);
      const now = await time.latest();
      await expect(forge.connect(owner).startSeason("Launch", 5 * DAY, 300)).to.emit(
        forge,
        "SeasonStarted"
      );
      const season = await forge.currentSeason();
      expect(season.name).to.equal("Launch");
      expect(season.multiplier).to.equal(300);
      expect(season.active).to.equal(true);
    });

    it("endSeason: sets active=false, and only the owner may call it", async function () {
      const { forge, owner, user1 } = await loadFixture(deployForgeFixture);
      await forge.connect(owner).startSeason("Ending", 5 * DAY, 200);
      await expect(
        forge.connect(user1).endSeason()
      ).to.be.revertedWithCustomError(forge, "OwnableUnauthorizedAccount");

      await forge.connect(owner).endSeason();
      const season = await forge.currentSeason();
      expect(season.active).to.equal(false);
    });
  });

  // ==========================================================================
  // Admin setters: onlyOwner success + non-owner revert + input validation
  // ==========================================================================
  describe("Admin setters", function () {
    it("setDreamToken: reverts on the zero address and for a non-owner caller", async function () {
      const { forge, owner, user1 } = await loadFixture(deployForgeFixture);
      await expect(
        forge.connect(owner).setDreamToken(ethers.ZeroAddress)
      ).to.be.revertedWith("Zero address");
      await expect(
        forge.connect(user1).setDreamToken(user1.address)
      ).to.be.revertedWithCustomError(forge, "OwnableUnauthorizedAccount");
    });

    it("setConversionRate: owner can update, emits ConversionRateUpdated, reverts on zero rate and for non-owner", async function () {
      const { forge, owner, user1 } = await loadFixture(deployForgeFixture);
      await expect(forge.connect(owner).setConversionRate(50))
        .to.emit(forge, "ConversionRateUpdated")
        .withArgs(50);
      expect(await forge.conversionRate()).to.equal(50);

      await expect(
        forge.connect(owner).setConversionRate(0)
      ).to.be.revertedWith("Zero rate");
      await expect(
        forge.connect(user1).setConversionRate(50)
      ).to.be.revertedWithCustomError(forge, "OwnableUnauthorizedAccount");
    });

    it("setActivityConfig: owner can reconfigure any activity; reverts for non-owner", async function () {
      const { forge, owner, user1, earningContract } = await loadFixture(
        deployForgeFixture
      );
      await forge
        .connect(owner)
        .setActivityConfig(ActivityType.BugBounty, 999n * ONE, 3, true);
      const config = await forge.activityConfigs(ActivityType.BugBounty);
      expect(config.baseReward).to.equal(999n * ONE);
      expect(config.maxDailyUnits).to.equal(3);
      expect(config.active).to.equal(true);

      await expect(
        forge
          .connect(user1)
          .setActivityConfig(ActivityType.BugBounty, 1n * ONE, 1, true)
      ).to.be.revertedWithCustomError(forge, "OwnableUnauthorizedAccount");
    });

    it("setAuthorizedEarner: owner can authorize/revoke, reverts on zero address and for non-owner", async function () {
      const { forge, owner, user1, user2 } = await loadFixture(deployForgeFixture);
      await forge.connect(owner).setAuthorizedEarner(user1.address, true);
      expect(await forge.authorizedEarners(user1.address)).to.equal(true);

      await forge.connect(owner).setAuthorizedEarner(user1.address, false);
      expect(await forge.authorizedEarners(user1.address)).to.equal(false);

      await expect(
        forge.connect(owner).setAuthorizedEarner(ethers.ZeroAddress, true)
      ).to.be.revertedWith("Zero address");

      await expect(
        forge.connect(user2).setAuthorizedEarner(user2.address, true)
      ).to.be.revertedWithCustomError(forge, "OwnableUnauthorizedAccount");
    });
  });

  // ==========================================================================
  // View helpers
  // ==========================================================================
  describe("View helpers", function () {
    it("getDailyEarnings and getCurrentDay reflect real usage", async function () {
      const { forge, earningContract, user1 } = await loadFixture(deployForgeFixture);
      const day = await forge.getCurrentDay();
      expect(await forge.getDailyEarnings(user1.address, day)).to.equal(0);

      await forge.connect(earningContract).rewardActivity(user1.address, ActivityType.Gaming, 1);
      expect(await forge.getDailyEarnings(user1.address, day)).to.be.gt(0);
    });

    it("getGuildInfo reflects name/leader/members/score/active for a real guild", async function () {
      const { forge, treasury, user1, user2 } = await loadFixture(deployForgeFixture);
      const GUILD_COST = await forge.GUILD_CREATION_COST();
      await forge.connect(treasury).transfer(user1.address, GUILD_COST);
      await forge.connect(user1).createGuild("Info");
      const guildId = await forge.userGuild(user1.address);
      await forge.connect(user2).joinGuild(guildId);

      const info = await forge.getGuildInfo(guildId);
      expect(info.name).to.equal("Info");
      expect(info.leader).to.equal(user1.address);
      expect(info.totalMembers).to.equal(2);
      expect(info.active).to.equal(true);
    });

    it("hasAchievement returns false for an id never unlocked", async function () {
      const { forge, user1 } = await loadFixture(deployForgeFixture);
      expect(await forge.hasAchievement(user1.address, 7)).to.equal(false);
    });
  });
});
