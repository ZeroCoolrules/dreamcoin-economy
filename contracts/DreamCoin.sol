// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
// FIX DC-06: 2-step ownership transfer (nominee must acceptOwnership()); a typo'd owner address
// can no longer brick admin control. NOTE: changes bytecode -> the Base Sepolia deployment
// (0x0602…Bd66) is the old 1-step version and must be redeployed to get this.
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
// FIX (import path): OZ v5 moved ReentrancyGuard from security/ to utils/
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title DreamCoin (DREAM)
 * @notice The flagship store-of-value token of the Dream Economy
 * @dev Bitcoin-inspired with halving cycles, deflationary burns, and capped supply
 *
 * Tokenomics:
 * - Max Supply: 21,000,000 (like Bitcoin — true scarcity)
 * - Halving: Every 4 years (1,051,200 blocks at 12s/block)
 * - Initial Block Reward: 50 DREAM
 * - Burn Rate: 1% of every transfer (deflationary)
 * - Dev Fund: 2% of mining rewards for ecosystem development
 *
 * Unique Features:
 * - On-chain halving algorithm (no admin needed)
 * - Automatic burn on every transfer
 * - Time-locked mining rewards (per-tranche, see RewardTranche)
 * - Anti-whale: max 1% of supply per wallet (except treasury/miners)
 *
 * SECURITY FIX SUMMARY (post-audit):
 * - DC-01: totalSupply() growth from *unclaimed, locked* rewards is now reserved via
 *   `pendingLockedRewards` so mine()/claimLockedRewards() can never push circulating +
 *   reserved supply past MAX_SUPPLY.
 * - DC-02: renounceMinterRights() is implemented and permanently disables minting.
 * - DC-03: mining rewards are stored as per-tranche locks so a new mine() call no longer
 *   re-locks previously-matured (but unclaimed) rewards.
 * - DC-04: anti-whale check is now a pre-check computed from the projected post-transfer
 *   balance, evaluated before state mutation.
 * - DC-05: the dev fund share is now locked on the same 30-day schedule as miner rewards.
 * - DC-06: ownership is Ownable2Step (transferOwnership nominates, nominee calls acceptOwnership).
 */
