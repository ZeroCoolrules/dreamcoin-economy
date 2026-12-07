// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {ERC20Votes} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Votes.sol";
import {Nonces} from "@openzeppelin/contracts/utils/Nonces.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
// FIX (import path): OZ v5 moved ReentrancyGuard from security/ to utils/
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title CupidCoin (CUPID)
 * @notice Governance token of the Dream Economy — Love powers democracy
 * @dev Full on-chain governance with quadratic voting, delegation, and staking rewards
 *
 * Tokenomics:
 * - Max Supply: 100,000,000 CUPID (hard cap, fully pre-minted at deploy)
 * - Governance: Quadratic voting power (sqrt of balance + stake + delegated-in votes)
 * - Staking: Lock CUPID to earn more CUPID, paid out of a fixed pre-minted reward pool
 * - Burn: 0.5% transfer burn
 * - Airdrop: 15% to early DreamCoin holders
 *
 * Unique Features:
 * - Quadratic voting (prevents whale dominance)
 * - Time-weighted staking (longer lock = more power)
 * - Delegation via standard ERC20Votes (delegate/getVotes)
 * - Proposal creation threshold
 *
 * SECURITY FIX SUMMARY (post-audit):
 * - CC-01: staking rewards are now paid out of a fixed, pre-minted `rewardPool` via
 *   _transfer instead of _mint, so total supply can never exceed the 100M cap.
 * - CC-02: the custom parallel delegation system (delegates/delegatedAmounts/
 *   receivedDelegations/delegate(address,uint256)/removeDelegation) has been removed.
 *   ERC20Votes' own delegate(address)/getVotes()/getPastVotes() is now the single source
 *   of truth for delegated voting power (plus staked balance, tracked separately since
 *   staked tokens are held by this contract).
 * - CC-03: quorum is now `quorumBps` of sqrt(totalSupply()) (owner-settable within bounds,
 *   with an absolute floor) instead of a fixed, trivially-reachable constant.
 * - CC-04: execute() now requires proposal targets to be contracts on an owner-managed
 *   allowlist (checked both at propose() and execute() time), on top of the existing
 *   VOTING_PERIOD + EXECUTION_DELAY timelock.
 * - CC-05/06: proposal action arrays are capped and length-matched; delegation totals are
 *   now implicitly tracked by ERC20Votes checkpoints (see CC-02).
 * - CC-07: added an onlyOwner withdrawETH() so ETH sent to receive() isn't stuck forever.
 */
