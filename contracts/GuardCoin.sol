// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol"; // FIX GC-04: SafeERC20 for value-bearing transfers
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol"; // FIX: OZ v5 path is utils/, not security/

/**
 * @dev Minimal Chainlink-compatible price feed interface (same selectors/ABI as
 * the chainlink-contracts npm package's AggregatorV3Interface). Declared locally so
 * this contract has no hard dependency on the chainlink npm package; any real
 * AggregatorV3Interface deployment address can be passed in directly. FIX GC-05.
 */
interface AggregatorV3Interface {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external
        view
        returns (
            uint80 roundId,
            int256 answer,
            uint256 startedAt,
            uint256 updatedAt,
            uint80 answeredInRound
        );
}

/**
 * @title GuardCoin (GUARD)
 * @notice Stability & insurance reserve token — The safety net of the Dream Economy
 * @dev Collateral-backed, yield-generating reserve that stabilizes the ecosystem during volatility
 *
 * Tokenomics:
 * - Max Supply: 10,000,000 GUARD (ultra scarce)
 * - Backing: Each GUARD is backed by a basket of assets (ETH, DREAM, stablecoins)
 * - Yield: 8-15% APR from protocol fees and collateral yield
 * - Insurance: Provides coverage during market crashes (payouts to holders)
 * - Bonding: Mint GUARD by depositing collateral at a discount
 * - Redeem: Burn GUARD to reclaim collateral (with time lock)
 *
 * Unique Features:
 * - Dynamic collateral ratio (150-300% based on market conditions)
 * - Circuit breaker: Automatic buybacks during crashes
 * - Protocol-owned liquidity: Treasury owns LP positions
 * - Rebase rewards: Yield distributed via balance increases
 * - Emergency fund: 20% of treasury for crisis payouts
 *
 * ============================================================================
 * POST-AUDIT ARCHITECTURE NOTES (read before modifying)
 * ============================================================================
 * FIX GC-01: The token now uses a clean share-based ("gons") rebase model.
 *   - OpenZeppelin's private ERC20 storage (`_balances` / `_totalSupply`) now holds
 *     SHARES, not display tokens.
 *   - `index` (1e18-scaled) is the single source of truth for shares -> tokens.
 *   - `balanceOf()` / `totalSupply()` convert shares -> tokens for display.
 *   - `_update()` is the ONLY place token amounts are converted to shares, and it
 *     converts exactly once for mint, burn AND transfer. No other function may
 *     read/write raw super.balanceOf()/super.totalSupply() directly.
 *
 * FIX GC-03: Insurance payouts no longer replay `payoutHistory` against a caller's
 *   *current* balance (which let a buyer retroactively claim payouts that happened
 *   before they held any tokens). Instead we use a standard cumulative
 *   reward-per-share accumulator (`rewardPerShareStored`), settled into
 *   `rewards[account]` / `rewardDebt[account]` on every share-balance change
 *   (mint/burn/transfer) via `_settleRewards()` inside `_update()`. A holder can only
 *   accrue rewards for the shares they hold *between* settlements, which is the
 *   on-chain equivalent of a per-round balance snapshot without needing to iterate
 *   over all holders. `payoutHistory` is retained for off-chain/UI reporting only.
 */