// SH-06 (SOLHINT-TRIAGE.md): 16 state vars (15 + DC-07 FIFO head); splitting not warranted
// solhint-disable-next-line max-states-count
contract DreamCoin is ERC20, ERC20Burnable, ERC20Permit, Ownable2Step, ReentrancyGuard {

    // ============ Constants ============
    uint256 public constant MAX_SUPPLY = 21_000_000 * 10**18; // 21M like Bitcoin
    uint256 public constant INITIAL_BLOCK_REWARD = 50 * 10**18; // 50 DREAM per block
    uint256 public constant HALVING_INTERVAL = 1_051_200; // ~4 years at 12s blocks
    uint256 public constant BURN_RATE = 100; // 1% = 100/10000
    uint256 public constant DEV_FUND_RATE = 200; // 2% = 200/10000
    uint256 public constant MAX_WALLET_PCT = 100; // 1% max wallet = 100/10000
    uint256 public constant DENOMINATOR = 10000;
    uint256 public constant REWARD_LOCK_PERIOD = 30 days;

    // ============ State ============
    uint256 public currentBlockReward;
    uint256 public blocksMined;
    uint256 public lastHalvingBlock;
    uint256 public totalBurned;
    uint256 public miningStartBlock;

    address public devFund;
    address public treasury;

    // FIX DC-02: permanent kill-switch for minting once renounced
    bool public mintingRenounced;

    // FIX (recursion guard, see _update): true only while the internal auto-burn transfer
    // is executing so nested _update calls skip the anti-whale / auto-burn logic instead
    // of re-entering it.
    bool private _burning;

    mapping(address => bool) public isExcludedFromLimits; // Whales (treasury, miners, DEX)
    mapping(address => bool) public isMinter; // Authorized miners/staking contracts

    // FIX DC-03: per-tranche locked rewards instead of a single overwritable unlock time.
    struct RewardTranche {
        uint256 amount;
        uint256 unlockTime;
    }
    mapping(address => RewardTranche[]) private _rewardTranches;
    // FIX DC-07: FIFO head index into _rewardTranches[user]. Every tranche gets
    // unlockTime = block.timestamp + REWARD_LOCK_PERIOD (a constant) and block.timestamp never
    // decreases, so each user's array is already sorted by maturity. Pending tranches are
    // [_trancheHead[user], length). This makes "earliest unlock" O(1); previously mine() looped
    // over every pending tranche of `to` AND of devFund (~4.8k gas per tranche), so ~3.5k
    // unclaimed dev-fund tranches (one per mine() call within 30 days) pushed mine() past a
    // 16.7M per-tx gas cap and halted issuance permanently.
    mapping(address => uint256) private _trancheHead;

    // Aggregate views kept for backwards compatibility with the original public getters.
    // lockedRewards[user]    = sum of all amounts across that user's unclaimed tranches.
    // rewardUnlockTime[user] = unlock time of the *earliest* unclaimed tranche (0 if none).
    mapping(address => uint256) public lockedRewards;
    mapping(address => uint256) public rewardUnlockTime;

    // FIX DC-01: running total of minted-but-locked rewards (miner + dev fund) that have
    // not yet been claimed. This is "reserved" supply that must be counted against
    // MAX_SUPPLY even though it hasn't been minted yet, otherwise mine() + claimLockedRewards()
    // can mint past the cap once enough locked rewards accumulate.
    uint256 public pendingLockedRewards;

    // ============ Events ============
    event BlockMined(address indexed miner, uint256 amount, uint256 blockNumber);
    event HalvingOccurred(uint256 newBlockReward, uint256 blockNumber);
    event RewardsLocked(address indexed user, uint256 amount, uint256 unlockTime);
    event RewardsClaimed(address indexed user, uint256 amount);
    event DevFundUpdated(address newDevFund);
    event MinterAdded(address minter);
    event MinterRemoved(address minter);
    // FIX DC-02: new event for the renouncement action
    event MintingRenounced(address indexed caller);

    // ============ Modifiers ============
    modifier onlyMinter() {
        // SH-03 (SOLHINT-TRIAGE.md): revert string is part of the tested/integrator interface
        // solhint-disable-next-line reason-string
        require(isMinter[msg.sender], "DreamCoin: not authorized to mint");
        _;
    }

    // ============ Constructor ============
    constructor(
        address _devFund,
        address _treasury
    ) ERC20("Dreamcadian", "DCDN") ERC20Permit("Dreamcadian") /* RENAME 2026-09-23: was "DreamCoin"/"DREAM" — name collided with existing tokens */ Ownable(msg.sender) {
        require(_devFund != address(0) && _treasury != address(0), "Zero address");

        devFund = _devFund;
        treasury = _treasury;
        currentBlockReward = INITIAL_BLOCK_REWARD;
        miningStartBlock = block.number;
        lastHalvingBlock = block.number;

        // Exclude system addresses from limits
        isExcludedFromLimits[_devFund] = true;
        isExcludedFromLimits[_treasury] = true;
        isExcludedFromLimits[msg.sender] = true;

        // Pre-mine: 10% to treasury for liquidity & partnerships
        uint256 preMine = (MAX_SUPPLY * 1000) / DENOMINATOR; // 10%
        _mint(_treasury, preMine);
    }

    // ============ Mining (Proof-of-Participation) ============

    /**
     * @notice Mine new DREAM tokens through participation
     * @dev Callable by authorized minters (staking contracts, game contracts, etc.)
     * @param to Recipient of mined tokens
     * @param miningPower Amount of "work" contributed (determines share of block reward)
     */
    function mine(address to, uint256 miningPower) external onlyMinter nonReentrant returns (uint256) {
        // FIX DC-02: minting permanently disabled once renounced
        require(!mintingRenounced, "DreamCoin: minting renounced");
        // FIX DC-01: reserve supply for already-locked-but-unclaimed rewards, not just
        // circulating totalSupply(), so the true remaining headroom is calculated correctly.
        require(totalSupply() + pendingLockedRewards < MAX_SUPPLY, "DreamCoin: max supply reached");
        require(miningPower > 0, "DreamCoin: zero mining power");

        // Check for halving
        _checkHalving();

        // Calculate reward based on mining power relative to block reward
        uint256 reward = (currentBlockReward * miningPower) / DENOMINATOR;
        // FIX DC-01: remaining headroom must subtract pendingLockedRewards too
        uint256 remaining = MAX_SUPPLY - totalSupply() - pendingLockedRewards;

        if (reward > remaining) {
            reward = remaining;
        }
        require(reward > 0, "DreamCoin: no supply remaining");

        uint256 devShare = (reward * DEV_FUND_RATE) / DENOMINATOR;
        uint256 minerReward = reward - devShare;

        uint256 unlockTime = block.timestamp + REWARD_LOCK_PERIOD;

        // FIX DC-03: push a new tranche instead of overwriting rewardUnlockTime[to], so
        // previously accrued (still-locked) rewards keep their original maturity date and
        // are not re-locked by this call.
        if (minerReward > 0) {
            _rewardTranches[to].push(RewardTranche({amount: minerReward, unlockTime: unlockTime}));
            lockedRewards[to] += minerReward;
            rewardUnlockTime[to] = _earliestUnlock(to);
            // FIX DC-01: reserve this minted-later supply against the cap immediately
            pendingLockedRewards += minerReward;
            emit RewardsLocked(to, minerReward, unlockTime);
        }

        // FIX DC-05: the dev fund share is now locked on the same 30-day schedule as miner
        // rewards instead of being minted liquid immediately. This removes the unfair
        // advantage the dev fund previously had over miners who must wait out the lock.
        if (devShare > 0) {
            _rewardTranches[devFund].push(RewardTranche({amount: devShare, unlockTime: unlockTime}));
            lockedRewards[devFund] += devShare;
            rewardUnlockTime[devFund] = _earliestUnlock(devFund);
            // FIX DC-01: reserve the dev share too, since it is no longer minted instantly
            pendingLockedRewards += devShare;
            emit RewardsLocked(devFund, devShare, unlockTime);
        }

        blocksMined++;

        emit BlockMined(to, minerReward, block.number);
        return minerReward;
    }

    /**
     * @notice Claim matured (unlocked) mining rewards. Any tranches still within their
     *         30-day lock remain untouched and can be claimed in a later call.
     */
    function claimLockedRewards() external nonReentrant {
        _claimLockedRewards(type(uint256).max);
    }

    /**
     * @notice FIX DC-07: same as claimLockedRewards() but processes at most `maxTranches`
     *         matured tranches, so an address with a very large matured backlog (e.g. the dev
     *         fund, which gets one tranche per mine() call) can always claim in bounded-gas chunks.
     */
    function claimLockedRewardsUpTo(uint256 maxTranches) external nonReentrant {
        require(maxTranches > 0, "DreamCoin: zero maxTranches");
        _claimLockedRewards(maxTranches);
    }

    function _claimLockedRewards(uint256 maxTranches) internal {
        RewardTranche[] storage tranches = _rewardTranches[msg.sender];
        uint256 head = _trancheHead[msg.sender];
        uint256 len = tranches.length;
        require(head < len, "DreamCoin: no rewards to claim");

        // FIX DC-03 / DC-07: tranches are in maturity order (see _trancheHead), so sweep matured
        // tranches from the head and stop at the first one still locked. Unmatured tranches are
        // never touched.
        uint256 end = (maxTranches >= len - head) ? len : head + maxTranches;
        uint256 claimable = 0;
        while (head < end && block.timestamp >= tranches[head].unlockTime) {
            claimable += tranches[head].amount;
            delete tranches[head];
            head++;
        }
        _trancheHead[msg.sender] = head;

        require(claimable > 0, "DreamCoin: rewards locked");

        // FIX DC-01: release the reservation and re-verify the cap at mint time as a
        // defense-in-depth check (should always hold given mine()'s accounting, but this
        // guarantees claimLockedRewards() itself can never push totalSupply() over MAX_SUPPLY).
        pendingLockedRewards -= claimable;
        require(totalSupply() + claimable <= MAX_SUPPLY, "DreamCoin: max supply exceeded");

        lockedRewards[msg.sender] -= claimable;
        rewardUnlockTime[msg.sender] = _earliestUnlock(msg.sender);

        _mint(msg.sender, claimable);

        emit RewardsClaimed(msg.sender, claimable);
    }

    /**
     * @dev Internal function to check and execute halving
     */
    function _checkHalving() internal {
        if (blocksMined > 0 && blocksMined % HALVING_INTERVAL == 0) {
            if (currentBlockReward > 0) {
                currentBlockReward = currentBlockReward / 2;
                lastHalvingBlock = block.number;
                emit HalvingOccurred(currentBlockReward, block.number);
            }
        }
    }

    /**
     * @dev Returns the earliest unlockTime among a user's still-pending tranches, or 0
     *      if none remain. Used to keep the legacy `rewardUnlockTime` view accurate under
     *      the new per-tranche model (FIX DC-03). FIX DC-07: O(1) — the head of the FIFO is
     *      always the earliest pending tranche.
     */
    function _earliestUnlock(address user) internal view returns (uint256) {
        uint256 head = _trancheHead[user];
        RewardTranche[] storage tranches = _rewardTranches[user];
        return head < tranches.length ? tranches[head].unlockTime : 0;
    }

    // ============ Transfer Overrides ============

    /**
     * @dev Override transfer to implement burn and anti-whale.
     * FIX DC-04: the anti-whale check is now a pre-check performed *before* the state
     * mutation (super._update), computed against the projected post-transfer balance,
     * instead of inspecting balanceOf(to) after the balance has already changed.
     * FIX (recursion/accounting): the auto-burn transfer into `_burn(to, burnAmount)` is
     * wrapped with the `_burning` guard flag so the nested _update call it triggers skips
     * the anti-whale/auto-burn logic entirely instead of re-entering it.
     */
    function _update(address from, address to, uint256 amount) internal virtual override {
        if (_burning) {
            // Guarded internal burn leg: just move balances/totalSupply, no re-entrant logic.
            super._update(from, to, amount);
            return;
        }

        // FIX DC-04: pre-check using the projected balance the recipient will end up with
        // (net of the auto-burn that will be applied), evaluated before any state changes.
        if (from != address(0) && to != address(0) && !isExcludedFromLimits[to]) {
            uint256 projectedBurn = (amount * BURN_RATE) / DENOMINATOR;
            uint256 netReceived = amount - projectedBurn;
            require(
                balanceOf(to) + netReceived <= (MAX_SUPPLY * MAX_WALLET_PCT) / DENOMINATOR,
                "DreamCoin: exceeds max wallet"
            );
        }

        super._update(from, to, amount);

        if (from == address(0) || to == address(0)) {
            return; // Skip for mints/burns
        }

        // Auto-burn 1% of transfers
        uint256 burnAmount = (amount * BURN_RATE) / DENOMINATOR;
        if (burnAmount > 0 && balanceOf(to) >= burnAmount) {
            _burning = true;
            _burn(to, burnAmount);
            _burning = false;
            totalBurned += burnAmount;
        }
    }

    // ============ View Functions ============

    function getLockedRewards(address user) external view returns (uint256 amount, uint256 unlockTime) {
        return (lockedRewards[user], rewardUnlockTime[user]);
    }

    /**
     * @notice Full detail of a user's pending (unclaimed) reward tranches (FIX DC-03).
     */
    function getRewardTranches(address user) external view returns (RewardTranche[] memory pending) {
        // FIX DC-07: only the pending window [head, length), oldest (earliest unlock) first.
        RewardTranche[] storage tranches = _rewardTranches[user];
        uint256 head = _trancheHead[user];
        uint256 len = tranches.length;
        pending = new RewardTranche[](len - head);
        for (uint256 i = head; i < len; i++) {
            pending[i - head] = tranches[i];
        }
    }

    function getHalvingsOccurred() external view returns (uint256) {
        uint256 halvings = 0;
        uint256 reward = INITIAL_BLOCK_REWARD;
        while (reward > currentBlockReward) {
            reward = reward / 2;
            halvings++;
        }
        return halvings;
    }

    function remainingSupply() external view returns (uint256) {
        // FIX DC-01: reflect true mintable headroom net of reserved (locked) rewards
        return MAX_SUPPLY - totalSupply() - pendingLockedRewards;
    }

    // ============ Admin Functions ============

    function setDevFund(address _newDevFund) external onlyOwner {
        require(_newDevFund != address(0), "Zero address");
        devFund = _newDevFund;
        emit DevFundUpdated(_newDevFund);
    }

    function addMinter(address _minter) external onlyOwner {
        // FIX DC-02: addMinter is permanently blocked once minting has been renounced
        require(!mintingRenounced, "DreamCoin: minting renounced");
        require(_minter != address(0), "Zero address");
        isMinter[_minter] = true;
        isExcludedFromLimits[_minter] = true;
        emit MinterAdded(_minter);
    }

    function removeMinter(address _minter) external onlyOwner {
        isMinter[_minter] = false;
        emit MinterRemoved(_minter);
    }

    function setExcludedFromLimits(address account, bool excluded) external onlyOwner {
        isExcludedFromLimits[account] = excluded;
    }

    /**
     * @notice Permanently and irreversibly disables all future minting.
     * FIX DC-02: previously an empty stub; now actually revokes minter rights and flips
     * a permanent flag that addMinter()/mine() both check forever after.
     */
    function renounceMinterRights() external onlyOwner {
        require(!mintingRenounced, "DreamCoin: already renounced");

        mintingRenounced = true;
        // Revoke both the caller's (owner's) own minter flag and msg.sender explicitly;
        // in practice owner == msg.sender here, kept for clarity/defense-in-depth.
        isMinter[owner()] = false;
        isMinter[msg.sender] = false;

        emit MintingRenounced(msg.sender);
    }
}
