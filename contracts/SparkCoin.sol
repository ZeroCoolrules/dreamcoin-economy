// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol"; // FIX: OZ v5 moved ReentrancyGuard to utils/

/**
 * @title SparkCoin (SPARK)
 * @notice Ultra-fast transactional currency of the Dream Economy
 * @dev Dynamic fee structure, instant finality, merchant rewards, and cashback
 *
 * Tokenomics:
 * - Max Supply: 10,000,000,000 SPARK (high velocity, low unit cost)
 * - Transfer Fee: 0.1% base, scales down with volume
 * - Merchant Rewards: 1% cashback for accepting SPARK
 * - Instant: No staking locks, instant transfers
 * - Cashback: Users earn 0.05% back on every purchase
 *
 * Unique Features:
 * - Dynamic fee reduction based on 30-day volume
 * - Merchant loyalty program with tiered rewards
 * - Batch transfers (send to multiple recipients in one tx)
 * - Subscription payments (recurring approvals)
 * - Flash cashback (instant reward on every tx)
 *
 * ---------------------------------------------------------------------------
 * SECURITY FIX LOG (post-audit patch)
 * ---------------------------------------------------------------------------
 * SC-01 (CRITICAL): batchTransfer() computed+deducted fees manually and then called
 *   _transfer(), which re-triggered the _update() fee hook and deducted a SECOND fee.
 *   Fixed by routing all batch legs through _transferNoFee()/_settleFee(), which run
 *   under the `_inFeeProcessing` guard so _update()'s automatic fee branch is skipped.
 * SC-02 (CRITICAL): _update() -> _processFeeDistribution() -> _transfer() ->
 *   _update() re-entered the fee-hook code path (previously only prevented by the
 *   fact that every settlement leg happens to touch treasury/merchantRewardsPool).
 *   Fixed by adding an explicit `_inFeeProcessing` flag: any _update() call that
 *   happens while the flag is set just moves balances and never recomputes fees,
 *   regardless of which addresses are involved.
 * SC-03 (HIGH): processSubscription() was fully permissionless — anyone could
 *   charge (or refuse to charge, by racing) any subscriber's subscription. Fixed by
 *   restricting callers to the subscriber, the merchant on the subscription, or an
 *   owner-managed keeper allow-list, while keeping the existing due-date/active checks.
 * SC-04 (HIGH): registerMerchant(initialTier) let any address instantly claim
 *   Platinum (3x rewards) with zero volume. Fixed: self-registration always starts
 *   at tier 0 (Bronze); tier now only advances through tracked volume
 *   (upgradeMerchantTier) or an explicit owner/oracle-verified override.
 * SC-05/06 (MEDIUM): batchTransfer() was missing nonReentrant, and subscription fee
 *   deduction happened silently inside the ERC20 hook. Fixed: nonReentrant added to
 *   batchTransfer(), and processSubscription() now computes and emits the fee split
 *   explicitly via SubscriptionFeeCharged.
 * ---------------------------------------------------------------------------
 */