// SH-06 (SOLHINT-TRIAGE.md): 36 state vars; splitting is an architectural change deferred past audit
// solhint-disable-next-line max-states-count
contract GuardCoin is ERC20, ERC20Permit, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20; // FIX GC-04

    // ============ Constants ============
    uint256 public constant MAX_SUPPLY = 10_000_000 * 10**18;
    uint256 public constant BASE_COLLATERAL_RATIO = 20000; // 200% = 2:1 backing
    uint256 public constant MIN_COLLATERAL_RATIO = 15000; // 150%
    uint256 public constant MAX_COLLATERAL_RATIO = 30000; // 300%
    uint256 public constant BOND_DISCOUNT_BASE = 500; // 5% discount when bonding
    uint256 public constant REDEEM_LOCK_DAYS = 14;
    uint256 public constant INSURANCE_PAYOUT_PCT = 2000; // 20% of emergency fund max payout
    uint256 public constant DENOMINATOR = 10000;

    // FIX GC-06: multi-signer circuit breaker + timelocked owner override
    uint256 public constant OVERRIDE_TIMELOCK = 2 days;

    // ============ Collateral Assets ============
    // FIX GC-05: struct now carries a per-asset Chainlink-compatible price feed.
    // This is a BREAKING ABI CHANGE to the auto-generated `collateralAssets(uint256)`
    // getter (extra return field) and to `addCollateralAsset` (extra constructor-time
    // arg). See notes/GuardCoin.md.
    struct CollateralAsset {
        address token;
        uint256 weight; // Out of 10000
        bool active;
        address priceFeed; // FIX GC-05: Chainlink AggregatorV3Interface for this asset
    }

    CollateralAsset[] public collateralAssets;
    // FIX GC-07: O(1) lookup + enables swap-and-pop removal without a linear scan.
    // Value is (index in collateralAssets + 1); 0 means "not present".
    mapping(address => uint256) private collateralIndexOf;
    mapping(address => uint256) public collateralDeposits; // Total deposits per asset

    // FIX GC-05: staleness window for oracle prices, owner-tunable.
    uint256 public priceStalenessThreshold = 1 hours;

    // ============ Bonding ============
    struct Bond {
        uint256 guardAmount;     // GUARD received
        uint256 collateralValue; // Value of collateral deposited
        uint256 vestingEnd;      // When bonding discount fully vests
        uint256 bondedAt;
    }

    mapping(address => Bond[]) public bonds;
    uint256 public totalCollateralValue;

    // ============ Redemption Queue ============
    struct Redemption {
        address token;
        uint256 amount;
        uint256 requestTime;
        bool fulfilled;
    }

    mapping(address => Redemption[]) public redemptionQueue;

    // ============ Insurance Fund ============
    uint256 public insuranceFundBalance;
    uint256 public totalPayoutsMade;

    struct Payout {
        uint256 timestamp;
        uint256 amountPerToken;
        uint256 totalPaid;
        string reason;
    }

    Payout[] public payoutHistory;
    // FIX GC-03: retained for off-chain/UI display only; no longer used to gate
    // claim eligibility (the reward-per-share accumulator below does that now).
    mapping(address => uint256) public lastPayoutClaimed;

    // FIX GC-03: reward-per-share accumulator (1e18-scaled), denominated in
    // "tokens owed per raw share".
    uint256 public rewardPerShareStored;
    mapping(address => uint256) public rewardDebt;   // last-settled rewardPerShareStored per user
    mapping(address => uint256) public rewards;       // settled, unclaimed token rewards per user

    // ============ Protocol Parameters ============
    uint256 public currentCollateralRatio = BASE_COLLATERAL_RATIO;
    bool public circuitBreakerActive;
    uint256 public circuitBreakerThreshold = 5000; // 50% price drop triggers it
    uint256 public lastPriceCheck;
    uint256 public lastKnownPrice = 1e18; // Start at $1 (18 decimals)

    // ============ Rebase ============
    uint256 public index = 1e18; // Scales shares -> tokens; FIX GC-01: single source of truth
    // NOTE: these two mappings are unused legacy fields kept only for storage-layout
    // stability; they are not read/written anywhere in the fixed contract.
    mapping(address => uint256) public indexedBalances;
    uint256 public indexedTotalSupply;

    // ============ Yield Sources ============
    mapping(address => uint256) public yieldAccrued; // Per asset
    uint256 public totalYieldAccrued;

    // ============ Treasury ============
    address public treasury;

    // FIX GC-06: single `oracle` address replaced by a multi-signer set + threshold.
    mapping(address => bool) public isOracle;
    uint256 public oracleCount;
    uint256 public oracleThreshold; // number of matching oracle votes required

    // Rolling price-vote round (must all agree on the same price within a window)
    uint256 private _priceRoundId;
    uint256 public pendingPrice;
    uint256 public pendingPriceVotes;
    uint256 public pendingPriceTimestamp;
    uint256 public constant ORACLE_VOTE_WINDOW = 15 minutes;
    mapping(uint256 => mapping(address => bool)) private _hasVotedInRound;

    // FIX GC-06: timelocked owner emergency override (backstop if oracle set stalls)
    bool public overridePending;
    bool public pendingOverrideActivate;
    uint256 public overrideEta;

    // ============ Events ============
    event Bonded(address indexed user, uint256 collateralValue, uint256 guardAmount, uint256 vestingEnd);
    event RedemptionRequested(address indexed user, address token, uint256 amount, uint256 unlockTime);
    event RedemptionFulfilled(address indexed user, address token, uint256 amount);
    event CollateralAdded(address indexed token, uint256 weight);
    event CollateralRemoved(address indexed token);
    event InsurancePayout(uint256 indexed payoutId, uint256 amountPerToken, string reason);
    event PayoutClaimed(address indexed user, uint256 amount);
    event CircuitBreakerTriggered(uint256 price);
    event CircuitBreakerReset();
    event Rebase(uint256 newIndex);
    event YieldDistributed(uint256 amount);
    event CollateralRatioUpdated(uint256 newRatio);
    // New events (additive, non-breaking) for the fixes below
    event OracleAdded(address indexed oracle);
    event OracleRemoved(address indexed oracle);
    event OracleThresholdUpdated(uint256 threshold);
    event CircuitBreakerOverrideProposed(bool activate, uint256 eta);
    event CircuitBreakerOverrideExecuted(bool activate);
    event PriceFeedUpdated(address indexed token, address indexed feed);
    event InsuranceFundDeposit(address indexed from, uint256 amount);

    // ============ Modifiers ============
    modifier onlyAuthorizedOracle() {
        require(isOracle[msg.sender], "GuardCoin: not oracle"); // FIX GC-06
        _;
    }

    // ============ Constructor ============
    constructor(
        address _treasury,
        address _oracle
    ) ERC20("Custovyn", "CSTV") ERC20Permit("Custovyn") /* RENAME 2026-09-23: was "GuardCoin"/"GUARD" — name collided with existing tokens */ Ownable(msg.sender) {
        require(_treasury != address(0) && _oracle != address(0), "Zero address");

        treasury = _treasury;

        // FIX GC-06: bootstrap the multi-signer oracle set with the original single
        // oracle address so existing deploy scripts keep working with threshold=1;
        // owner should call addOracle()/setOracleThreshold() post-deploy to actually
        // decentralize signing.
        isOracle[_oracle] = true;
        oracleCount = 1;
        oracleThreshold = 1;
        emit OracleAdded(_oracle);

        // Initial distribution (amounts are token amounts; since `index` == 1e18 at
        // this point, tokens == shares 1:1, so _mint's internal share conversion in
        // _update is a no-op multiplier here — FIX GC-01 note):
        // 50% to treasury for bonding liquidity
        _mint(_treasury, (MAX_SUPPLY * 5000) / DENOMINATOR);

        // 20% Insurance fund (held by contract)
        _mint(address(this), (MAX_SUPPLY * 2000) / DENOMINATOR);
        insuranceFundBalance = (MAX_SUPPLY * 2000) / DENOMINATOR;

        // 15% Team vesting (sent to treasury with timelock)
        _mint(_treasury, (MAX_SUPPLY * 1500) / DENOMINATOR);

        // 10% Protocol-owned liquidity
        _mint(_treasury, (MAX_SUPPLY * 1000) / DENOMINATOR);

        // 5% Emergency reserve
        _mint(address(this), (MAX_SUPPLY * 500) / DENOMINATOR);

        lastPriceCheck = block.timestamp;
    }

    // ============ Bonding (Mint GUARD with collateral) ============

    /**
     * @notice Bond collateral to mint GUARD at a discount
     * @param collateralToken The token to deposit as collateral
     * @param amount Amount of collateral token
     * @dev GUARD amount = (collateral_value * (1 + discount)) / current_backing_price
     */
    function bond(
        address collateralToken,
        uint256 amount
    ) external nonReentrant returns (uint256 guardAmount) {
        require(amount > 0, "Zero amount");
        require(_isValidCollateral(collateralToken), "Invalid collateral");
        require(!circuitBreakerActive, "Circuit breaker active");

        // FIX GC-04: SafeERC20 instead of raw .call with no return-value check
        IERC20(collateralToken).safeTransferFrom(msg.sender, address(this), amount);

        // FIX GC-05: real oracle-priced valuation (was 1:1 passthrough)
        uint256 collateralValue = _getCollateralValue(collateralToken, amount);

        // Calculate GUARD to mint with discount
        // At 200% collateral ratio, $2 of collateral backs $1 of GUARD
        uint256 backingValue = (collateralValue * DENOMINATOR) / currentCollateralRatio;
        uint256 discount = _getBondDiscount();
        guardAmount = backingValue + ((backingValue * discount) / DENOMINATOR);

        // Apply vesting for discount (90 day linear vest)
        uint256 vestingEnd = block.timestamp + 90 days;

        // Track bond
        bonds[msg.sender].push(Bond({
            guardAmount: guardAmount,
            collateralValue: collateralValue,
            vestingEnd: vestingEnd,
            bondedAt: block.timestamp
        }));

        // Update state
        collateralDeposits[collateralToken] += amount;
        totalCollateralValue += collateralValue;

        // FIX GC-08: bonds are paid out of the treasury's pre-minted 50% "bonding liquidity"
        // allocation instead of _mint(). The constructor already mints 100% of MAX_SUPPLY, so
        // minting here pushed totalSupply() above MAX_SUPPLY. There is now NO post-genesis mint
        // path: supply can only fall (redemption burns). The treasury must approve() this
        // contract for the bonding allocation (same pattern as claimPayouts / FIX GC-04).
        require(balanceOf(treasury) >= guardAmount, "Bonding reserve exhausted");
        IERC20(address(this)).safeTransferFrom(treasury, msg.sender, guardAmount);

        emit Bonded(msg.sender, collateralValue, guardAmount, vestingEnd);
        return guardAmount;
    }

    /**
     * @notice Request redemption of GUARD for collateral (14-day lock)
     */
    function requestRedemption(address collateralToken, uint256 guardAmount) external nonReentrant {
        require(guardAmount > 0, "Zero amount");
        require(balanceOf(msg.sender) >= guardAmount, "Insufficient GUARD"); // FIX GC-01: balanceOf now consistent with _update
        require(_isValidCollateral(collateralToken), "Invalid collateral");

        uint256 collateralValue = (guardAmount * currentCollateralRatio) / DENOMINATOR;
        uint256 collateralAmount = _getCollateralAmount(collateralToken, collateralValue); // FIX GC-05

        require(collateralAmount <= collateralDeposits[collateralToken], "Insufficient collateral");

        // Burn GUARD immediately
        _burn(msg.sender, guardAmount); // FIX GC-01

        // Queue redemption
        redemptionQueue[msg.sender].push(Redemption({
            token: collateralToken,
            amount: collateralAmount,
            requestTime: block.timestamp,
            fulfilled: false
        }));

        totalCollateralValue -= collateralValue;
        collateralDeposits[collateralToken] -= collateralAmount;

        emit RedemptionRequested(
            msg.sender,
            collateralToken,
            collateralAmount,
            block.timestamp + (REDEEM_LOCK_DAYS * 1 days)
        );
    }

    /**
     * @notice Claim redemption after lock period
     */
    function claimRedemption(uint256 requestIndex) external nonReentrant {
        require(requestIndex < redemptionQueue[msg.sender].length, "Invalid index");

        Redemption storage req = redemptionQueue[msg.sender][requestIndex];
        require(!req.fulfilled, "Already fulfilled");
        require(
            block.timestamp >= req.requestTime + (REDEEM_LOCK_DAYS * 1 days),
            "Lock period active"
        );

        req.fulfilled = true;

        // FIX GC-04: SafeERC20 instead of raw .call with no return-value check
        IERC20(req.token).safeTransfer(msg.sender, req.amount);

        emit RedemptionFulfilled(msg.sender, req.token, req.amount);
    }

    // ============ Insurance Payouts ============

    /**
     * @notice Distribute insurance payout to all GUARD holders
     * @param amount Total amount (in GUARD tokens) to distribute
     * @param reason Description of the payout event
     * @dev FIX GC-03: distribution now feeds a cumulative reward-per-share
     * accumulator instead of an instantaneous rebase-index bump. Only holders
     * who held shares at (or acquire shares after) the moment of distribution
     * accrue rewards going forward from their settlement point; nobody can buy
     * in after the fact and claim past rounds.
     */
    function distributeInsurancePayout(
        uint256 amount,
        string calldata reason
    ) external onlyOwner {
        require(amount <= (insuranceFundBalance * INSURANCE_PAYOUT_PCT) / DENOMINATOR, "Exceeds max payout");
        require(totalSupply() > 0, "No supply");

        uint256 amountPerToken = (amount * 1e18) / totalSupply();
        require(amountPerToken > 0, "Payout too small");

        insuranceFundBalance -= amount;

        // FIX GC-03: accrue into the reward-per-share accumulator (denominated in
        // raw shares, i.e. super.totalSupply()) rather than mutating `index`.
        uint256 totalShares = super.totalSupply();
        require(totalShares > 0, "No shares");
        rewardPerShareStored += (amount * 1e18) / totalShares;

        payoutHistory.push(Payout({
            timestamp: block.timestamp,
            amountPerToken: amountPerToken,
            totalPaid: amount,
            reason: reason
        }));

        emit InsurancePayout(payoutHistory.length - 1, amountPerToken, reason);
    }

    /**
     * @notice Claim pending insurance payouts for caller
     * @dev FIX GC-03: pending amount is fully determined by the reward-per-share
     * accumulator settled in _update(); no historical loop over payoutHistory,
     * no dependency on the caller's *current* balance for *past* rounds.
     */
    function claimPayouts() external nonReentrant {
        _settleRewards(msg.sender);

        uint256 totalClaim = rewards[msg.sender];
        require(totalClaim > 0, "No payouts to claim");

        rewards[msg.sender] = 0;
        lastPayoutClaimed[msg.sender] = payoutHistory.length; // informational only

        // FIX GC-04: SafeERC20 instead of raw .call with no return-value check
        IERC20(address(this)).safeTransferFrom(treasury, msg.sender, totalClaim);

        emit PayoutClaimed(msg.sender, totalClaim);
    }

    /**
     * @dev FIX GC-03: settle `account`'s pending rewards up to the current
     * accumulator value. Must be called BEFORE any change to `account`'s share
     * balance (mint/burn/transfer) so that share deltas never earn rewards
     * retroactively or lose already-earned rewards.
     */
    function _settleRewards(address account) internal {
        if (account == address(0)) return;
        uint256 shares = super.balanceOf(account); // raw shares, not display tokens
        uint256 owed = rewardDebt[account];
        if (rewardPerShareStored > owed) {
            uint256 pending = (shares * (rewardPerShareStored - owed)) / 1e18;
            if (pending > 0) {
                rewards[account] += pending;
            }
        }
        rewardDebt[account] = rewardPerShareStored;
    }

    // ============ Circuit Breaker ============

    /**
     * @notice Submit a price observation toward the circuit breaker decision.
     * @dev FIX GC-06: requires `oracleThreshold` distinct authorized oracles to
     * agree on the same price within ORACLE_VOTE_WINDOW before the circuit
     * breaker state actually changes (was: single oracle, unilateral).
     */
    function checkCircuitBreaker(uint256 currentPrice) external onlyAuthorizedOracle {
        if (pendingPrice != currentPrice || block.timestamp > pendingPriceTimestamp + ORACLE_VOTE_WINDOW) {
            // start a new voting round
            _priceRoundId += 1;
            pendingPrice = currentPrice;
            pendingPriceVotes = 0;
            pendingPriceTimestamp = block.timestamp;
        }

        require(!_hasVotedInRound[_priceRoundId][msg.sender], "Already voted this round");
        _hasVotedInRound[_priceRoundId][msg.sender] = true;
        pendingPriceVotes += 1;

        if (pendingPriceVotes < oracleThreshold) {
            return; // not enough agreement yet
        }

        // Threshold reached: apply the circuit breaker logic
        lastPriceCheck = block.timestamp;

        uint256 priceDrop = lastKnownPrice > currentPrice
            ? ((lastKnownPrice - currentPrice) * DENOMINATOR) / lastKnownPrice
            : 0;

        if (priceDrop >= circuitBreakerThreshold && !circuitBreakerActive) {
            circuitBreakerActive = true;
            currentCollateralRatio = MAX_COLLATERAL_RATIO;
            emit CircuitBreakerTriggered(currentPrice);
        } else if (circuitBreakerActive && priceDrop < (circuitBreakerThreshold / 2)) {
            circuitBreakerActive = false;
            currentCollateralRatio = BASE_COLLATERAL_RATIO;
            emit CircuitBreakerReset();
        }

        lastKnownPrice = currentPrice;

        // reset round so the next observation starts fresh
        _priceRoundId += 1;
        pendingPriceVotes = 0;
    }

    /**
     * @notice Owner proposes a timelocked emergency override of the circuit breaker,
     * as a backstop if the oracle signer set stalls or is unavailable. FIX GC-06.
     */
    function proposeCircuitBreakerOverride(bool activate) external onlyOwner {
        overridePending = true;
        pendingOverrideActivate = activate;
        overrideEta = block.timestamp + OVERRIDE_TIMELOCK;
        emit CircuitBreakerOverrideProposed(activate, overrideEta);
    }

    function executeCircuitBreakerOverride() external onlyOwner {
        require(overridePending, "No override pending");
        require(block.timestamp >= overrideEta, "Timelock active");

        overridePending = false;

        if (pendingOverrideActivate && !circuitBreakerActive) {
            circuitBreakerActive = true;
            currentCollateralRatio = MAX_COLLATERAL_RATIO;
            emit CircuitBreakerTriggered(lastKnownPrice);
        } else if (!pendingOverrideActivate && circuitBreakerActive) {
            circuitBreakerActive = false;
            currentCollateralRatio = BASE_COLLATERAL_RATIO;
            emit CircuitBreakerReset();
        }

        emit CircuitBreakerOverrideExecuted(pendingOverrideActivate);
    }

    function addOracle(address oracle_) external onlyOwner {
        require(oracle_ != address(0), "Zero address");
        require(!isOracle[oracle_], "Already oracle");
        isOracle[oracle_] = true;
        oracleCount += 1;
        emit OracleAdded(oracle_);
    }

    function removeOracle(address oracle_) external onlyOwner {
        require(isOracle[oracle_], "Not oracle");
        require(oracleCount - 1 >= oracleThreshold, "Would break threshold");
        isOracle[oracle_] = false;
        oracleCount -= 1;
        emit OracleRemoved(oracle_);
    }

    function setOracleThreshold(uint256 threshold) external onlyOwner {
        require(threshold > 0 && threshold <= oracleCount, "Invalid threshold");
        oracleThreshold = threshold;
        emit OracleThresholdUpdated(threshold);
    }

    // ============ Rebase / Yield Distribution ============

    /**
     * @notice Distribute yield to all holders via rebase
     * @param yieldAmount Amount of yield to distribute
     */
    function distributeYield(uint256 yieldAmount) external onlyOwner {
        require(yieldAmount > 0 && totalSupply() > 0, "Invalid");

        uint256 newIndex = index + ((yieldAmount * 1e18) / totalSupply());
        index = newIndex; // FIX GC-01: index is the single conversion factor used by balanceOf/totalSupply/_update

        totalYieldAccrued += yieldAmount;

        emit YieldDistributed(yieldAmount);
        emit Rebase(newIndex);
    }

    // FIX GC-01: balanceOf converts raw shares (super.balanceOf) -> display tokens.
    // This is now consistent with _update's single share conversion below.
    function balanceOf(address account) public view override returns (uint256) {
        return (super.balanceOf(account) * index) / 1e18;
    }

    // FIX GC-01: totalSupply converts raw total shares -> display tokens, consistent
    // with balanceOf and _update.
    function totalSupply() public view override returns (uint256) {
        return (super.totalSupply() * index) / 1e18;
    }

    /**
     * @dev FIX GC-01: single, consistent share-conversion point for mint, burn AND
     * transfer. `amount` arrives here in DISPLAY TOKEN units (as passed by transfer/
     * _mint/_burn callers); it is converted to SHARES exactly once before being
     * forwarded to OZ's raw storage update. Previously `balanceOf` independently
     * re-scaled by `index` while `_update` ALSO rescaled, corrupting every rebase-
     * dependent balance (bond(), requestRedemption(), transfers).
     *
     * FIX GC-03: settles both parties' insurance reward accumulator BEFORE their
     * share balances change, so rewards are attributed to the shares actually held
     * at each point in time.
     */
    function _update(address from, address to, uint256 amount) internal virtual override {
        _settleRewards(from);
        _settleRewards(to);

        // Convert display-token amount to raw shares using the current index.
        uint256 sharesAmount = (amount * 1e18) / index;
        super._update(from, to, sharesAmount);
    }

    // ============ Collateral Management ============

    /**
     * @notice Register a new collateral asset with its Chainlink-compatible price feed.
     * @dev FIX GC-05: BREAKING CHANGE — added required `priceFeed` parameter.
     */
    function addCollateralAsset(address token, uint256 weight, address priceFeed) external onlyOwner {
        require(token != address(0), "Zero address");
        require(weight > 0, "Zero weight");
        require(priceFeed != address(0), "Zero price feed"); // FIX GC-05
        require(collateralIndexOf[token] == 0, "Already added"); // FIX GC-07 support

        // Validate it's a valid token (use a real interface call instead of a bare
        // staticcall so a malformed/non-ERC20 address reverts loudly).
        IERC20Metadata(token).totalSupply();

        // Sanity-check the feed responds
        AggregatorV3Interface(priceFeed).decimals();

        collateralAssets.push(CollateralAsset({
            token: token,
            weight: weight,
            active: true,
            priceFeed: priceFeed
        }));
        collateralIndexOf[token] = collateralAssets.length; // FIX GC-07: index+1

        emit CollateralAdded(token, weight);
        emit PriceFeedUpdated(token, priceFeed);
    }

    /**
     * @notice Remove a collateral asset.
     * @dev FIX GC-07: swap-and-pop instead of leaving a permanently zeroed/inactive
     * entry in the array. BREAKING CHANGE — indices into `collateralAssets` are no
     * longer stable across removals; integrate via `collateralAssets[i].token`
     * lookups or the new `collateralIndexOf` mapping, not cached indices.
     */
    function removeCollateralAsset(uint256 index_) external onlyOwner {
        require(index_ < collateralAssets.length, "Invalid index");
        address token = collateralAssets[index_].token;

        uint256 lastIndex = collateralAssets.length - 1;
        if (index_ != lastIndex) {
            CollateralAsset memory lastAsset = collateralAssets[lastIndex];
            collateralAssets[index_] = lastAsset;
            collateralIndexOf[lastAsset.token] = index_ + 1;
        }
        collateralAssets.pop();
        delete collateralIndexOf[token];

        emit CollateralRemoved(token);
    }

    function setCollateralRatio(uint256 ratio) external onlyOwner {
        require(ratio >= MIN_COLLATERAL_RATIO && ratio <= MAX_COLLATERAL_RATIO, "Out of range");
        currentCollateralRatio = ratio;
        emit CollateralRatioUpdated(ratio);
    }

    function setCollateralPriceFeed(address token, address priceFeed) external onlyOwner {
        uint256 idx = collateralIndexOf[token];
        require(idx != 0, "Unknown collateral");
        require(priceFeed != address(0), "Zero price feed");
        AggregatorV3Interface(priceFeed).decimals(); // sanity check
        collateralAssets[idx - 1].priceFeed = priceFeed;
        emit PriceFeedUpdated(token, priceFeed);
    }

    function setPriceStalenessThreshold(uint256 seconds_) external onlyOwner {
        require(seconds_ > 0, "Zero");
        priceStalenessThreshold = seconds_;
    }

    // ============ View Functions ============

    function getCollateralValue() external view returns (uint256) {
        return totalCollateralValue;
    }

    function getBondingDiscount() external view returns (uint256) {
        return _getBondDiscount();
    }

    function getUserBonds(address user) external view returns (Bond[] memory) {
        return bonds[user];
    }

    function getPayoutHistory() external view returns (Payout[] memory) {
        return payoutHistory;
    }

    /// @notice Preview pending insurance rewards for `account` without claiming.
    function pendingRewards(address account) external view returns (uint256) {
        uint256 shares = super.balanceOf(account);
        uint256 owed = rewardDebt[account];
        uint256 pending = 0;
        if (rewardPerShareStored > owed) {
            pending = (shares * (rewardPerShareStored - owed)) / 1e18;
        }
        return rewards[account] + pending;
    }

    // ============ Internal Helpers ============

    function _isValidCollateral(address token) internal view returns (bool) {
        // FIX GC-07: O(1) via collateralIndexOf instead of a linear scan.
        uint256 idx = collateralIndexOf[token];
        return idx != 0 && collateralAssets[idx - 1].active;
    }

    /**
     * @dev FIX GC-05: real oracle-priced valuation with staleness checks and
     * decimals normalization (was: fake 1:1 passthrough).
     * Returns value normalized to 1e18 ("USD, 18 decimals").
     */
    function _getCollateralValue(address token, uint256 amount) internal view returns (uint256) {
        uint256 idx = collateralIndexOf[token];
        require(idx != 0, "Unknown collateral");
        CollateralAsset storage asset = collateralAssets[idx - 1];

        (uint256 price, uint8 feedDecimals) = _readPrice(asset.priceFeed);
        uint8 tokenDecimals = IERC20Metadata(token).decimals();

        // value = amount * price, normalized so result is 1e18-scaled regardless of
        // the token's or feed's native decimals.
        return (amount * price * 1e18) / (10 ** tokenDecimals) / (10 ** feedDecimals);
    }

    /**
     * @dev FIX GC-05: reverse of _getCollateralValue — given a 1e18-scaled USD
     * value, return the amount of `token` (in its native decimals) that value
     * corresponds to.
     */
    function _getCollateralAmount(address token, uint256 value) internal view returns (uint256) {
        uint256 idx = collateralIndexOf[token];
        require(idx != 0, "Unknown collateral");
        CollateralAsset storage asset = collateralAssets[idx - 1];

        (uint256 price, uint8 feedDecimals) = _readPrice(asset.priceFeed);
        require(price > 0, "Bad price");
        uint8 tokenDecimals = IERC20Metadata(token).decimals();

        return (value * (10 ** tokenDecimals) * (10 ** feedDecimals)) / price / 1e18;
    }

    /// @dev FIX GC-05: pulls a price from Chainlink-compatible feed with staleness check.
    function _readPrice(address priceFeed) internal view returns (uint256 price, uint8 feedDecimals) {
        AggregatorV3Interface feed = AggregatorV3Interface(priceFeed);
        (, int256 answer, , uint256 updatedAt, ) = feed.latestRoundData();
        require(answer > 0, "Invalid price");
        require(block.timestamp - updatedAt <= priceStalenessThreshold, "Stale price");
        price = uint256(answer);
        feedDecimals = feed.decimals();
    }

    function _getBondDiscount() internal view returns (uint256) {
        // Dynamic discount based on collateral ratio
        // Higher ratio = higher discount to incentivize bonding
        if (currentCollateralRatio >= 25000) return 1000; // 10% at 250%+
        if (currentCollateralRatio >= 20000) return BOND_DISCOUNT_BASE; // 5% at 200%
        if (currentCollateralRatio >= 17500) return 300; // 3% at 175%
        return 100; // 1% at 150%
    }

    function getBackingPerToken() external view returns (uint256) {
        if (totalSupply() == 0) return 0;
        return (totalCollateralValue * 1e18) / totalSupply();
    }

    // ============ Admin ============

    /// @dev FIX GC-06: kept for backwards compatibility; now adds to the oracle set
    /// instead of replacing a single oracle address. Prefer addOracle/removeOracle.
    function setOracle(address _oracle) external onlyOwner {
        require(_oracle != address(0), "Zero address");
        if (!isOracle[_oracle]) {
            isOracle[_oracle] = true;
            oracleCount += 1;
            emit OracleAdded(_oracle);
        }
    }

    function setCircuitBreakerThreshold(uint256 threshold) external onlyOwner {
        require(threshold > 0 && threshold <= 8000, "0-80%");
        circuitBreakerThreshold = threshold;
    }

    /**
     * @notice Deposit GUARD tokens into the insurance fund.
     * @dev FIX GC-02: previously just incremented a counter with no actual token
     * transfer, letting anyone inflate `insuranceFundBalance` for free (and later
     * trigger disproportionate payouts). Now pulls real GUARD via SafeERC20 and is
     * restricted to the owner or treasury (funds should come from protocol fee
     * sweeps / treasury operations, not arbitrary callers).
     */
    function depositToInsuranceFund(uint256 amount) external {
        require(msg.sender == owner() || msg.sender == treasury, "GuardCoin: not authorized");
        require(amount > 0, "Zero amount");

        IERC20(address(this)).safeTransferFrom(msg.sender, address(this), amount);
        insuranceFundBalance += amount;

        emit InsuranceFundDeposit(msg.sender, amount);
    }
}
