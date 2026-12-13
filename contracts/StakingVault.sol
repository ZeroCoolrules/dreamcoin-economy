// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
// FIX SV-00 (compat): OZ v5 moved ReentrancyGuard/Pausable from security/ to utils/
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/**
 * @title StakingVault
 * @notice Multi-token yield farming vault with time-lock bonuses and compound rewards
 * @dev Stake any ecosystem token to earn yield in multiple reward tokens
 *
 * Features:
 * - Multi-token staking (DREAM, CUPID, SPARK, FORGE, GUARD, LP tokens)
 * - Time-lock bonuses: 7d (1.2x), 30d (1.5x), 90d (2x), 365d (3x)
 * - Compound rewards: Auto-compound option
 * - Boost NFTs: Special achievements boost APY
 * - Flexible staking: Withdraw anytime with decreasing penalty
 * - Reward tokens: Earn in multiple tokens simultaneously
 */
contract StakingVault is Ownable, ReentrancyGuard, Pausable {

    // ============ Constants ============
    uint256 public constant DENOMINATOR = 10000;
    uint256 public constant EARLY_WITHDRAW_MAX_PENALTY = 2500; // 25% max penalty
    uint256 public constant MIN_STAKE_AMOUNT = 100 * 10**18; // 100 tokens min

    // Time-lock multipliers (in basis points)
    struct LockTier {
        uint256 duration;
        uint256 multiplier; // 12000 = 1.2x
        string name;
    }

    LockTier[] public lockTiers;

    // ============ Reward Tokens ============
    struct RewardToken {
        address token;
        uint256 rewardPerSecond; // Per token staked, scaled
        uint256 accRewardPerShare;
        uint256 lastUpdateTime;
        bool active;
    }

    RewardToken[] public rewardTokens;
    mapping(address => uint256) public rewardTokenIndex; // token => index+1 (0 = not found)

    // FIX SV-05: reserve accounting so the vault never promises rewards it does not hold.
    // token => amount of that token currently earmarked/available to pay out as rewards
    // (funded via depositRewards(), decremented on every payout/compound).
    mapping(address => uint256) public rewardReserves;

    // ============ Staking Pools ============
    struct StakeInfo {
        uint256 amount;
        uint256 startTime;
        uint256 lockDuration;
        uint256 lockEnd;
        // FIX SV-02: the old single `rewardDebt` field (averaged across all reward tokens)
        // has been removed. Per-(stake, rewardToken) debt now lives in the external
        // `stakeRewardDebt` mapping below, because Solidity structs holding a mapping
        // cannot be returned as `memory` (which getUserStakes() requires), and a single
        // scalar cannot correctly represent debt for N independent reward tokens.
        uint256 tierIndex;
        bool autoCompound;
    }

    struct StakingPool {
        address stakeToken;
        uint256 totalStaked;
        uint256 accRewardPerShare; // NOTE: legacy/unused placeholder, kept for storage-layout stability
        uint256 lastUpdateTime;
        bool active;
        uint256 allocPoint; // Allocation points for reward distribution
    }

    mapping(address => StakingPool) public pools;
    mapping(address => mapping(address => StakeInfo[])) public userStakes; // pool => user => stakes
    // FIX SV-01: was `mapping(address => uint256)` but every call site indexes it as
    // [stakeToken][msg.sender] (two keys), so the contract did not compile. Corrected to a
    // nested mapping matching the doc comment and all usages below.
    mapping(address => mapping(address => uint256)) public userTotalStaked; // pool => user => total
    address[] public poolList;
    uint256 public totalAllocPoints;

    // FIX SV-02: per (stakeToken, user, stakeIndex, rewardTokenIndex) reward debt,
    // standard MasterChef-style accounting. Replaces the old single averaged rewardDebt.
    mapping(address => mapping(address => mapping(uint256 => mapping(uint256 => uint256)))) public stakeRewardDebt;

    // FIX SV-06: reward accumulator per (stakeToken pool, rewardTokenIndex). Previously a single
    // accumulator per reward token (rewardTokens[i].accRewardPerShare) was shared by every pool,
    // while each pool added `reward / pool.totalStaked` to it, so stakers in one pool were credited
    // with increments computed for other pools (2 equal pools paid 1.5x the emission).
    // rewardTokens[i].accRewardPerShare is still updated as an informational aggregate only and is
    // NOT used for any accounting.
    mapping(address => mapping(uint256 => uint256)) public poolAccRewardPerShare;

    // ============ Boost System ============
    mapping(address => uint256) public userBoostMultiplier; // 10000 = 1x, 15000 = 1.5x
    mapping(address => bool) public authorizedBoostContracts;

    // ============ Treasury ============
    address public treasury;
    uint256 public performanceFee = 500; // 5% on rewards

    // ============ Events ============
    event Staked(
        address indexed user,
        address indexed stakeToken,
        uint256 amount,
        uint256 lockDuration,
        uint256 multiplier
    );
    event Unstaked(
        address indexed user,
        address indexed stakeToken,
        uint256 amount,
        uint256 penalty,
        uint256 received
    );
    event RewardClaimed(
        address indexed user,
        address indexed stakeToken,
        address indexed rewardToken,
        uint256 amount
    );
    event RewardCompounded(
        address indexed user,
        address indexed stakeToken,
        uint256 amount
    );
    event PoolAdded(address indexed stakeToken, uint256 allocPoint);
    event RewardTokenAdded(address indexed token, uint256 rewardPerSecond);
    event BoostApplied(address indexed user, uint256 multiplier);
    // FIX SV-05: new events for reserve funding/insufficiency and FIX SV-04 pruning visibility.
    event RewardsDeposited(address indexed token, uint256 amount, uint256 newReserve);
    event StakeSlotPruned(address indexed user, address indexed stakeToken, uint256 prunedIndex);

    // ============ Constructor ============
    constructor(address _treasury) Ownable(msg.sender) {
        require(_treasury != address(0), "Zero address");
        treasury = _treasury;

        // Initialize lock tiers
        lockTiers.push(LockTier({duration: 0, multiplier: 10000, name: "Flexible"}));
        lockTiers.push(LockTier({duration: 7 days, multiplier: 12000, name: "1 Week"}));
        lockTiers.push(LockTier({duration: 30 days, multiplier: 15000, name: "1 Month"}));
        lockTiers.push(LockTier({duration: 90 days, multiplier: 20000, name: "3 Months"}));
        lockTiers.push(LockTier({duration: 365 days, multiplier: 30000, name: "1 Year"}));
    }

    // ============ Staking ============

    /**
     * @notice Stake tokens to earn rewards
     * @param stakeToken Token to stake
     * @param amount Amount to stake
     * @param tierIndex Lock tier (0=flexible, 1=7d, 2=30d, 3=90d, 4=365d)
     * @param autoCompound Automatically compound rewards
     */
    function stake(
        address stakeToken,
        uint256 amount,
        uint256 tierIndex,
        bool autoCompound
    ) external nonReentrant whenNotPaused {
        require(pools[stakeToken].active, "Pool inactive");
        require(amount >= MIN_STAKE_AMOUNT, "Below minimum");
        require(tierIndex < lockTiers.length, "Invalid tier");

        StakingPool storage pool = pools[stakeToken];
        LockTier memory tier = lockTiers[tierIndex];

        // Update pool rewards
        _updatePool(stakeToken);

        // Transfer stake tokens.
        // FIX SV-08: credit what the vault actually received, not the requested `amount`. Fee-on-transfer
        // tokens (STLT burns 1% of every transfer) deliver less than `amount`; crediting the full amount
        // made the vault insolvent from the first stake (last unstakers could not be paid).
        uint256 received = _pullTokens(stakeToken, msg.sender, amount);
        amount = received;

        uint256 lockEnd = block.timestamp + tier.duration;

        StakeInfo[] storage stakes = userStakes[stakeToken][msg.sender];
        // FIX SV-02: use push() with no args to get a storage ref, then set fields, so we can
        // also seed per-reward-token debt in stakeRewardDebt right after (a struct literal
        // could not do this since it can only set the StakeInfo's own scalar fields).
        stakes.push();
        uint256 newIndex = stakes.length - 1;
        StakeInfo storage newStake = stakes[newIndex];
        newStake.amount = amount;
        newStake.startTime = block.timestamp;
        newStake.lockDuration = tier.duration;
        newStake.lockEnd = lockEnd;
        newStake.tierIndex = tierIndex;
        newStake.autoCompound = autoCompound;

        // FIX SV-02: seed reward debt per active reward token at today's accRewardPerShare so
        // this stake only earns rewards accrued *after* it was created (previously this used
        // the always-zero, unused `pool.accRewardPerShare` field, badly over-paying new stakers).
        for (uint256 i = 0; i < rewardTokens.length; i++) {
            stakeRewardDebt[stakeToken][msg.sender][newIndex][i] =
                (amount * poolAccRewardPerShare[stakeToken][i]) / 1e18; // FIX SV-06
        }

        userTotalStaked[stakeToken][msg.sender] += amount;
        pool.totalStaked += amount;

        emit Staked(msg.sender, stakeToken, amount, tier.duration, tier.multiplier);
    }

    /**
     * @notice Unstake tokens from a specific position
     * @param stakeToken Pool token
     * @param stakeIndex Index in user's stake array
     * @dev FIX SV-04: fully-withdrawn slots are now removed from the array (swap-and-pop)
     *      instead of being left behind as permanent zero-amount entries. This means
     *      stakeIndex values for a user's OTHER stakes in the same pool can change after
     *      a call to unstake() — integrators must not cache indices across an unstake call
     *      and should re-fetch via getUserStakes()/getUserStakeCount() (breaking behavior,
     *      documented in notes).
     */
    function unstake(
        address stakeToken,
        uint256 stakeIndex
    ) external nonReentrant returns (uint256 received) {
        StakingPool storage pool = pools[stakeToken];
        require(pool.active, "Pool inactive");

        StakeInfo[] storage stakes = userStakes[stakeToken][msg.sender];
        require(stakeIndex < stakes.length, "Invalid stake");

        StakeInfo storage stakeInfo = stakes[stakeIndex];
        require(stakeInfo.amount > 0, "Already unstaked");

        // Update pool
        _updatePool(stakeToken);

        // Claim any pending rewards first
        _claimRewards(stakeToken, stakeIndex);

        uint256 amount = stakeInfo.amount;
        uint256 penalty = 0;

        // Calculate penalty for early withdrawal
        if (block.timestamp < stakeInfo.lockEnd && stakeInfo.lockDuration > 0) {
            uint256 timeElapsed = block.timestamp - stakeInfo.startTime;
            uint256 timeProgress = (timeElapsed * DENOMINATOR) / stakeInfo.lockDuration;

            // Penalty decreases linearly from max to 0
            if (timeProgress < DENOMINATOR) {
                penalty = (amount * EARLY_WITHDRAW_MAX_PENALTY * (DENOMINATOR - timeProgress)) / (DENOMINATOR * DENOMINATOR);
            }
        }

        received = amount - penalty;

        // Update state
        pool.totalStaked -= amount;
        userTotalStaked[stakeToken][msg.sender] -= amount;
        stakeInfo.amount = 0; // Mark as unstaked (index may be pruned below)

        // FIX SV-04: prune the now-empty slot (swap-and-pop) instead of letting it accumulate
        // forever in storage. We prune by value (amount == 0) right here since we just zeroed it.
        _pruneStakeSlot(stakeToken, msg.sender, stakeIndex);

        // Transfer tokens back
        _safeTransfer(stakeToken, msg.sender, received);

        // Send penalty to treasury
        if (penalty > 0) {
            _safeTransfer(stakeToken, treasury, penalty);
        }

        emit Unstaked(msg.sender, stakeToken, amount, penalty, received);
        return received;
    }

    /**
     * @notice Claim rewards for a specific stake
     */
    function claimRewards(address stakeToken, uint256 stakeIndex) external nonReentrant {
        _updatePool(stakeToken);
        _claimRewards(stakeToken, stakeIndex);
    }

    /**
     * @notice Claim all rewards across all pools and stakes
     */
    function claimAllRewards() external nonReentrant {
        for (uint256 p = 0; p < poolList.length; p++) {
            address stakeToken = poolList[p];
            if (!pools[stakeToken].active) continue;

            _updatePool(stakeToken);

            StakeInfo[] storage stakes = userStakes[stakeToken][msg.sender];
            for (uint256 s = 0; s < stakes.length; s++) {
                if (stakes[s].amount > 0) {
                    _claimRewards(stakeToken, s);
                }
            }
        }
    }

    // ============ Internal Reward Logic ============

    function _updatePool(address stakeToken) internal {
        StakingPool storage pool = pools[stakeToken];
        if (block.timestamp <= pool.lastUpdateTime) return;

        if (pool.totalStaked == 0) {
            pool.lastUpdateTime = block.timestamp;
            return;
        }

        uint256 timeElapsed = block.timestamp - pool.lastUpdateTime;

        // Update for each reward token
        for (uint256 i = 0; i < rewardTokens.length; i++) {
            if (!rewardTokens[i].active) continue;

            uint256 reward = timeElapsed * rewardTokens[i].rewardPerSecond;

            // Weight by allocation points
            reward = (reward * pool.allocPoint) / totalAllocPoints;

            uint256 delta = (reward * 1e18) / pool.totalStaked;
            poolAccRewardPerShare[stakeToken][i] += delta; // FIX SV-06: per-pool accounting
            rewardTokens[i].accRewardPerShare += delta;    // informational aggregate only
        }

        pool.lastUpdateTime = block.timestamp;
    }

    function _claimRewards(address stakeToken, uint256 stakeIndex) internal {
        StakeInfo storage stakeInfo = userStakes[stakeToken][msg.sender][stakeIndex];
        if (stakeInfo.amount == 0) return;

        StakingPool storage pool = pools[stakeToken];
        LockTier memory tier = lockTiers[stakeInfo.tierIndex];
        uint256 boost = userBoostMultiplier[msg.sender];
        if (boost == 0) boost = 10000;

        uint256 effectiveMultiplier = (tier.multiplier * boost) / 10000;

        // FIX SV-02: iterate reward tokens computing and settling debt independently per
        // token (no more shared/averaged single rewardDebt scalar).
        for (uint256 i = 0; i < rewardTokens.length; i++) {
            if (!rewardTokens[i].active) continue;

            RewardToken storage rt = rewardTokens[i];

            uint256 poolAcc = poolAccRewardPerShare[stakeToken][i]; // FIX SV-06
            uint256 debt = stakeRewardDebt[stakeToken][msg.sender][stakeIndex][i];
            uint256 accumulated = (stakeInfo.amount * poolAcc) / 1e18;
            if (accumulated <= debt) {
                // Nothing accrued for this token since last settlement.
                continue;
            }
            uint256 pending = accumulated - debt;
            pending = (pending * effectiveMultiplier) / 10000;

            if (pending == 0) {
                // Still refresh debt to the current accumulator so future deltas are correct.
                stakeRewardDebt[stakeToken][msg.sender][stakeIndex][i] = accumulated;
                continue;
            }

            // Performance fee
            uint256 fee = (pending * performanceFee) / DENOMINATOR;
            uint256 netReward = pending - fee;

            if (stakeInfo.autoCompound && rt.token == stakeToken) {
                // FIX SV-03: auto-compound must move real tokens from the reward reserve into
                // the staked balance, not conjure new stakeInfo.amount/totalStaked out of thin
                // air (that created insolvency: withdrawals would exceed the tokens the vault
                // actually held). We only compound because rt.token == stakeToken guarantees
                // the reward asset and the stake asset are the same ERC20, so no swap/transfer
                // is needed — we simply reclassify already-held tokens from "reward reserve" to
                // "staked principal" and require the reserve can cover it first.
                require(rewardReserves[rt.token] >= netReward, "Insufficient reward reserve");
                rewardReserves[rt.token] -= netReward;

                stakeInfo.amount += netReward;
                pool.totalStaked += netReward;
                userTotalStaked[stakeToken][msg.sender] += netReward;

                emit RewardCompounded(msg.sender, stakeToken, netReward);
            } else {
                // FIX SV-05: verify the vault actually holds/reserved enough of this reward
                // token before promising it to the user; decrement the reserve on payout.
                require(rewardReserves[rt.token] >= pending, "Insufficient reward reserve");
                rewardReserves[rt.token] -= pending;

                // Transfer reward token
                _safeTransfer(rt.token, msg.sender, netReward);

                if (fee > 0) {
                    _safeTransfer(rt.token, treasury, fee);
                }

                emit RewardClaimed(msg.sender, stakeToken, rt.token, netReward);
            }

            // FIX SV-02: settle this token's debt against the (possibly grown, if compounded)
            // stake amount and the current accumulator, independently of any other reward token.
            stakeRewardDebt[stakeToken][msg.sender][stakeIndex][i] =
                (stakeInfo.amount * poolAcc) / 1e18;
        }
    }

    /**
     * @dev FIX SV-04: removes a zero-amount stake slot via swap-and-pop to stop empty stakes
     * from accumulating forever in storage. Also re-seeds reward debt bookkeeping for the
     * slot that got moved into `index` (the former last element), so its per-token debt
     * mapping entries follow it to the new position.
     */
    function _pruneStakeSlot(address stakeToken, address user, uint256 index) internal {
        StakeInfo[] storage stakes = userStakes[stakeToken][user];
        uint256 lastIndex = stakes.length - 1;

        if (index != lastIndex) {
            // Move the last stake into the freed slot.
            stakes[index] = stakes[lastIndex];

            // Carry over per-reward-token debt for the moved stake.
            for (uint256 i = 0; i < rewardTokens.length; i++) {
                stakeRewardDebt[stakeToken][user][index][i] =
                    stakeRewardDebt[stakeToken][user][lastIndex][i];
                delete stakeRewardDebt[stakeToken][user][lastIndex][i];
            }
        } else {
            // Clear debt for the slot being removed.
            for (uint256 i = 0; i < rewardTokens.length; i++) {
                delete stakeRewardDebt[stakeToken][user][lastIndex][i];
            }
        }

        stakes.pop();
        emit StakeSlotPruned(user, stakeToken, index);
    }

    // ============ View Functions ============

    /**
     * @notice Calculate pending rewards for a stake
     */
    function pendingRewards(
        address stakeToken,
        address user,
        uint256 stakeIndex
    ) external view returns (address[] memory tokens, uint256[] memory amounts) {
        // FIX SV-07: revert with a reason instead of an array out-of-bounds Panic(0x32) for a
        // non-existent stake (integrators/front-ends previously got an opaque panic).
        require(stakeIndex < userStakes[stakeToken][user].length, "Bad index");
        StakeInfo storage stakeInfo = userStakes[stakeToken][user][stakeIndex];
        StakingPool storage pool = pools[stakeToken];

        tokens = new address[](rewardTokens.length);
        amounts = new uint256[](rewardTokens.length);

        if (stakeInfo.amount == 0 || pool.totalStaked == 0) return (tokens, amounts);

        uint256 timeElapsed = block.timestamp - pool.lastUpdateTime;
        LockTier memory tier = lockTiers[stakeInfo.tierIndex];
        uint256 boost = userBoostMultiplier[user];
        if (boost == 0) boost = 10000;

        uint256 effectiveMultiplier = (tier.multiplier * boost) / 10000;

        for (uint256 i = 0; i < rewardTokens.length; i++) {
            if (!rewardTokens[i].active) continue;

            uint256 reward = timeElapsed * rewardTokens[i].rewardPerSecond;
            reward = (reward * pool.allocPoint) / totalAllocPoints;

            uint256 accReward = poolAccRewardPerShare[stakeToken][i] + ((reward * 1e18) / pool.totalStaked); // FIX SV-06

            // FIX SV-02: use this stake's own per-reward-token debt instead of the removed
            // single averaged rewardDebt field.
            uint256 debt = stakeRewardDebt[stakeToken][user][stakeIndex][i];
            uint256 accumulated = (stakeInfo.amount * accReward) / 1e18;
            uint256 pending = accumulated > debt ? accumulated - debt : 0;
            pending = (pending * effectiveMultiplier) / 10000;

            uint256 fee = (pending * performanceFee) / DENOMINATOR;

            tokens[i] = rewardTokens[i].token;
            amounts[i] = pending - fee;
        }

        return (tokens, amounts);
    }

    /**
     * @notice Get all user stakes for a pool
     */
    function getUserStakes(
        address stakeToken,
        address user
    ) external view returns (StakeInfo[] memory) {
        return userStakes[stakeToken][user];
    }

    /**
     * @notice Calculate APY for a pool and tier
     */
    function getAPY(
        address stakeToken,
        uint256 tierIndex
    ) external view returns (uint256 apy) {
        StakingPool storage pool = pools[stakeToken];
        if (pool.totalStaked == 0) return 0;

        LockTier memory tier = lockTiers[tierIndex];

        uint256 yearlyRewardValue = 0;
        for (uint256 i = 0; i < rewardTokens.length; i++) {
            if (!rewardTokens[i].active) continue;

            uint256 yearlyReward = rewardTokens[i].rewardPerSecond * 365 days;
            yearlyReward = (yearlyReward * pool.allocPoint) / totalAllocPoints;
            yearlyRewardValue += yearlyReward;
        }

        apy = (yearlyRewardValue * tier.multiplier * 100) / (pool.totalStaked * 10000);
        return apy;
    }

    // ============ Boost System ============

    /**
     * @notice Apply a boost multiplier to a user (from achievements, NFTs, etc)
     */
    function applyBoost(address user, uint256 multiplier) external {
        require(authorizedBoostContracts[msg.sender] || msg.sender == owner(), "Unauthorized");
        require(multiplier >= 10000 && multiplier <= 20000, "1x-2x range"); // Max 2x boost

        userBoostMultiplier[user] = multiplier;
        emit BoostApplied(user, multiplier);
    }

    function removeBoost(address user) external {
        require(authorizedBoostContracts[msg.sender] || msg.sender == owner(), "Unauthorized");
        userBoostMultiplier[user] = 10000;
    }

    // ============ Admin Functions ============

    function addPool(address stakeToken, uint256 allocPoint) external onlyOwner {
        require(stakeToken != address(0), "Zero address");
        require(!pools[stakeToken].active, "Pool exists");

        pools[stakeToken] = StakingPool({
            stakeToken: stakeToken,
            totalStaked: 0,
            accRewardPerShare: 0,
            lastUpdateTime: block.timestamp,
            active: true,
            allocPoint: allocPoint
        });

        poolList.push(stakeToken);
        totalAllocPoints += allocPoint;

        emit PoolAdded(stakeToken, allocPoint);
    }

    function updateAllocPoint(address stakeToken, uint256 newAllocPoint) external onlyOwner {
        require(pools[stakeToken].active, "Pool inactive");

        totalAllocPoints = totalAllocPoints - pools[stakeToken].allocPoint + newAllocPoint;
        pools[stakeToken].allocPoint = newAllocPoint;
    }

    function addRewardToken(
        address token,
        uint256 rewardPerSecond
    ) external onlyOwner {
        require(token != address(0), "Zero address");
        require(rewardTokenIndex[token] == 0, "Already added");

        rewardTokens.push(RewardToken({
            token: token,
            rewardPerSecond: rewardPerSecond,
            accRewardPerShare: 0,
            lastUpdateTime: block.timestamp,
            active: true
        }));

        rewardTokenIndex[token] = rewardTokens.length; // Store index+1

        emit RewardTokenAdded(token, rewardPerSecond);
    }

    function updateRewardRate(uint256 rewardIndex, uint256 newRate) external onlyOwner {
        require(rewardIndex < rewardTokens.length, "Invalid index");
        rewardTokens[rewardIndex].rewardPerSecond = newRate;
    }

    function setRewardTokenActive(uint256 rewardIndex, bool active) external onlyOwner {
        require(rewardIndex < rewardTokens.length, "Invalid index");
        rewardTokens[rewardIndex].active = active;
    }

    function setAuthorizedBoostContract(address contract_, bool authorized) external onlyOwner {
        authorizedBoostContracts[contract_] = authorized;
    }

    function setPerformanceFee(uint256 fee) external onlyOwner {
        require(fee <= 2000, "Max 20%"); // Cap at 20%
        performanceFee = fee;
    }

    function setTreasury(address _treasury) external onlyOwner {
        require(_treasury != address(0), "Zero address");
        treasury = _treasury;
    }

    /**
     * @notice FIX SV-05: fund the reward reserve for a given token so claims/compounds can be
     * verified against actual available balance instead of blindly transferring out.
     * @dev Anyone may top up rewards (useful for automated funding bots), but only the owner
     * can register brand-new reward tokens via addRewardToken(). Pulls `amount` of `token`
     * from the caller into the vault and credits the reserve ledger.
     */
    function depositRewards(address token, uint256 amount) external nonReentrant {
        require(rewardTokenIndex[token] != 0, "Not a reward token");
        require(amount > 0, "Zero amount");
        // FIX SV-08: reserve only what actually arrived (fee-on-transfer tokens deliver less).
        uint256 received = _pullTokens(token, msg.sender, amount);
        rewardReserves[token] += received;
        emit RewardsDeposited(token, received, rewardReserves[token]);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ============ Internal Helpers ============

    function _safeTransfer(address token, address to, uint256 amount) internal {
        if (amount == 0) return;
        // SH-07 (SOLHINT-TRIAGE.md): checked low-level call (success + optional bool), SafeERC20-equivalent
        // solhint-disable-next-line avoid-low-level-calls
        (bool success, bytes memory data) = token.call(
            abi.encodeWithSignature("transfer(address,uint256)", to, amount)
        );
        require(success && (data.length == 0 || abi.decode(data, (bool))), "Transfer failed");
    }

    /**
     * @dev FIX SV-08: pulls `amount` of `token` from `from` into the vault and returns the vault's
     * actual balance increase, so fee-on-transfer / burn-on-transfer tokens are credited correctly.
     * Callers are nonReentrant, so the before/after balance reads cannot be skewed by re-entry.
     */
    function _pullTokens(address token, address from, uint256 amount) internal returns (uint256 received) {
        uint256 balanceBefore = _balanceOf(token);
        _safeTransferFrom(token, from, address(this), amount);
        received = _balanceOf(token) - balanceBefore;
        require(received > 0, "Nothing received");
    }

    function _balanceOf(address token) internal view returns (uint256) {
        // solhint-disable-next-line avoid-low-level-calls
        (bool success, bytes memory data) = token.staticcall(
            abi.encodeWithSignature("balanceOf(address)", address(this))
        );
        require(success && data.length >= 32, "balanceOf failed");
        return abi.decode(data, (uint256));
    }

    function _safeTransferFrom(address token, address from, address to, uint256 amount) internal {
        // SH-07 (SOLHINT-TRIAGE.md): checked low-level call (success + optional bool), SafeERC20-equivalent
        // solhint-disable-next-line avoid-low-level-calls
        (bool success, bytes memory data) = token.call(
            abi.encodeWithSignature("transferFrom(address,address,uint256)", from, to, amount)
        );
        require(success && (data.length == 0 || abi.decode(data, (bool))), "TransferFrom failed");
    }

    // ============ View Functions ============

    function getPoolCount() external view returns (uint256) {
        return poolList.length;
    }

    function getRewardTokenCount() external view returns (uint256) {
        return rewardTokens.length;
    }

    function getLockTiers() external view returns (LockTier[] memory) {
        return lockTiers;
    }

    function getUserTotalStaked(address stakeToken, address user) external view returns (uint256) {
        return userTotalStaked[stakeToken][user];
    }

    // FIX SV-04: helper so integrators can safely enumerate current stake count post-pruning
    // (stakeIndex values can shift after unstake()).
    function getUserStakeCount(address stakeToken, address user) external view returns (uint256) {
        return userStakes[stakeToken][user].length;
    }
}