contract SparkCoin is ERC20, ERC20Permit, Ownable, ReentrancyGuard {

    // ============ Constants ============
    uint256 public constant MAX_SUPPLY = 10_000_000_000 * 10**18;
    uint256 public constant BASE_FEE_RATE = 10; // 0.1%
    uint256 public constant CASHBACK_RATE = 5; // 0.05% to buyer
    uint256 public constant MERCHANT_REWARD_RATE = 100; // 1% merchant reward
    uint256 public constant DENOMINATOR = 10000;

    // Volume tiers for fee reduction (30-day rolling window)
    // SH-04 (SOLHINT-TRIAGE.md): public getter name is ABI; not renamed pre-audit
    // solhint-disable-next-line var-name-mixedcase
    uint256[] public VOLUME_TIERS = [
        0,
        10000 * 10**18,    // $10k
        100000 * 10**18,   // $100k
        1000000 * 10**18,  // $1M
        10000000 * 10**18  // $10M
    ];
    // SH-04 (SOLHINT-TRIAGE.md)
    // solhint-disable-next-line var-name-mixedcase
    uint256[] public FEE_REDUCTIONS =[0, 25, 50, 75, 90]; // % reduction

    // ============ Merchant System ============
    struct Merchant {
        bool registered;
        uint256 tier; // 0-3 (bronze, silver, gold, platinum)
        uint256 totalVolume;
        uint256 rewardPoints;
        uint256 joinTime;
    }

    mapping(address => Merchant) public merchants;
    mapping(address => uint256) public user30DayVolume;
    mapping(address => uint256) public userVolumeTimestamp;

    // Tier volume requirements (index = tier)
    // SH-04 (SOLHINT-TRIAGE.md)
    // solhint-disable-next-line var-name-mixedcase
    uint256[4] public TIER_VOLUME_REQUIREMENTS = [
        0,
        10000 * 10**18,    // Silver
        100000 * 10**18,   // Gold
        1000000 * 10**18   // Platinum
    ];

    // ============ Subscriptions ============
    struct Subscription {
        address merchant;
        uint256 amount;
        uint256 interval; // seconds between payments
        uint256 nextPayment;
        uint256 maxPayments;
        uint256 paymentsMade;
        bool active;
    }

    mapping(address => mapping(uint256 => Subscription)) public subscriptions;
    mapping(address => uint256) public subscriptionCount;

    // FIX SC-03: owner-managed keeper allow-list authorized to process subscriptions
    // on behalf of subscribers (e.g. an off-chain automation bot), in addition to the
    // subscriber and the merchant themselves.
    mapping(address => bool) public authorizedKeepers;

    // ============ Batch Transfer ============
    uint256 public constant MAX_BATCH_SIZE = 100;

    // ============ Treasury ============
    address public treasury;
    address public merchantRewardsPool;

    // FIX SC-02: guard flag — while true, _update() skips fee calculation entirely and
    // just moves balances. Set around every internal settlement transfer so those legs
    // can never re-enter the fee-charging branch, however many hops deep.
    bool private _inFeeProcessing;

    // ============ Events ============
    event MerchantRegistered(address indexed merchant, uint256 tier);
    event MerchantTierUpgraded(address indexed merchant, uint256 newTier);
    event MerchantTierVerified(address indexed merchant, uint256 newTier); // FIX SC-04
    event CashbackIssued(address indexed buyer, uint256 amount, uint256 transactionValue);
    event MerchantRewardIssued(address indexed merchant, uint256 amount, uint256 transactionValue);
    event SubscriptionCreated(address indexed subscriber, uint256 indexed subId, address merchant, uint256 amount);
    event SubscriptionPaid(address indexed subscriber, uint256 indexed subId, uint256 paymentNumber);
    // FIX SC-06: explicit, evented fee split for subscription payments (previously silent)
    event SubscriptionFeeCharged(address indexed subscriber, uint256 indexed subId, uint256 grossAmount, uint256 fee, uint256 netAmount);
    event SubscriptionCanceled(address indexed subscriber, uint256 indexed subId);
    event BatchTransfer(address indexed sender, uint256 recipientCount, uint256 totalAmount);
    event FeeReduced(address indexed user, uint256 originalFee, uint256 reducedFee, uint256 tier);
    event KeeperAuthorized(address indexed keeper, bool authorized); // FIX SC-03

    // ============ Constructor ============
    constructor(
        address _treasury,
        address _merchantPool
    ) ERC20("Scintrel", "SCTL") ERC20Permit("Scintrel") /* RENAME 2026-09-23: was "SparkCoin"/"SPARK" — name collided with existing tokens */ Ownable(msg.sender) {
        require(_treasury != address(0) && _merchantPool != address(0), "Zero address");

        treasury = _treasury;
        merchantRewardsPool = _merchantPool;

        // Distribution:
        // 40% Public sale / liquidity
        _mint(_treasury, (MAX_SUPPLY * 4000) / DENOMINATOR);

        // 25% Merchant adoption rewards
        _mint(_merchantPool, (MAX_SUPPLY * 2500) / DENOMINATOR);

        // 20% Ecosystem incentives ( cashback, rewards)
        _mint(_treasury, (MAX_SUPPLY * 2000) / DENOMINATOR);

        // 10% Team (vested via treasury)
        _mint(_treasury, (MAX_SUPPLY * 1000) / DENOMINATOR);

        // 5% Community airdrops
        _mint(_treasury, (MAX_SUPPLY * 500) / DENOMINATOR);
    }

    // ============ Dynamic Fee System ============

    /**
     * @notice Calculate transfer fee based on user's 30-day volume
     * @param amount Transfer amount
     * @param user The user paying the fee (sender)
     */
    function calculateFee(uint256 amount, address user) public view returns (uint256 fee, uint256 cashback, uint256 merchantReward) {
        // Clean old volume data
        uint256 effectiveVolume = user30DayVolume[user];
        if (block.timestamp > userVolumeTimestamp[user] + 30 days) {
            effectiveVolume = 0;
        }

        // Find volume tier
        uint256 reduction = 0;
        for (uint256 i = VOLUME_TIERS.length; i > 0; i--) {
            if (effectiveVolume >= VOLUME_TIERS[i - 1]) {
                reduction = FEE_REDUCTIONS[i - 1];
                break;
            }
        }

        uint256 baseFee = (amount * BASE_FEE_RATE) / DENOMINATOR;
        fee = baseFee - ((baseFee * reduction) / 100);

        cashback = (amount * CASHBACK_RATE) / DENOMINATOR;
        merchantReward = (amount * MERCHANT_REWARD_RATE) / DENOMINATOR;

        return (fee, cashback, merchantReward);
    }

    /**
     * @notice Get current fee tier for a user
     */
    function getUserFeeTier(address user) external view returns (uint256 tier, uint256 reductionPercent) {
        uint256 volume = user30DayVolume[user];
        if (block.timestamp > userVolumeTimestamp[user] + 30 days) {
            volume = 0;
        }

        for (uint256 i = VOLUME_TIERS.length; i > 0; i--) {
            if (volume >= VOLUME_TIERS[i - 1]) {
                return (i - 1, FEE_REDUCTIONS[i - 1]);
            }
        }
        return (0, 0);
    }

    // ============ Merchant System ============

    /**
     * @dev FIX SC-04: self-registration no longer accepts an arbitrary starting tier.
     * Every merchant now starts at tier 0 (Bronze) and must earn tier upgrades through
     * tracked volume via upgradeMerchantTier(), or be advanced by the owner/oracle via
     * verifyMerchantTier(). The `initialTier` parameter is kept (must be 0) purely for
     * calldata/ABI compatibility with existing integrations that call registerMerchant(0).
     * BREAKING CHANGE: callers that previously passed initialTier > 0 will now revert.
     */
    function registerMerchant(uint256 initialTier) external {
        // SH-03 (SOLHINT-TRIAGE.md)
        // solhint-disable-next-line reason-string
        require(initialTier == 0, "SparkCoin: must register at base tier"); // FIX SC-04
        require(!merchants[msg.sender].registered, "Already registered");

        merchants[msg.sender] = Merchant({
            registered: true,
            tier: 0,
            totalVolume: 0,
            rewardPoints: 0,
            joinTime: block.timestamp
        });

        emit MerchantRegistered(msg.sender, 0);
    }

    function upgradeMerchantTier(uint256 newTier) external {
        require(merchants[msg.sender].registered, "Not a merchant");
        require(newTier > merchants[msg.sender].tier && newTier <= 3, "Invalid upgrade");

        // Tier requirements:
        // Silver (1): $10k volume
        // Gold (2): $100k volume
        // Platinum (3): $1M volume
        require(
            merchants[msg.sender].totalVolume >= TIER_VOLUME_REQUIREMENTS[newTier],
            "Insufficient volume"
        );

        merchants[msg.sender].tier = newTier;
        emit MerchantTierUpgraded(msg.sender, newTier);
    }

    /**
     * @notice Owner/oracle-verified tier assignment for cases where volume was earned
     * off-chain or needs manual/oracle attestation (e.g. migrated merchants).
     * @dev FIX SC-04: this is the only way to grant a tier without meeting the on-chain
     * volume requirement, and it is restricted to the contract owner.
     */
    function verifyMerchantTier(address merchant, uint256 tier) external onlyOwner {
        require(merchants[merchant].registered, "Not a merchant");
        require(tier <= 3, "Invalid tier");
        merchants[merchant].tier = tier;
        emit MerchantTierVerified(merchant, tier);
    }

    function getMerchantTierMultiplier(address merchant) public view returns (uint256) {
        if (!merchants[merchant].registered) return 100; // 1x base

        // Tier multipliers: Bronze 1x, Silver 1.5x, Gold 2x, Platinum 3x
        uint256[4] memory multipliers = [uint256(100), 150, 200, 300];

        return multipliers[merchants[merchant].tier];
    }

    // ============ Batch Transfer ============

    /**
     * @notice Send tokens to multiple recipients in a single transaction
     * @param recipients Array of recipient addresses
     * @param amounts Array of amounts (must match recipients length)
     */
    function batchTransfer(
        address[] calldata recipients,
        uint256[] calldata amounts
    ) external nonReentrant returns (uint256 totalAmount, uint256 totalFee) { // FIX SC-05: nonReentrant added
        require(recipients.length == amounts.length, "Length mismatch");
        require(recipients.length > 0 && recipients.length <= MAX_BATCH_SIZE, "Invalid batch size");

        for (uint256 i = 0; i < recipients.length; i++) {
            require(recipients[i] != address(0), "Zero address in batch");

            (uint256 fee, uint256 cashback, uint256 merchantReward) = calculateFee(amounts[i], msg.sender);
            uint256 netAmount = amounts[i] - fee;

            totalAmount += amounts[i];
            totalFee += fee;

            // FIX SC-01/SC-02: fee already computed above, so settle the fee legs and the
            // net transfer under the `_inFeeProcessing` guard. This is the single fee path
            // for this leg — _update() will NOT recompute/deduct a fee again.
            if (fee > 0) {
                _settleFee(fee, cashback, merchantReward, recipients[i], msg.sender);
            }
            _transferNoFee(msg.sender, recipients[i], netAmount);
        }

        _updateVolume(msg.sender, totalAmount);

        emit BatchTransfer(msg.sender, recipients.length, totalAmount);
        return (totalAmount, totalFee);
    }

    // ============ Subscriptions ============

    function createSubscription(
        address merchant,
        uint256 amount,
        uint256 interval,
        uint256 maxPayments
    ) external returns (uint256 subId) {
        require(merchant != address(0), "Zero address");
        require(amount > 0 && interval > 0 && maxPayments > 0, "Invalid params");
        require(merchants[merchant].registered || merchant == treasury, "Unregistered merchant");

        subId = subscriptionCount[msg.sender]++;
        subscriptions[msg.sender][subId] = Subscription({
            merchant: merchant,
            amount: amount,
            interval: interval,
            nextPayment: block.timestamp + interval,
            maxPayments: maxPayments,
            paymentsMade: 0,
            active: true
        });

        emit SubscriptionCreated(msg.sender, subId, merchant, amount);
        return subId;
    }

    /**
     * @dev FIX SC-03: restricted to the subscriber, the subscription's merchant, or an
     * owner-authorized keeper — no longer callable by an arbitrary third party. The
     * existing due-date (`nextPayment`) and active/completed checks act as the
     * grace/eligibility gate: a payment can only be pulled once it is actually due.
     */
    function processSubscription(address subscriber, uint256 subId) external nonReentrant {
        Subscription storage sub = subscriptions[subscriber][subId];
        require(sub.active, "Inactive");
        // SH-03 (SOLHINT-TRIAGE.md)
        // solhint-disable-next-line reason-string
        require(
            msg.sender == subscriber || msg.sender == sub.merchant || authorizedKeepers[msg.sender],
            "SparkCoin: not authorized to process this subscription"
        ); // FIX SC-03
        require(block.timestamp >= sub.nextPayment, "Too early");
        require(sub.paymentsMade < sub.maxPayments, "Completed");
        require(balanceOf(subscriber) >= sub.amount, "Insufficient balance");

        sub.paymentsMade++;
        sub.nextPayment = block.timestamp + sub.interval;

        if (sub.paymentsMade >= sub.maxPayments) {
            sub.active = false;
        }

        // FIX SC-06: compute and settle the fee explicitly (instead of relying on the
        // implicit _update() fee hook) so the merchant's net payment and the fee split
        // are both visible on-chain via SubscriptionFeeCharged, rather than silently
        // reducing what the merchant receives.
        (uint256 fee, uint256 cashback, uint256 merchantReward) = calculateFee(sub.amount, subscriber);
        uint256 netAmount = sub.amount - fee;

        if (fee > 0) {
            _settleFee(fee, cashback, merchantReward, sub.merchant, subscriber);
        }
        _transferNoFee(subscriber, sub.merchant, netAmount);
        _updateVolume(subscriber, sub.amount);

        emit SubscriptionFeeCharged(subscriber, subId, sub.amount, fee, netAmount);

        // Update merchant volume
        if (merchants[sub.merchant].registered) {
            merchants[sub.merchant].totalVolume += sub.amount;
        }

        emit SubscriptionPaid(subscriber, subId, sub.paymentsMade);
    }

    function cancelSubscription(uint256 subId) external {
        Subscription storage sub = subscriptions[msg.sender][subId];
        require(sub.active, "Inactive");

        sub.active = false;
        emit SubscriptionCanceled(msg.sender, subId);
    }

    // ============ Internal Fee Processing ============

    /**
     * @dev FIX SC-01/SC-02: moves `amount` without letting _update() recompute a fee.
     * The `_inFeeProcessing` guard makes any nested _update() call (triggered by the
     * standard ERC20 `_transfer`) a plain balance move.
     */
    function _transferNoFee(address from, address to, uint256 amount) internal {
        bool wasProcessing = _inFeeProcessing;
        _inFeeProcessing = true;
        _transfer(from, to, amount);
        _inFeeProcessing = wasProcessing;
    }

    /**
     * @dev FIX SC-01/SC-02: runs _processFeeDistribution() with the guard active so its
     * internal settlement transfers (treasury fee, buyer cashback, merchant reward)
     * cannot re-enter the fee-charging branch of _update(), however many legs deep.
     */
    function _settleFee(
        uint256 fee,
        uint256 cashback,
        uint256 merchantReward,
        address recipient,
        address sender
    ) internal {
        bool wasProcessing = _inFeeProcessing;
        _inFeeProcessing = true;
        _processFeeDistribution(fee, cashback, merchantReward, recipient, sender);
        _inFeeProcessing = wasProcessing;
    }

    function _processFeeDistribution(
        uint256 fee,
        uint256 cashback,
        uint256 merchantReward,
        address recipient,
        address sender
    ) internal {
        // Send fee to treasury
        _transfer(sender, treasury, fee);

        // Issue cashback to buyer (from treasury)
        if (cashback > 0) {
            _transfer(treasury, sender, cashback);
            emit CashbackIssued(sender, cashback, fee * DENOMINATOR / BASE_FEE_RATE);
        }

        // Issue merchant reward if recipient is registered merchant
        if (merchants[recipient].registered && merchantReward > 0) {
            uint256 multiplier = getMerchantTierMultiplier(recipient);
            uint256 boostedReward = (merchantReward * multiplier) / 100;

            _transfer(merchantRewardsPool, recipient, boostedReward);
            merchants[recipient].totalVolume += fee * DENOMINATOR / BASE_FEE_RATE;
            merchants[recipient].rewardPoints += boostedReward;

            emit MerchantRewardIssued(recipient, boostedReward, fee * DENOMINATOR / BASE_FEE_RATE);
        }
    }

    function _updateVolume(address user, uint256 amount) internal {
        if (block.timestamp > userVolumeTimestamp[user] + 30 days) {
            user30DayVolume[user] = 0;
        }
        user30DayVolume[user] += amount;
        userVolumeTimestamp[user] = block.timestamp;
    }

    // ============ Transfer Override ============

    function _update(address from, address to, uint256 amount) internal virtual override {
        // FIX SC-02: while a fee settlement is in progress (batch legs, subscription
        // payments, or the treasury/cashback/merchant-reward legs below), skip the fee
        // branch entirely and just move balances. This is the single guard that makes
        // the fee logic non-reentrant, independent of which addresses are involved.
        if (_inFeeProcessing) {
            super._update(from, to, amount);
            return;
        }

        // Skip fee logic on mints/burns and contract interactions
        if (from == address(0) || to == address(0) ||
            from == treasury || to == treasury ||
            from == merchantRewardsPool || to == merchantRewardsPool) {
            super._update(from, to, amount);
            return;
        }

        (uint256 fee, uint256 cashback, uint256 merchantReward) = calculateFee(amount, from);

        uint256 netAmount = amount - fee;

        // Transfer net amount
        super._update(from, to, netAmount);

        // Process fee if any
        if (fee > 0) {
            // FIX SC-02: guarded settlement — see _settleFee()
            _settleFee(fee, cashback, merchantReward, to, from);
        }

        // Update sender's volume
        _updateVolume(from, amount);
    }

    // ============ Admin ============

    function setTreasury(address _treasury) external onlyOwner {
        require(_treasury != address(0), "Zero address");
        treasury = _treasury;
    }

    function setMerchantRewardsPool(address _pool) external onlyOwner {
        require(_pool != address(0), "Zero address");
        merchantRewardsPool = _pool;
    }

    /**
     * @notice Authorize/revoke an off-chain keeper allowed to call processSubscription()
     * on behalf of subscribers. FIX SC-03.
     */
    function setAuthorizedKeeper(address keeper, bool authorized) external onlyOwner {
        require(keeper != address(0), "Zero address");
        authorizedKeepers[keeper] = authorized;
        emit KeeperAuthorized(keeper, authorized);
    }

    function distributeAirdrop(address[] calldata recipients, uint256[] calldata amounts) external onlyOwner {
        require(recipients.length == amounts.length, "Length mismatch");
        for (uint256 i = 0; i < recipients.length; i++) {
            _transfer(treasury, recipients[i], amounts[i]);
        }
    }
}
