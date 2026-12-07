// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol"; // FIX FC-01
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol"; // FIX FC-01
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol"; // FIX: OZ v5 moved ReentrancyGuard to utils/

/**
 * @title ForgeCoin (FORGE)
 * @notice Proof-of-Participation work token — Earn by contributing to the ecosystem
 * @dev Users earn FORGE through verifiable on-chain activities, convertible to other tokens
 *
 * Tokenomics:
 * - Max Supply: 500,000,000 FORGE
 * - Earned through: Gaming, creating content, referrals, bug bounties, community work
 * - Convertible: FORGE can be converted to DREAM at a dynamic rate
 * - Burn: Excess FORGE from conversions is burned (deflationary pressure)
 * - No ICO/Fair Launch: 100% earned through participation
 *
 * Unique Features:
 * - Achievement NFTs boost earning multipliers
 * - Guild system for collaborative earning
 * - Daily/weekly earning caps (anti-sybil)
 * - Convert-to-DREAM bridge with dynamic pricing
 * - Seasonal events with 2x-5x rewards
 *
 * ---------------------------------------------------------------------------
 * SECURITY FIX LOG (post-audit patch)
 * ---------------------------------------------------------------------------
 * FC-01 (CRITICAL): claimConversion() moved DREAM with a raw low-level `.call` and
 *   only checked the outer call succeeded, not the ERC20 boolean return value — a
 *   token returning `false` instead of reverting would let a user burn FORGE and get
 *   nothing back. Fixed with OpenZeppelin SafeERC20.safeTransfer(), which reverts on
 *   both call failure and a false/missing return value.
 * FC-02 (HIGH): conversionQueue entries were never removed after being claimed, so
 *   getPendingConversions() would eventually run out of gas for active users. Fixed
 *   with swap-and-pop removal in claimConversion() plus a new paginated accessor,
 *   getConversionQueuePage(offset, limit).
 * FC-03 (MEDIUM): a guild leader could call leaveGuild() with no restriction, leaving
 *   the guild leaderless while other members remained. Fixed: the leader must either
 *   transfer leadership (transferGuildLeadership) or disband the guild
 *   (disbandGuild) before leaving; leaveGuild() now only auto-disbands when the
 *   leader is the last remaining member.
 * FC-04 (MEDIUM): streak/achievement/guild bonuses stack additively and the seasonal
 *   bonus then multiplies the whole thing, so a maxed-out user during a 5x season
 *   could exceed 10x the base reward. Fixed with a hard MAX_MULTIPLIER cap (5x) on
 *   the ratio between the final reward and the pre-bonus base reward.
 * FC-05 (LOW): createGuild() burns GUILD_CREATION_COST FORGE with no refund path.
 *   This is an intentional deflationary sink (documented below); no code change —
 *   re-minting on disband would undermine the burn-based tokenomics and MAX_SUPPLY
 *   accounting described above.
 * ---------------------------------------------------------------------------
 */