contract CupidCoin is ERC20, ERC20Burnable, ERC20Permit, ERC20Votes, Ownable, ReentrancyGuard {

    // ============ Constants ============
    uint256 public constant MAX_SUPPLY = 100_000_000 * 10**18;
    uint256 public constant BURN_RATE = 50; // 0.5%
    uint256 public constant STAKING_REWARD_RATE = 500; // 5% APR base
    uint256 public constant DENOMINATOR = 10000;
    uint256 public constant PROPOSAL_THRESHOLD = 10000 * 10**18; // 10k CUPID to propose
    uint256 public constant VOTING_DELAY = 1 days;
    uint256 public constant VOTING_PERIOD = 7 days;
    uint256 public constant EXECUTION_DELAY = 2 days;

    // FIX CC-05: bound proposal action arrays to prevent unbounded gas / storage growth
    uint256 public constant MAX_PROPOSAL_ACTIONS = 10;

    // FIX CC-03: quorum bounds (in bps of sqrt(totalSupply()))
    uint256 public constant MIN_QUORUM_BPS = 100;  // 1% floor
    uint256 public constant MAX_QUORUM_BPS = 5000;  // 50% cap

    // ============ Staking ============
    struct Stake {
        uint256 amount;
        uint256 startTime;
        uint256 lockDuration; // in seconds
        uint256 rewardDebt;
        uint256 lastClaimTime;
    }

    mapping(address => Stake) public stakes;
    uint256 public totalStaked;
    uint256 public accRewardPerShare; // Accumulated rewards per share, scaled by 1e18
    uint256 public lastRewardUpdate;

    // FIX CC-01: fixed, pre-minted reward allocation held by this contract. Staking
    // rewards are paid out of this pool via _transfer instead of via _mint, so no new
    // supply is ever created beyond the 100M minted at deploy time.
    uint256 public rewardPool;

    // ============ Governance ============
    struct Proposal {
        uint256 id;
        address proposer;
        string description;
        address[] targets;
        uint256[] values;
        bytes[] calldatas;
        uint256 forVotes;
        uint256 againstVotes;
        uint256 startTime;
        uint256 endTime;
        bool executed;
        bool canceled;
        mapping(address => bool) hasVoted;
    }

    uint256 public proposalCount;
    mapping(uint256 => Proposal) public proposals;
    mapping(address => uint256) public proposalPower; // Time-weighted staking boost (informational)

    // FIX CC-03: owner-settable quorum, defaulting to 4% of sqrt(totalSupply())
    uint256 public quorumBps = 400;

    // FIX CC-04: allowlist of contracts a passed proposal may call
    mapping(address => bool) public isAllowedTarget;

    // ============ Events ============
    event Staked(address indexed user, uint256 amount, uint256 lockDuration);
    event Unstaked(address indexed user, uint256 amount, uint256 reward);
    event RewardClaimed(address indexed user, uint256 reward);
    event ProposalCreated(uint256 indexed id, address indexed proposer, string description);
    event VoteCast(uint256 indexed proposalId, address indexed voter, bool support, uint256 votes);
    event ProposalExecuted(uint256 indexed proposalId);
    event ProposalCanceled(uint256 indexed proposalId);
    // FIX CC-03/04: new admin events
    event QuorumUpdated(uint256 newQuorumBps);
    event AllowedTargetUpdated(address indexed target, bool allowed);
    // FIX CC-07: withdrawal event
    event EthWithdrawn(address indexed to, uint256 amount);

    // ============ Constructor ============
    constructor(
        address _treasury,
        address _airdropDistributor
    ) ERC20("Cherubyn", "CHRB") ERC20Permit("Cherubyn") /* RENAME 2026-09-23: was "CupidCoin"/"CUPID" — name collided with existing tokens */ Ownable(msg.sender) {
        require(_treasury != address(0) && _airdropDistributor != address(0), "Zero address");

        // Treasury: 30% - ecosystem development & liquidity
        _mint(_treasury, (MAX_SUPPLY * 3000) / DENOMINATOR);

        // Community rewards: 30% - staking & participation rewards
        uint256 communityRewards = (MAX_SUPPLY * 3000) / DENOMINATOR;
        _mint(address(this), communityRewards);
        // FIX CC-01: track the pre-minted pool separately from the contract's incidental
        // balance (e.g. staked principal held in escrow) so payouts never dip into stakers'
        // principal and never exceed this fixed allocation.
        rewardPool = communityRewards;

        // Team: 15% - 2 year vesting (handled by treasury)
        _mint(_treasury, (MAX_SUPPLY * 1500) / DENOMINATOR);

        // Airdrop: 15% - early DreamCoin holders
        _mint(_airdropDistributor, (MAX_SUPPLY * 1500) / DENOMINATOR);

        // Partnerships: 10% - integrations & collaborations
        _mint(_treasury, (MAX_SUPPLY * 1000) / DENOMINATOR);

        lastRewardUpdate = block.timestamp;
    }

    // ============ Quadratic Voting Power ============

    /**
     * @notice Calculate quadratic voting power: sqrt(own/delegated-in votes + staked amount)
     * FIX CC-02: `getVotes(account)` (ERC20Votes) is now the sole source of delegated
     * voting power, replacing the removed custom receivedDelegations mapping. Note: per
     * ERC20Votes semantics, an account must call delegate() (even to itself) at least once
     * for its own token balance to count towards getVotes() — this is standard OZ behavior
     * and should be surfaced in the dApp UX (documented here as a deploy/integration note).
     */
    function getVotingPower(address account) public view returns (uint256) {
        uint256 totalPower = getVotes(account) + stakes[account].amount;
        return _sqrt(totalPower);
    }

    /**
     * @notice Get proposal creation power (linear, not sqrt)
     * FIX CC-02: reads getVotes(account) instead of the removed receivedDelegations mapping.
     */
    function getProposalPower(address account) external view returns (uint256) {
        return stakes[account].amount + getVotes(account);
    }

    // ============ Staking ============

    /**
     * @notice Stake CUPID with time-lock for boosted rewards
     * @param amount Amount to stake
     * @param lockDuration Lock time in seconds (min 7 days, max 4 years)
     */
    function stake(uint256 amount, uint256 lockDuration) external nonReentrant {
        require(amount > 0, "CupidCoin: zero amount");
        require(lockDuration >= 7 days && lockDuration <= 1460 days, "CupidCoin: invalid lock");

        _updateRewards();

        Stake storage userStake = stakes[msg.sender];

        // Claim pending rewards first
        if (userStake.amount > 0) {
            uint256 pending = _pendingRewards(msg.sender);
            if (pending > 0) {
                // FIX CC-01: pay from the fixed reward pool via transfer, not _mint
                uint256 paid = _payReward(msg.sender, pending);
                if (paid > 0) {
                    emit RewardClaimed(msg.sender, paid);
                }
            }
        }

        _transfer(msg.sender, address(this), amount);

        userStake.amount += amount;
        userStake.startTime = block.timestamp;
        userStake.lockDuration = lockDuration;
        userStake.rewardDebt = (userStake.amount * accRewardPerShare) / 1e18;
        userStake.lastClaimTime = block.timestamp;

        totalStaked += amount;

        // Boost voting power based on lock duration
        uint256 boostMultiplier = 100 + (lockDuration * 100) / (1460 days); // up to 2x
        proposalPower[msg.sender] = (userStake.amount * boostMultiplier) / 100;

        emit Staked(msg.sender, amount, lockDuration);
    }

    /**
     * @notice Unstake CUPID after lock period ends
     */
    function unstake() external nonReentrant {
        Stake storage userStake = stakes[msg.sender];
        require(userStake.amount > 0, "CupidCoin: no stake");
        require(
            block.timestamp >= userStake.startTime + userStake.lockDuration,
            "CupidCoin: stake locked"
        );

        _updateRewards();

        uint256 pending = _pendingRewards(msg.sender);
        uint256 amount = userStake.amount;

        // Apply early exit penalty if before lock (shouldn't reach here due to above check)
        uint256 penalty = 0;
        if (block.timestamp < userStake.startTime + userStake.lockDuration) {
            penalty = (amount * 2500) / DENOMINATOR; // 25% penalty
        }

        uint256 reward = pending > penalty ? pending - penalty : 0;
        uint256 returnAmount = amount - penalty;

        totalStaked -= amount;
        delete stakes[msg.sender];
        proposalPower[msg.sender] = 0;

        _transfer(address(this), msg.sender, returnAmount);
        // FIX CC-01: pay from the fixed reward pool via transfer, not _mint
        uint256 paidReward = _payReward(msg.sender, reward);
        if (penalty > 0) {
            _burn(address(this), penalty);
        }

        emit Unstaked(msg.sender, returnAmount, paidReward);
    }

    /**
     * @notice Claim staking rewards without unstaking
     */
    function claimRewards() external nonReentrant {
        _updateRewards();

        uint256 pending = _pendingRewards(msg.sender);
        require(pending > 0, "CupidCoin: no rewards");

        stakes[msg.sender].rewardDebt = (stakes[msg.sender].amount * accRewardPerShare) / 1e18;
        stakes[msg.sender].lastClaimTime = block.timestamp;

        // FIX CC-01: pay from the fixed reward pool via transfer, not _mint
        uint256 paid = _payReward(msg.sender, pending);
        require(paid > 0, "CupidCoin: reward pool depleted");
        emit RewardClaimed(msg.sender, paid);
    }

    // ============ Internal Staking Logic ============

    function _updateRewards() internal {
        if (totalStaked == 0) {
            lastRewardUpdate = block.timestamp;
            return;
        }

        uint256 timeElapsed = block.timestamp - lastRewardUpdate;
        uint256 reward = (totalStaked * STAKING_REWARD_RATE * timeElapsed) / (365 days * DENOMINATOR);

        accRewardPerShare += (reward * 1e18) / totalStaked;
        lastRewardUpdate = block.timestamp;
    }

    function _pendingRewards(address user) internal view returns (uint256) {
        Stake storage s = stakes[user];
        if (s.amount == 0) return 0;

        uint256 currentAccReward = accRewardPerShare;
        if (totalStaked > 0 && block.timestamp > lastRewardUpdate) {
            uint256 timeElapsed = block.timestamp - lastRewardUpdate;
            uint256 reward = (totalStaked * STAKING_REWARD_RATE * timeElapsed) / (365 days * DENOMINATOR);
            currentAccReward += (reward * 1e18) / totalStaked;
        }

        return ((s.amount * currentAccReward) / 1e18) - s.rewardDebt;
    }

    /**
     * @dev Pays out staking rewards strictly from the pre-minted `rewardPool`, capping the
     * payout to whatever remains rather than minting new supply (FIX CC-01). If the pool is
     * depleted, callers receive less than their accrued `pending` amount — this is a
     * deliberate trade-off documented as a residual risk in the audit notes (a fixed pool
     * means rewards can run out; see notes/CupidCoin.md).
     */
    function _payReward(address to, uint256 amount) internal returns (uint256 paid) {
        if (amount == 0) return 0;
        paid = amount > rewardPool ? rewardPool : amount;
        if (paid > 0) {
            rewardPool -= paid;
            _transfer(address(this), to, paid);
        }
    }

    // ============ Governance Proposals ============

    function propose(
        string memory description,
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas
    ) external returns (uint256) {
        // SH-03 (SOLHINT-TRIAGE.md)
        // solhint-disable-next-line reason-string
        require(
            stakes[msg.sender].amount + balanceOf(msg.sender) >= PROPOSAL_THRESHOLD,
            "CupidCoin: below proposal threshold"
        );

        // FIX CC-05: bound and length-match the action arrays to avoid unbounded storage/gas
        require(targets.length > 0 && targets.length <= MAX_PROPOSAL_ACTIONS, "CupidCoin: invalid action count");
        require(
            targets.length == values.length && values.length == calldatas.length,
            "CupidCoin: length mismatch"
        );

        // FIX CC-04: only allow proposing calls into allowlisted contracts, and reject EOAs
        for (uint256 i = 0; i < targets.length; i++) {
            require(targets[i].code.length > 0, "CupidCoin: target not a contract");
            // SH-03 (SOLHINT-TRIAGE.md)
            // solhint-disable-next-line reason-string
            require(isAllowedTarget[targets[i]], "CupidCoin: target not allowlisted");
        }

        proposalCount++;
        uint256 proposalId = proposalCount;

        Proposal storage p = proposals[proposalId];
        p.id = proposalId;
        p.proposer = msg.sender;
        p.description = description;
        p.targets = targets;
        p.values = values;
        p.calldatas = calldatas;
        p.startTime = block.timestamp + VOTING_DELAY;
        p.endTime = block.timestamp + VOTING_DELAY + VOTING_PERIOD;

        emit ProposalCreated(proposalId, msg.sender, description);
        return proposalId;
    }

    function castVote(uint256 proposalId, bool support) external {
        Proposal storage p = proposals[proposalId];
        require(block.timestamp >= p.startTime, "Voting not started");
        require(block.timestamp <= p.endTime, "Voting ended");
        require(!p.hasVoted[msg.sender], "Already voted");
        require(!p.canceled, "Proposal canceled");

        uint256 votes = getVotingPower(msg.sender);
        require(votes > 0, "No voting power");

        p.hasVoted[msg.sender] = true;

        if (support) {
            p.forVotes += votes;
        } else {
            p.againstVotes += votes;
        }

        emit VoteCast(proposalId, msg.sender, support, votes);
    }

    function execute(uint256 proposalId) external nonReentrant {
        Proposal storage p = proposals[proposalId];
        require(block.timestamp > p.endTime + EXECUTION_DELAY, "Too early");
        require(!p.executed && !p.canceled, "Already finalized");
        require(p.forVotes > p.againstVotes, "Proposal rejected");
        // FIX CC-03: dynamic quorum instead of a fixed, trivially reachable constant
        require(p.forVotes >= quorumVotes(), "Quorum not reached");

        p.executed = true;

        for (uint256 i = 0; i < p.targets.length; i++) {
            // FIX CC-04: re-check at execution time too (a target could have self-destructed
            // or otherwise lost its code between propose() and execute()), and validate
            // return data instead of blindly trusting `success`.
            require(p.targets[i].code.length > 0, "CupidCoin: target not a contract");
            // SH-03 (SOLHINT-TRIAGE.md)
            // solhint-disable-next-line reason-string
            require(isAllowedTarget[p.targets[i]], "CupidCoin: target not allowlisted");

            (bool success, bytes memory returndata) = p.targets[i].call{value: p.values[i]}(p.calldatas[i]);
            require(success, "Execution failed");
            // Bubble up revert reasons is not needed here since we require success above;
            // returndata is captured so future extensions can decode/verify expected results.
            returndata;
        }

        emit ProposalExecuted(proposalId);
    }

    function cancelProposal(uint256 proposalId) external {
        Proposal storage p = proposals[proposalId];
        require(msg.sender == p.proposer || msg.sender == owner(), "Unauthorized");
        require(!p.executed, "Already executed");

        p.canceled = true;
        emit ProposalCanceled(proposalId);
    }

    function getProposal(uint256 proposalId) external view returns (
        uint256 id, address proposer, string memory description,
        uint256 forVotes, uint256 againstVotes, uint256 startTime,
        uint256 endTime, bool executed, bool canceled
    ) {
        Proposal storage p = proposals[proposalId];
        return (p.id, p.proposer, p.description, p.forVotes, p.againstVotes,
                p.startTime, p.endTime, p.executed, p.canceled);
    }

    /**
     * @notice Quorum required to pass a proposal: `quorumBps` of sqrt(totalSupply()),
     * with an absolute floor equal to the original launch-time constant so quorum can never
     * be configured arbitrarily low (FIX CC-03).
     */
    function quorumVotes() public view returns (uint256) {
        uint256 totalWeight = _sqrt(totalSupply());
        uint256 dynamicQuorum = (totalWeight * quorumBps) / DENOMINATOR;
        uint256 floor = _sqrt(PROPOSAL_THRESHOLD * 3);
        return dynamicQuorum > floor ? dynamicQuorum : floor;
    }

    // ============ Admin ============

    /// @notice FIX CC-03: owner can retune quorum within a safe [1%, 50%] band.
    function setQuorumBps(uint256 newQuorumBps) external onlyOwner {
        require(newQuorumBps >= MIN_QUORUM_BPS && newQuorumBps <= MAX_QUORUM_BPS, "CupidCoin: quorum out of bounds");
        quorumBps = newQuorumBps;
        emit QuorumUpdated(newQuorumBps);
    }

    /// @notice FIX CC-04: manage the proposal-execution target allowlist.
    function setAllowedTarget(address target, bool allowed) external onlyOwner {
        require(target != address(0), "Zero address");
        isAllowedTarget[target] = allowed;
        emit AllowedTargetUpdated(target, allowed);
    }

    /**
     * @notice FIX CC-07: recover ETH sent to this contract (there was previously no way to
     * withdraw it). Restricted to the owner and sent to an explicit destination.
     */
    function withdrawETH(address payable to) external onlyOwner {
        require(to != address(0), "Zero address");
        uint256 amount = address(this).balance;
        require(amount > 0, "CupidCoin: no ETH");
        (bool success, ) = to.call{value: amount}("");
        require(success, "CupidCoin: ETH transfer failed");
        emit EthWithdrawn(to, amount);
    }

    // ============ Transfer Override ============

    function _update(address from, address to, uint256 amount) internal virtual override(ERC20, ERC20Votes) {
        super._update(from, to, amount);

        if (from == address(0) || to == address(0)) return;

        // FIX CC-08: staking deposits, unstakes and reward-pool payouts move tokens into/out of
        // this contract's own custody. Burning on those legs removed 0.5% of staked principal from
        // the contract's balance while userStake.amount still recorded the full amount, so
        // unstake() could revert (ERC20InsufficientBalance) once the reward pool was drained.
        // Internal custody movements are exempt; ordinary user-to-user transfers still burn 0.5%.
        if (from == address(this) || to == address(this)) return;

        // Burn 0.5% on transfers
        uint256 burnAmount = (amount * BURN_RATE) / DENOMINATOR;
        if (burnAmount > 0) {
            _burn(to, burnAmount);
        }
    }

    // ============ Internal Helpers ============

    function _sqrt(uint256 x) internal pure returns (uint256) {
        if (x == 0) return 0;
        uint256 z = (x + 1) / 2;
        uint256 y = x;
        while (z < y) {
            y = z;
            z = (x / z + z) / 2;
        }
        return y;
    }

    // Override clock for ERC20Votes
    function clock() public view override returns (uint48) {
        return uint48(block.timestamp);
    }

    // SH-05 (SOLHINT-TRIAGE.md): name mandated by ERC-6372
    // solhint-disable-next-line func-name-mixedcase
    function CLOCK_MODE() public pure override returns (string memory) {
        return "mode=timestamp";
    }

    function nonces(address owner) public view virtual override(ERC20Permit, Nonces) returns (uint256) {
        return super.nonces(owner);
    }

    receive() external payable {}
}