contract ForgeCoin is ERC20, ERC20Burnable, ERC20Permit, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20; // FIX FC-01

    // ============ Constants ============
    uint256 public constant MAX_SUPPLY = 500_000_000 * 10**18;
    uint256 public constant DAILY_EARN_CAP = 1000 * 10**18; // 1000 FORGE per day per user
    uint256 public constant CONVERSION_BURN_RATE = 5000; // 50% burned when converting to DREAM
    uint256 public constant CONVERSION_LOCK_DAYS = 7;
    uint256 public constant DENOMINATOR = 10000;
    // FIX FC-04: hard cap on the combined streak + achievement + guild + season
    // multiplier, expressed the same way `currentSeason.multiplier` is (100 = 1x).
    uint256 public constant MAX_MULTIPLIER = 500; // 5x absolute ceiling on total reward

    // ============ Earning Categories ============
    enum ActivityType {
        Gaming,           // Playing ecosystem games
        ContentCreation,  // Creating guides, videos, art
        Referral,         // Bringing new users
        BugBounty,        // Finding vulnerabilities
        CommunityWork,    // Moderation, support
        StakingBoost,     // Boosting other token staking
        GovernanceVote,   // Participating in governance
        LiquidityProvision // Providing liquidity
    }

    struct ActivityConfig {
        uint256 baseReward;     // Base FORGE per unit
        uint256 maxDailyUnits;  // Daily cap in units
        bool active;
    }

    mapping(ActivityType => ActivityConfig) public activityConfigs;

    // ============ User State ============
    struct UserStats {
        uint256 totalEarned;
        uint256 totalConverted;
        uint256 currentStreak;    // Consecutive days active
        uint256 lastActiveDay;
        uint256 achievements;     // Bitmask of achievements
    }

    mapping(address => UserStats) public userStats;
    mapping(address => mapping(uint256 => uint256)) public dailyEarnings; // user => day => amount

    // ============ Achievement System ============
    // Achievements boost earning multiplier by 5-25%
    // SH-04 (SOLHINT-TRIAGE.md): public getter name is ABI; not renamed pre-audit
    // solhint-disable-next-line var-name-mixedcase
    uint256[] public ACHIEVEMENT_MULTIPLIERS =[0, 500, 1000, 1500, 2500]; // 0%, 5%, 10%, 15%, 25%

    // ============ Guild System ============
    struct Guild {
        string name;
        address leader;
        uint256 totalMembers;
        uint256 guildScore;
        bool active;
        mapping(address => bool) members;
        mapping(address => uint256) memberContributions;
    }

    mapping(uint256 => Guild) public guilds;
    mapping(address => uint256) public userGuild;
    uint256 public guildCount;
    uint256 public constant GUILD_MAX_MEMBERS = 50;
    // FIX FC-05: intentional deflationary sink — burned on guild creation, not refunded.
    // See disbandGuild()/leaveGuild() for the leadership-safety rules around this cost.
    uint256 public constant GUILD_CREATION_COST = 10000 * 10**18; // 10k FORGE

    // ============ Conversion to DREAM ============
    struct ConversionRequest {
        uint256 forgeAmount;
        uint256 dreamAmount;
        uint256 requestTime;
        bool claimed;
    }

    mapping(address => ConversionRequest[]) public conversionQueue;
    address public dreamToken; // DREAM token address for conversion
    uint256 public conversionRate = 100; // 100 FORGE = 1 DREAM (adjustable)

    // ============ Seasonal Events ============
    struct Season {
        string name;
        uint256 startTime;
        uint256 endTime;
        uint256 multiplier; // 200 = 2x
        bool active;
    }

    Season public currentSeason;

    // ============ Authorized Earners ============
    mapping(address => bool) public authorizedEarners;

    // ============ Events ============
    event ActivityRewarded(address indexed user, ActivityType activity, uint256 amount, uint256 day);
    event AchievementUnlocked(address indexed user, uint256 achievementId);
    event ConversionRequested(address indexed user, uint256 forgeAmount, uint256 dreamAmount, uint256 unlockTime);
    event ConversionClaimed(address indexed user, uint256 dreamAmount);
    event GuildCreated(uint256 indexed guildId, string name, address leader);
    event GuildJoined(uint256 indexed guildId, address member);
    event GuildLeft(uint256 indexed guildId, address member); // FIX FC-03
    event GuildLeadershipTransferred(uint256 indexed guildId, address indexed oldLeader, address indexed newLeader); // FIX FC-03
    event GuildDisbanded(uint256 indexed guildId); // FIX FC-03
    event SeasonStarted(string name, uint256 startTime, uint256 endTime, uint256 multiplier);
    event ConversionRateUpdated(uint256 newRate);

    // ============ Modifiers ============
    modifier onlyAuthorized() {
        require(authorizedEarners[msg.sender], "ForgeCoin: unauthorized");
        _;
    }

    // ============ Constructor ============
    constructor(
        address _treasury,
        address _initialEarningContract
    ) ERC20("Smeltara", "SMLT") ERC20Permit("Smeltara") /* RENAME 2026-09-23: was "ForgeCoin"/"FORGE" — name collided with existing tokens */ Ownable(msg.sender) {
        require(_treasury != address(0), "Zero address");

        // Only 5% pre-minted for initial liquidity and rewards seed
        // 95% must be earned through participation
        _mint(_treasury, (MAX_SUPPLY * 500) / DENOMINATOR);

        // Reserve 45% for ecosystem rewards (minted to this contract)
        _mint(address(this), (MAX_SUPPLY * 4500) / DENOMINATOR);

        // Remaining 50% will be minted as users earn (up to MAX_SUPPLY)

        authorizedEarners[_initialEarningContract] = true;
        authorizedEarners[_treasury] = true;

        // Initialize activity configs
        activityConfigs[ActivityType.Gaming] = ActivityConfig(10 * 10**18, 100, true);
        activityConfigs[ActivityType.ContentCreation] = ActivityConfig(50 * 10**18, 20, true);
        activityConfigs[ActivityType.Referral] = ActivityConfig(100 * 10**18, 10, true);
        activityConfigs[ActivityType.BugBounty] = ActivityConfig(500 * 10**18, 2, true);
        activityConfigs[ActivityType.CommunityWork] = ActivityConfig(25 * 10**18, 40, true);
        activityConfigs[ActivityType.StakingBoost] = ActivityConfig(5 * 10**18, 200, true);
        activityConfigs[ActivityType.GovernanceVote] = ActivityConfig(20 * 10**18, 50, true);
        activityConfigs[ActivityType.LiquidityProvision] = ActivityConfig(15 * 10**18, 60, true);
    }

    // ============ Core Earning ============

    /**
     * @notice Reward a user for ecosystem participation
     * @param user The user to reward
     * @param activity Type of activity performed
     * @param units Number of units completed (e.g., games played, referrals made)
     */
    function rewardActivity(
        address user,
        ActivityType activity,
        uint256 units
    ) external onlyAuthorized nonReentrant returns (uint256 reward) {
        require(user != address(0), "Zero address");
        ActivityConfig storage config = activityConfigs[activity];
        require(config.active, "Activity inactive");

        uint256 day = block.timestamp / 1 days;

        // Check daily cap for this activity type
        uint256 activityDailyCap = config.baseReward * config.maxDailyUnits;
        uint256 alreadyEarnedToday = dailyEarnings[user][day];
        require(alreadyEarnedToday < DAILY_EARN_CAP, "Daily cap reached");

        // Calculate reward
        uint256 baseReward = config.baseReward * units; // FIX FC-04: keep pre-bonus baseline for capping
        reward = baseReward;

        // Apply streak bonus: +1% per consecutive day, max 50%
        UserStats storage stats = userStats[user];
        if (stats.lastActiveDay == day - 1) {
            stats.currentStreak++;
        } else if (stats.lastActiveDay < day - 1) {
            stats.currentStreak = 1;
        }
        stats.lastActiveDay = day;

        uint256 streakBonus = stats.currentStreak > 50 ? 5000 : stats.currentStreak * 100; // max 50%
        reward = reward + ((reward * streakBonus) / DENOMINATOR);

        // Apply achievement multiplier
        uint256 achievementMultiplier = getAchievementMultiplier(user);
        reward = reward + ((reward * achievementMultiplier) / DENOMINATOR);

        // Apply guild bonus
        if (userGuild[user] != 0) {
            Guild storage guild = guilds[userGuild[user]];
            if (guild.active) {
                uint256 guildBonus = (guild.guildScore * 100) / DENOMINATOR; // up to 10%
                reward = reward + ((reward * guildBonus) / DENOMINATOR);
            }
        }

        // Apply seasonal multiplier
        if (currentSeason.active &&
            block.timestamp >= currentSeason.startTime &&
            block.timestamp <= currentSeason.endTime) {
            reward = (reward * currentSeason.multiplier) / 100;
        }

        // FIX FC-04: hard cap the total effective multiplier (base -> final) so streak +
        // achievement + guild bonuses stacked with a seasonal event can no longer compound
        // past MAX_MULTIPLIER (5x), even though each individual bonus is still additive.
        uint256 maxReward = (baseReward * MAX_MULTIPLIER) / 100;
        if (reward > maxReward) {
            reward = maxReward;
        }

        // Respect caps
        if (alreadyEarnedToday + reward > DAILY_EARN_CAP) {
            reward = DAILY_EARN_CAP - alreadyEarnedToday;
        }
        if (reward > activityDailyCap) {
            reward = activityDailyCap;
        }

        // Check max supply
        if (totalSupply() + reward > MAX_SUPPLY) {
            reward = MAX_SUPPLY - totalSupply();
        }

        require(reward > 0, "Zero reward");

        dailyEarnings[user][day] += reward;
        stats.totalEarned += reward;

        if (userGuild[user] != 0) {
            guilds[userGuild[user]].memberContributions[user] += reward;
            guilds[userGuild[user]].guildScore += reward / 100;
        }

        _mint(user, reward);

        emit ActivityRewarded(user, activity, reward, day);
        return reward;
    }

    // ============ Achievement System ============

    /**
     * @notice Unlock an achievement for a user, boosting their earnings
     * @param user The user
     * @param achievementId 1-31 (stored as bits in uint256)
     */
    function unlockAchievement(address user, uint256 achievementId) external onlyAuthorized {
        require(achievementId > 0 && achievementId <= 31, "Invalid achievement");

        UserStats storage stats = userStats[user];
        uint256 mask = 1 << achievementId;

        require((stats.achievements & mask) == 0, "Already unlocked");

        stats.achievements |= mask;

        emit AchievementUnlocked(user, achievementId);
    }

    function getAchievementMultiplier(address user) public view returns (uint256) {
        uint256 count = 0;
        uint256 achievements = userStats[user].achievements;

        while (achievements != 0) {
            achievements &= (achievements - 1);
            count++;
        }

        // Cap at 4 achievements for multiplier calculation
        if (count >= ACHIEVEMENT_MULTIPLIERS.length) {
            count = ACHIEVEMENT_MULTIPLIERS.length - 1;
        }

        return ACHIEVEMENT_MULTIPLIERS[count];
    }

    function hasAchievement(address user, uint256 achievementId) external view returns (bool) {
        return (userStats[user].achievements & (1 << achievementId)) != 0;
    }

    // ============ Conversion to DREAM ============

    /**
     * @notice Request to convert FORGE to DREAM
     * @param forgeAmount Amount of FORGE to convert
     * @dev 50% of FORGE is burned, 50% converted. 7-day lock before claiming DREAM.
     */
    function requestConversion(uint256 forgeAmount) external nonReentrant {
        require(dreamToken != address(0), "Dream token not set");
        require(forgeAmount >= 100 * 10**18, "Minimum 100 FORGE");
        require(balanceOf(msg.sender) >= forgeAmount, "Insufficient balance");

        // Calculate DREAM amount
        uint256 dreamAmount = (forgeAmount / conversionRate);
        require(dreamAmount > 0, "Amount too small");

        // Transfer FORGE from user
        _transfer(msg.sender, address(this), forgeAmount);

        // Burn 50%
        uint256 burnAmount = (forgeAmount * CONVERSION_BURN_RATE) / DENOMINATOR;
        _burn(address(this), burnAmount);

        // Queue conversion for remaining 50%
        conversionQueue[msg.sender].push(ConversionRequest({
            forgeAmount: forgeAmount - burnAmount,
            dreamAmount: dreamAmount,
            requestTime: block.timestamp,
            claimed: false
        }));

        userStats[msg.sender].totalConverted += forgeAmount;

        emit ConversionRequested(
            msg.sender,
            forgeAmount,
            dreamAmount,
            block.timestamp + (CONVERSION_LOCK_DAYS * 1 days)
        );
    }

    /**
     * @notice Claim converted DREAM after lock period
     * @dev FIX FC-01: uses SafeERC20.safeTransfer instead of a raw `.call`, so a token
     * that returns `false` (rather than reverting) can no longer silently swallow the
     * transfer while this contract marks the request as fulfilled.
     * @dev FIX FC-02: the fulfilled request is removed from the array via swap-and-pop
     * instead of being left behind as a permanent "claimed" tombstone. BREAKING CHANGE:
     * `requestIndex` values for a user's OTHER pending requests can shift after any
     * claim (the last element is moved into the claimed slot). Callers should not cache
     * indices across transactions — re-read via getConversionQueuePage()/
     * getPendingConversions() before claiming, or match by requestTime/dreamAmount.
     */
    function claimConversion(uint256 requestIndex) external nonReentrant {
        ConversionRequest[] storage queue = conversionQueue[msg.sender];
        require(requestIndex < queue.length, "Invalid index");

        ConversionRequest memory req = queue[requestIndex];
        require(!req.claimed, "Already claimed");
        require(
            block.timestamp >= req.requestTime + (CONVERSION_LOCK_DAYS * 1 days),
            "Lock period active"
        );

        // FIX FC-02: swap-and-pop removal so the queue never grows unboundedly
        uint256 lastIndex = queue.length - 1;
        if (requestIndex != lastIndex) {
            queue[requestIndex] = queue[lastIndex];
        }
        queue.pop();

        // FIX FC-01: SafeERC20 reverts on both call failure and a false/missing ERC20
        // return value, instead of only checking the low-level call succeeded.
        IERC20(dreamToken).safeTransfer(msg.sender, req.dreamAmount);

        emit ConversionClaimed(msg.sender, req.dreamAmount);
    }

    function getPendingConversions(address user) external view returns (uint256 count, uint256 totalDream) {
        ConversionRequest[] storage queue = conversionQueue[user];
        uint256 len = queue.length;
        for (uint256 i = 0; i < len; i++) {
            if (!queue[i].claimed) {
                count++;
                totalDream += queue[i].dreamAmount;
            }
        }
    }

    /**
     * @notice Paginated view over a user's conversion queue.
     * @dev FIX FC-02: added so callers can read the queue in bounded chunks instead of
     * risking an out-of-gas view call as the queue grows.
     */
    function getConversionQueuePage(address user, uint256 offset, uint256 limit)
        external
        view
        returns (ConversionRequest[] memory page, uint256 total)
    {
        ConversionRequest[] storage queue = conversionQueue[user];
        total = queue.length;
        if (offset >= total || limit == 0) {
            return (new ConversionRequest[](0), total);
        }
        uint256 end = offset + limit;
        if (end > total) {
            end = total;
        }
        uint256 size = end - offset;
        page = new ConversionRequest[](size);
        for (uint256 i = 0; i < size; i++) {
            page[i] = queue[offset + i];
        }
        return (page, total);
    }

    function getConversionQueueLength(address user) external view returns (uint256) {
        return conversionQueue[user].length;
    }

    // ============ Guild System ============

    function createGuild(string calldata name) external returns (uint256 guildId) {
        require(bytes(name).length > 0 && bytes(name).length <= 32, "Invalid name");
        require(balanceOf(msg.sender) >= GUILD_CREATION_COST, "Insufficient FORGE");
        require(userGuild[msg.sender] == 0, "Already in guild");

        _burn(msg.sender, GUILD_CREATION_COST);

        guildCount++;
        guildId = guildCount;

        Guild storage g = guilds[guildId];
        g.name = name;
        g.leader = msg.sender;
        g.totalMembers = 1;
        g.active = true;
        g.members[msg.sender] = true;

        userGuild[msg.sender] = guildId;

        emit GuildCreated(guildId, name, msg.sender);
        return guildId;
    }

    function joinGuild(uint256 guildId) external {
        require(guildId > 0 && guildId <= guildCount, "Invalid guild");
        require(userGuild[msg.sender] == 0, "Already in guild");

        Guild storage g = guilds[guildId];
        require(g.active, "Guild inactive");
        require(g.totalMembers < GUILD_MAX_MEMBERS, "Guild full");

        g.members[msg.sender] = true;
        g.totalMembers++;
        userGuild[msg.sender] = guildId;

        emit GuildJoined(guildId, msg.sender);
    }

    /**
     * @dev FIX FC-03: the guild leader can no longer walk away and leave the guild
     * leaderless while other members remain. If the leader is the last member, leaving
     * auto-disbands the guild; otherwise the leader must call transferGuildLeadership()
     * or disbandGuild() first.
     */
    function leaveGuild() external {
        uint256 guildId = userGuild[msg.sender];
        require(guildId != 0, "Not in guild");

        Guild storage g = guilds[guildId];

        if (g.leader == msg.sender) {
            // SH-03 (SOLHINT-TRIAGE.md)
            // solhint-disable-next-line reason-string
            require(g.totalMembers == 1, "ForgeCoin: leader must transfer leadership or disband guild first");
            g.active = false;
            emit GuildDisbanded(guildId);
        }

        g.members[msg.sender] = false;
        g.totalMembers--;
        userGuild[msg.sender] = 0;

        emit GuildLeft(guildId, msg.sender);
    }

    /**
     * @notice Guild leader hands leadership to another current member.
     * @dev FIX FC-03.
     */
    function transferGuildLeadership(address newLeader) external {
        uint256 guildId = userGuild[msg.sender];
        require(guildId != 0, "Not in guild");

        Guild storage g = guilds[guildId];
        require(g.leader == msg.sender, "Not guild leader");
        // SH-03 (SOLHINT-TRIAGE.md)
        // solhint-disable-next-line reason-string
        require(g.members[newLeader], "New leader must be a current member");
        require(newLeader != msg.sender, "Already leader");

        g.leader = newLeader;
        emit GuildLeadershipTransferred(guildId, msg.sender, newLeader);
    }

    /**
     * @notice Guild leader disbands the guild outright (e.g. no suitable successor).
     * @dev FIX FC-03: members remain recorded as members / keep userGuild[member] set to
     * this guildId until they individually call leaveGuild() (guild.active is false so
     * they cannot earn further guild bonuses in the meantime) — this avoids an unbounded
     * loop over the member mapping to force-clear everyone in one transaction.
     */
    function disbandGuild() external {
        uint256 guildId = userGuild[msg.sender];
        require(guildId != 0, "Not in guild");

        Guild storage g = guilds[guildId];
        require(g.leader == msg.sender, "Not guild leader");
        require(g.active, "Already disbanded");

        g.active = false;
        emit GuildDisbanded(guildId);
    }

    function getGuildInfo(uint256 guildId) external view returns (
        string memory name,
        address leader,
        uint256 totalMembers,
        uint256 guildScore,
        bool active
    ) {
        Guild storage g = guilds[guildId];
        return (g.name, g.leader, g.totalMembers, g.guildScore, g.active);
    }

    // ============ Seasonal Events ============

    function startSeason(
        string calldata name,
        uint256 duration,
        uint256 multiplier
    ) external onlyOwner {
        require(multiplier >= 100 && multiplier <= 500, "Multiplier 1x-5x");
        require(duration > 0 && duration <= 90 days, "Duration 1-90 days");

        currentSeason = Season({
            name: name,
            startTime: block.timestamp,
            endTime: block.timestamp + duration,
            multiplier: multiplier,
            active: true
        });

        emit SeasonStarted(name, block.timestamp, block.timestamp + duration, multiplier);
    }

    function endSeason() external onlyOwner {
        currentSeason.active = false;
    }

    // ============ Admin Functions ============

    function setDreamToken(address _dreamToken) external onlyOwner {
        require(_dreamToken != address(0), "Zero address");
        dreamToken = _dreamToken;
    }

    function setConversionRate(uint256 _rate) external onlyOwner {
        require(_rate > 0, "Zero rate");
        conversionRate = _rate;
        emit ConversionRateUpdated(_rate);
    }

    function setActivityConfig(
        ActivityType activity,
        uint256 baseReward,
        uint256 maxDailyUnits,
        bool active
    ) external onlyOwner {
        activityConfigs[activity] = ActivityConfig(baseReward, maxDailyUnits, active);
    }

    function setAuthorizedEarner(address earner, bool authorized) external onlyOwner {
        require(earner != address(0), "Zero address");
        authorizedEarners[earner] = authorized;
    }

    function getDailyEarnings(address user, uint256 day) external view returns (uint256) {
        return dailyEarnings[user][day];
    }

    function getCurrentDay() external view returns (uint256) {
        return block.timestamp / 1 days;
    }
}
