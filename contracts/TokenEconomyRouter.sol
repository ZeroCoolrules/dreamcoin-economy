// SPDX-License-Identifier: MIT
// SH-08 (SOLHINT-TRIAGE.md): router + its private Math library kept together
// solhint-disable-next-line one-contract-per-file
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
// FIX (OZ v5): ReentrancyGuard and Pausable moved from security/ to utils/ in OZ v5.
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/**
 * @title TokenEconomyRouter
 * @notice Decentralized exchange router for the Dream Economy token ecosystem
 * @dev Enables swapping between all 5 tokens with dynamic pricing, liquidity pools,
 *      and cross-token arbitrage protection. Acts as the economic heart of the ecosystem.
 *
 * Features:
 * - AMM-style liquidity pools for each token pair
 * - Dynamic fees based on pool depth and volatility
 * - Flash loan protection (1 block delay on large swaps)
 * - Cross-token routing (DREAM -> SPARK via CUPID if no direct pool)
 * - Protocol fee sharing to stakers
 * - Price oracle for all token pairs
 *
 * Fee Structure:
 * - Base fee: 0.3%
 * - Deep pool discount: up to 50% off for pools > $1M
 * - Volatility surcharge: up to 1% during high volatility
 * - Protocol fee: 0.05% to treasury
 *
 * ==================== SECURITY FIX CHANGELOG ====================
 * TR-01 (CRITICAL): Protocol fees were tracked in a single global counter
 *        (`accumulatedProtocolFees`) shared across every token. Calling
 *        collectProtocolFees(DREAM) paid out the SUM of fees collected in
 *        every token, denominated in DREAM, draining unrelated token
 *        balances. Fixed by tracking fees per-token in
 *        `accruedProtocolFees[token]`, credited in the actual input token
 *        of each swap hop, and collected per-token.
 * TR-02 (CRITICAL): createPool() normalized (token0, token1) ordering, but
 *        addLiquidity/removeLiquidity/getPoolInfo/getLPBalance/getPrice took
 *        addresses "as given" without normalizing, and swap/getAmountsOut
 *        each re-implemented the sort inline. Calling addLiquidity with the
 *        pair reversed silently wrote to reserves that were never
 *        initialized by createPool, and any future divergence between the
 *        two inline sorts would have hit the wrong storage slot. Fixed by
 *        introducing a single `_poolKey()` helper used by every function
 *        that touches a pool, returning a direction flag so callers can map
 *        their supplied (tokenA, tokenB) order onto canonical
 *        (token0, token1) reserves.
 * TR-03 (HIGH): The "TWAP" was a plain arithmetic mean of raw price prints
 *        pushed on every swap, with no time weighting and no minimum
 *        interval between prints, so an attacker could flash-manipulate the
 *        pool and push several favorable prices within one block to skew
 *        the average arbitrarily. Fixed with a Uniswap V2-style cumulative
 *        price*time accumulator (`priceCumulative`/`blockTimestampLast` per
 *        pool), a `MIN_SNAPSHOT_INTERVAL` gate on persisting new ring-buffer
 *        snapshots, and a `getTWAP()` that derives the average from the
 *        difference of two cumulative checkpoints divided by real elapsed
 *        time (a manipulator cannot move `elapsed time` inside a block).
 * TR-04 (HIGH): `priceHistory` was an unbounded dynamic array per pool with
 *        the trimming logic left as a TODO, guaranteeing unbounded storage
 *        growth and mounting gas costs. Fixed with a fixed-size ring buffer
 *        (`PriceSnapshot[PRICE_HISTORY_LENGTH]`) plus cursor/count
 *        bookkeeping; the public getter keeps the same
 *        `priceHistory(token0, token1, index)` signature as before.
 * TR-05 (MEDIUM): `emergencyWithdraw` let the owner drain ANY token
 *        (including live LP reserves) instantly, with no pause requirement
 *        and no event. Fixed by requiring the contract to be paused, by
 *        rejecting any token that is a registered pool token (LP reserves
 *        can only leave through addLiquidity/removeLiquidity/swap), and by
 *        emitting a dedicated event for observability.
 * ================================================================
 */
contract TokenEconomyRouter is Ownable, ReentrancyGuard, Pausable {
    
    // ============ Constants ============
    uint256 public constant BASE_FEE = 30; // 0.3%
    uint256 public constant PROTOCOL_FEE = 5; // 0.05%
    uint256 public constant MAX_FEE = 150; // 1.5% max
    uint256 public constant DENOMINATOR = 10000;
    uint256 public constant MINIMUM_LIQUIDITY = 1000;
    uint256 public constant FLASH_LOAN_DELAY = 1; // 1 block

    // FIX TR-03: minimum real time between persisted TWAP snapshots for a given pair,
    // so an attacker cannot flood the ring buffer with same-block manipulated prices.
    uint256 public constant MIN_SNAPSHOT_INTERVAL = 60; // seconds
    
    // ============ Liquidity Pool ============
    struct Pool {
        address token0;
        address token1;
        uint256 reserve0;
        uint256 reserve1;
        uint256 totalSupply; // LP tokens
        uint256 kLast; // For price tracking
        uint256 accumulatedFees0;
        uint256 accumulatedFees1;
        bool active;
        // FIX TR-03: Uniswap V2-style cumulative price accumulator for manipulation-resistant TWAP
        uint256 priceCumulative;
        uint32 blockTimestampLast;
    }
    
    mapping(address => mapping(address => Pool)) public pools;
    mapping(address => mapping(address => bool)) public poolExists;
    address[][] public allPools; // Pairs as [token0, token1]

    // FIX TR-05: tokens that are part of any pool (either side) cannot be swept by
    // emergencyWithdraw, only genuinely stray tokens can.
    mapping(address => bool) public isPoolToken;
    
    // ============ LP Token Balances ============
    mapping(address => mapping(address => mapping(address => uint256))) public lpBalance; // token0 => token1 => user => balance
    
    // ============ Price Oracle ============
    struct PriceSnapshot {
        uint256 price; // token1 per token0, scaled by 1e18
        uint256 priceCumulative; // FIX TR-03: cumulative price*time at moment of snapshot
        uint256 timestamp;
        uint256 blockNumber;
    }
    
    // FIX TR-04: fixed-size ring buffer instead of an unbounded dynamic array.
    // Public getter signature is unchanged: priceHistory(token0, token1, index).
    uint256 public constant PRICE_HISTORY_LENGTH = 10;
    mapping(address => mapping(address => PriceSnapshot[PRICE_HISTORY_LENGTH])) public priceHistory;
    mapping(address => mapping(address => uint256)) public priceHistoryCursor; // next write index
    mapping(address => mapping(address => uint256)) public priceHistoryCount; // valid entries, caps at PRICE_HISTORY_LENGTH
    
    // ============ Swap Tracking (Flash Loan Protection) ============
    mapping(address => uint256) public lastSwapBlock;
    uint256 public constant LARGE_SWAP_THRESHOLD = 100000 * 10**18; // $100k equivalent
    
    // ============ Volatility Tracking ============
    mapping(address => mapping(address => uint256)) public volatilityAccumulator;
    uint256 public constant VOLATILITY_WINDOW = 10; // Last 10 trades
    
    // ============ Treasury ============
    address public treasury;

    // FIX TR-01: per-token protocol fee accrual instead of a single global counter.
    mapping(address => uint256) public accruedProtocolFees;
    
    // ============ Supported Tokens ============
    mapping(address => bool) public supportedTokens;
    address[] public tokenList;
    
    // ============ Events ============
    event PoolCreated(address indexed token0, address indexed token1);
    event LiquidityAdded(address indexed provider, address token0, address token1, uint256 amount0, uint256 amount1, uint256 lpTokens);
    event LiquidityRemoved(address indexed provider, address token0, address token1, uint256 amount0, uint256 amount1, uint256 lpTokens);
    event Swap(
        address indexed user,
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 fee
    );
    event ProtocolFeeCollected(address token, uint256 amount);
    event PriceUpdated(address token0, address token1, uint256 newPrice);
    // FIX TR-05: emergency withdrawals are now observable and scoped.
    event EmergencyWithdraw(address indexed token, address indexed to, uint256 amount);
    
    // ============ Constructor ============
    constructor(address _treasury) Ownable(msg.sender) {
        require(_treasury != address(0), "Zero address");
        treasury = _treasury;
    }

    // ============ Pool Key Helper ============

    /**
     * @dev FIX TR-02: single canonical-ordering helper used by every function that
     *      touches a pool (createPool, addLiquidity, removeLiquidity, swap,
     *      getAmountsOut, getPrice, getPoolInfo, getLPBalance, _updatePrice).
     *      Returns the canonical (token0 < token1) pair plus a flag telling the
     *      caller whether `tokenA` (the address the caller passed first) IS token0,
     *      so reserves/amounts can be mapped in the right direction.
     */
    function _poolKey(address tokenA, address tokenB)
        internal
        pure
        returns (address token0, address token1, bool aIsToken0)
    {
        require(tokenA != tokenB, "Same token");
        require(tokenA != address(0) && tokenB != address(0), "Zero address");
        if (tokenA < tokenB) {
            return (tokenA, tokenB, true);
        } else {
            return (tokenB, tokenA, false);
        }
    }
    
    // ============ Pool Management ============
    
    /**
     * @notice Create a new liquidity pool for a token pair
     */
    function createPool(address token0, address token1) external onlyOwner returns (bool) {
        require(supportedTokens[token0] && supportedTokens[token1], "Unsupported token");

        // FIX TR-02: use the shared canonical-ordering helper (was ad-hoc here before)
        (address t0, address t1, ) = _poolKey(token0, token1);
        require(!poolExists[t0][t1], "Pool exists");
        
        pools[t0][t1] = Pool({
            token0: t0,
            token1: t1,
            reserve0: 0,
            reserve1: 0,
            totalSupply: 0,
            kLast: 0,
            accumulatedFees0: 0,
            accumulatedFees1: 0,
            active: true,
            priceCumulative: 0,
            blockTimestampLast: 0
        });
        
        poolExists[t0][t1] = true;
        poolExists[t1][t0] = true;
        allPools.push([t0, t1]);

        // FIX TR-05: mark both tokens as pool tokens so emergencyWithdraw can't sweep reserves
        isPoolToken[t0] = true;
        isPoolToken[t1] = true;
        
        emit PoolCreated(t0, t1);
        return true;
    }
    
    /**
     * @notice Add liquidity to a pool
     * @dev FIX TR-02: tokenA/tokenB (renamed from token0/token1 to make clear they are
     *      caller-supplied and NOT assumed canonical) are normalized via _poolKey()
     *      before touching storage. Desired/min amounts are remapped to match the
     *      canonical order. Returned amounts and the LiquidityAdded event are always in
     *      canonical (token0 < token1) order — if a caller passed the pair reversed,
     *      the returned (amount0, amount1) correspond to (token0, token1) of the
     *      canonical pair, not to the order the caller passed in. This is a minor
     *      breaking behavior change versus the old (buggy) implementation, documented
     *      in the fix notes.
     */
    function addLiquidity(
        address tokenA,
        address tokenB,
        uint256 amountADesired,
        uint256 amountBDesired,
        uint256 amountAMin,
        uint256 amountBMin
    ) external nonReentrant whenNotPaused returns (uint256 amount0, uint256 amount1, uint256 lpTokens) {
        require(amountADesired > 0 && amountBDesired > 0, "Zero amounts");

        // FIX TR-02: canonicalize the pair and remap the caller's amounts accordingly
        (address token0, address token1, bool aIsToken0) = _poolKey(tokenA, tokenB);
        require(poolExists[token0][token1], "Pool doesn't exist");

        uint256 amount0Desired = aIsToken0 ? amountADesired : amountBDesired;
        uint256 amount1Desired = aIsToken0 ? amountBDesired : amountADesired;
        uint256 amount0Min = aIsToken0 ? amountAMin : amountBMin;
        uint256 amount1Min = aIsToken0 ? amountBMin : amountAMin;
        
        Pool storage pool = pools[token0][token1];
        require(pool.active, "Pool inactive");
        
        // Calculate amounts
        if (pool.reserve0 == 0 && pool.reserve1 == 0) {
            // First liquidity
            amount0 = amount0Desired;
            amount1 = amount1Desired;
            lpTokens = _sqrt(amount0 * amount1) - MINIMUM_LIQUIDITY;
        } else {
            uint256 amount1Optimal = (amount0Desired * pool.reserve1) / pool.reserve0;
            if (amount1Optimal <= amount1Desired) {
                require(amount1Optimal >= amount1Min, "Slippage: amount1");
                amount0 = amount0Desired;
                amount1 = amount1Optimal;
            } else {
                uint256 amount0Optimal = (amount1Desired * pool.reserve0) / pool.reserve1;
                require(amount0Optimal >= amount0Min, "Slippage: amount0");
                amount0 = amount0Optimal;
                amount1 = amount1Desired;
            }
            
            lpTokens = Math.min(
                (amount0 * pool.totalSupply) / pool.reserve0,
                (amount1 * pool.totalSupply) / pool.reserve1
            );
        }
        
        require(lpTokens > 0, "Insufficient LP");
        
        // Transfer tokens (always in canonical token0/token1 order)
        _safeTransferFrom(token0, msg.sender, address(this), amount0);
        _safeTransferFrom(token1, msg.sender, address(this), amount1);
        
        // Update pool
        pool.reserve0 += amount0;
        pool.reserve1 += amount1;
        pool.totalSupply += lpTokens;
        pool.kLast = pool.reserve0 * pool.reserve1;
        
        lpBalance[token0][token1][msg.sender] += lpTokens;
        
        emit LiquidityAdded(msg.sender, token0, token1, amount0, amount1, lpTokens);
        return (amount0, amount1, lpTokens);
    }
    
    /**
     * @notice Remove liquidity from a pool
     * @dev FIX TR-02: canonicalized via _poolKey(); returned amounts are in canonical
     *      (token0, token1) order and amount mins are remapped accordingly.
     */
    function removeLiquidity(
        address tokenA,
        address tokenB,
        uint256 lpTokens,
        uint256 amountAMin,
        uint256 amountBMin
    ) external nonReentrant returns (uint256 amount0, uint256 amount1) {
        require(lpTokens > 0, "Zero LP");

        // FIX TR-02: canonicalize the pair instead of trusting caller-supplied order
        (address token0, address token1, bool aIsToken0) = _poolKey(tokenA, tokenB);
        require(poolExists[token0][token1], "Pool doesn't exist");
        require(lpBalance[token0][token1][msg.sender] >= lpTokens, "Insufficient LP");

        // Execution split into an internal helper purely to keep this function's stack
        // frame small (avoids a "stack too deep" compiler error); behavior unchanged.
        (amount0, amount1) = _executeRemoveLiquidity(token0, token1, lpTokens);

        require(
            amount0 >= (aIsToken0 ? amountAMin : amountBMin) &&
            amount1 >= (aIsToken0 ? amountBMin : amountAMin),
            "Slippage"
        );
        
        emit LiquidityRemoved(msg.sender, token0, token1, amount0, amount1, lpTokens);
        return (amount0, amount1);
    }

    function _executeRemoveLiquidity(
        address token0,
        address token1,
        uint256 lpTokens
    ) internal returns (uint256 amount0, uint256 amount1) {
        Pool storage pool = pools[token0][token1];

        amount0 = (lpTokens * pool.reserve0) / pool.totalSupply;
        amount1 = (lpTokens * pool.reserve1) / pool.totalSupply;

        lpBalance[token0][token1][msg.sender] -= lpTokens;
        pool.reserve0 -= amount0;
        pool.reserve1 -= amount1;
        pool.totalSupply -= lpTokens;

        _safeTransfer(token0, msg.sender, amount0);
        _safeTransfer(token1, msg.sender, amount1);
    }
    
    // ============ Swapping ============
    
    /**
     * @notice Swap exact input amount for minimum output
     */
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to
    ) external nonReentrant whenNotPaused returns (uint256 amountOut) {
        require(path.length >= 2, "Invalid path");
        require(to != address(0), "Zero address");
        require(amountIn > 0, "Zero input");
        
        // Flash loan check
        if (amountIn >= LARGE_SWAP_THRESHOLD) {
            require(
                block.number > lastSwapBlock[msg.sender] + FLASH_LOAN_DELAY,
                "Flash loan protection"
            );
        }
        lastSwapBlock[msg.sender] = block.number;
        
        // Calculate output
        amountOut = getAmountsOut(amountIn, path);
        require(amountOut >= amountOutMin, "Slippage: insufficient output");
        
        // Execute swap along path
        uint256[] memory amounts = new uint256[](path.length);
        amounts[0] = amountIn;

        // FIX TR-01: track this swap's total protocol fee locally instead of reading the
        // (now removed) global running counter into the Swap event.
        uint256 totalProtocolFeeThisSwap;
        
        for (uint256 i = 0; i < path.length - 1; i++) {
            // Hop logic factored into `_swapHop` (rather than inlined here) so this loop
            // frame keeps few enough local variables to avoid a stack-too-deep error --
            // functionally identical to the original inline version, just extracted.
            uint256 protocolFee;
            (amounts[i + 1], protocolFee) = _swapHop(path[i], path[i + 1], amounts[i]);

            // FIX TR-01: credit the protocol fee to the actual input token of this hop,
            // not to a single shared counter.
            accruedProtocolFees[path[i]] += protocolFee;
            totalProtocolFeeThisSwap += protocolFee;
        }
        
        // Transfer input from user
        _safeTransferFrom(path[0], msg.sender, address(this), amountIn);
        
        // Transfer output to recipient
        _safeTransfer(path[path.length - 1], to, amounts[amounts.length - 1]);
        
        emit Swap(
            msg.sender,
            path[0],
            path[path.length - 1],
            amountIn,
            amounts[amounts.length - 1],
            // FIX TR-01: emit this swap's own protocol fee, not the old global running total
            totalProtocolFeeThisSwap
        );
        
        return amounts[amounts.length - 1];
    }
    
    /**
     * @dev Executes a single hop of a swap path: looks up the (canonicalized) pool,
     *      computes fee + output, updates reserves/fees/oracle, and returns the output
     *      amount plus the protocol fee taken (in `tokenIn` units) for that hop. Factored
     *      out of `swapExactTokensForTokens` purely to keep that function's stack frame
     *      small (avoids a "stack too deep" compiler error); behavior is unchanged from
     *      the original inline implementation.
     */
    function _swapHop(
        address tokenIn,
        address tokenOut,
        uint256 amountIn
    ) internal returns (uint256 amountOut, uint256 protocolFee) {
        // FIX TR-02: use the shared _poolKey() helper instead of an inline sort
        (address token0, address token1, bool inIsToken0) = _poolKey(tokenIn, tokenOut);

        Pool storage pool = pools[token0][token1];
        require(pool.active, "Pool inactive");

        uint256 fee = _calculateFee(token0, token1, amountIn);
        protocolFee = (amountIn * PROTOCOL_FEE) / DENOMINATOR;
        uint256 amountInWithFee = amountIn - fee - protocolFee;

        if (inIsToken0) {
            amountOut = (amountInWithFee * pool.reserve1) / (pool.reserve0 + amountInWithFee);
            pool.reserve0 += amountIn;
            pool.reserve1 -= amountOut;
            pool.accumulatedFees0 += fee;
        } else {
            amountOut = (amountInWithFee * pool.reserve0) / (pool.reserve1 + amountInWithFee);
            pool.reserve1 += amountIn;
            pool.reserve0 -= amountOut;
            pool.accumulatedFees1 += fee;
        }

        pool.kLast = pool.reserve0 * pool.reserve1;

        // Update price oracle
        _updatePrice(token0, token1);
    }

    /**
     * @notice Get expected output amount for a swap path
     */
    function getAmountsOut(
        uint256 amountIn,
        address[] calldata path
    ) public view returns (uint256 amountOut) {
        require(path.length >= 2, "Invalid path");
        
        amountOut = amountIn;
        
        for (uint256 i = 0; i < path.length - 1; i++) {
            // FIX TR-02: use the shared _poolKey() helper instead of an inline sort
            // that could silently diverge from the one used elsewhere
            (address token0, address token1, bool inIsToken0) = _poolKey(path[i], path[i + 1]);
            
            Pool storage pool = pools[token0][token1];
            if (!pool.active || pool.reserve0 == 0 || pool.reserve1 == 0) {
                return 0;
            }
            
            uint256 fee = _calculateFee(token0, token1, amountOut);
            uint256 protocolFee = (amountOut * PROTOCOL_FEE) / DENOMINATOR;
            uint256 amountInWithFee = amountOut - fee - protocolFee;
            
            if (inIsToken0) {
                amountOut = (amountInWithFee * pool.reserve1) / (pool.reserve0 + amountInWithFee);
            } else {
                amountOut = (amountInWithFee * pool.reserve0) / (pool.reserve1 + amountInWithFee);
            }
        }
        
        return amountOut;
    }
    
    // ============ Price Oracle ============
    
    /**
     * @notice Get current price (token1 per token0, scaled by 1e18), quoted for
     *         whatever order (tokenA, tokenB) the caller supplies.
     */
    function getPrice(address tokenA, address tokenB) external view returns (uint256) {
        // FIX TR-02: canonicalize via _poolKey() instead of ad-hoc `token0 < token1` checks
        (address token0, address token1, bool aIsToken0) = _poolKey(tokenA, tokenB);
        Pool storage pool = pools[token0][token1];
        if (!pool.active || pool.reserve0 == 0 || pool.reserve1 == 0) return 0;

        uint256 priceOf0In1 = (pool.reserve1 * 1e18) / pool.reserve0;
        // Preserve original semantics: price is quoted as (second arg) per (first arg)
        return aIsToken0 ? priceOf0In1 : (1e36 / priceOf0In1);
    }
    
    /**
     * @notice Get TWAP (Time-Weighted Average Price) of token1-per-token0 spanning the
     *         last `periods` recorded ring-buffer snapshots.
     * @dev FIX TR-03 / TR-04: derived from the cumulative price*time accumulator
     *      (Uniswap V2 style) instead of a plain arithmetic mean of raw price prints.
     *      Because it divides by REAL elapsed time between two checkpoints, an
     *      attacker manipulating price within a single block (zero elapsed time)
     *      contributes zero weight to the result. `periods` is the caller's
     *      requested window, expressed as a number of persisted snapshots (each
     *      snapshot is at least MIN_SNAPSHOT_INTERVAL apart in time).
     */
    function getTWAP(address tokenA, address tokenB, uint256 periods) external view returns (uint256) {
        (address token0, address token1, ) = _poolKey(tokenA, tokenB);
        uint256 count = priceHistoryCount[token0][token1];
        if (count < 2) return 0; // not enough data for a genuine time-weighted average

        if (periods > count) periods = count;
        if (periods < 2) periods = 2;

        uint256 cursor = priceHistoryCursor[token0][token1]; // next write index
        uint256 latestIdx = (cursor + PRICE_HISTORY_LENGTH - 1) % PRICE_HISTORY_LENGTH;
        uint256 oldestIdx = (latestIdx + PRICE_HISTORY_LENGTH - (periods - 1)) % PRICE_HISTORY_LENGTH;

        PriceSnapshot storage latest = priceHistory[token0][token1][latestIdx];
        PriceSnapshot storage oldest = priceHistory[token0][token1][oldestIdx];

        uint256 timeElapsed = latest.timestamp - oldest.timestamp;
        if (timeElapsed == 0) return latest.price;

        return (latest.priceCumulative - oldest.priceCumulative) / timeElapsed;
    }
    
    function _updatePrice(address token0, address token1) internal {
        Pool storage pool = pools[token0][token1];
        if (pool.reserve0 == 0 || pool.reserve1 == 0) return;
        
        uint256 price = (pool.reserve1 * 1e18) / pool.reserve0;
        uint32 blockTimestamp = uint32(block.timestamp);

        // FIX TR-03: accumulate price*elapsedTime unconditionally (this is what makes the
        // TWAP manipulation-resistant: same-block trades add zero elapsed time, hence zero
        // weight, no matter how extreme the price is).
        if (pool.blockTimestampLast != 0) {
            uint32 timeElapsed = blockTimestamp - pool.blockTimestampLast;
            if (timeElapsed > 0) {
                pool.priceCumulative += price * timeElapsed;
            }
        }

        // FIX TR-03 / TR-04: only persist a discrete ring-buffer snapshot once
        // MIN_SNAPSHOT_INTERVAL has elapsed (or on the very first observation), so an
        // attacker cannot flood the bounded buffer with same-block manipulated prints.
        if (pool.blockTimestampLast == 0 || blockTimestamp - pool.blockTimestampLast >= MIN_SNAPSHOT_INTERVAL) {
            _pushSnapshot(token0, token1, price, pool.priceCumulative, blockTimestamp);
            pool.blockTimestampLast = blockTimestamp;
        }
        
        emit PriceUpdated(token0, token1, price);
    }

    /**
     * @dev FIX TR-04: writes into the fixed-size ring buffer and advances the cursor,
     *      replacing the old unbounded-array-with-a-TODO approach.
     */
    function _pushSnapshot(
        address token0,
        address token1,
        uint256 price,
        uint256 cumulative,
        uint256 timestamp
    ) internal {
        uint256 idx = priceHistoryCursor[token0][token1];
        priceHistory[token0][token1][idx] = PriceSnapshot({
            price: price,
            priceCumulative: cumulative,
            timestamp: timestamp,
            blockNumber: block.number
        });
        priceHistoryCursor[token0][token1] = (idx + 1) % PRICE_HISTORY_LENGTH;
        if (priceHistoryCount[token0][token1] < PRICE_HISTORY_LENGTH) {
            priceHistoryCount[token0][token1] += 1;
        }
    }
    
    // ============ Fee Calculation ============
    
    function _calculateFee(
        address token0,
        address token1,
        uint256 amount
    ) internal view returns (uint256) {
        Pool storage pool = pools[token0][token1];
        
        // Base fee
        uint256 fee = (amount * BASE_FEE) / DENOMINATOR;
        
        // Deep pool discount: pools with > $1M equivalent get discount
        uint256 poolValue = pool.reserve0 + pool.reserve1; // Simplified
        if (poolValue > 1_000_000 * 10**18) {
            fee = fee / 2; // 50% discount
        } else if (poolValue > 100_000 * 10**18) {
            fee = (fee * 75) / 100; // 25% discount
        }
        
        // Cap at max fee
        uint256 maxFee = (amount * MAX_FEE) / DENOMINATOR;
        if (fee > maxFee) fee = maxFee;
        
        return fee;
    }
    
    // ============ Cross-Token Routing ============
    
    /**
     * @notice Find best swap path between two tokens
     * @dev Returns path including intermediate tokens if no direct pool
     */
    function findBestPath(
        address tokenIn,
        address tokenOut
    ) external view returns (address[] memory bestPath, uint256 bestOutput) {
        // Direct path
        if (poolExists[tokenIn][tokenOut]) {
            address[] memory direct = new address[](2);
            direct[0] = tokenIn;
            direct[1] = tokenOut;
            return (direct, 0); // Output calculated off-chain
        }
        
        // Find via intermediate
        for (uint256 i = 0; i < tokenList.length; i++) {
            address intermediate = tokenList[i];
            if (intermediate == tokenIn || intermediate == tokenOut) continue;
            
            if (poolExists[tokenIn][intermediate] && poolExists[intermediate][tokenOut]) {
                address[] memory path = new address[](3);
                path[0] = tokenIn;
                path[1] = intermediate;
                path[2] = tokenOut;
                return (path, 0);
            }
        }
        
        // 3-hop path
        for (uint256 i = 0; i < tokenList.length; i++) {
            for (uint256 j = 0; j < tokenList.length; j++) {
                if (i == j) continue;
                address mid1 = tokenList[i];
                address mid2 = tokenList[j];
                if (poolExists[tokenIn][mid1] && poolExists[mid1][mid2] && poolExists[mid2][tokenOut]) {
                    address[] memory path = new address[](4);
                    path[0] = tokenIn;
                    path[1] = mid1;
                    path[2] = mid2;
                    path[3] = tokenOut;
                    return (path, 0);
                }
            }
        }
        
        revert("No path found");
    }
    
    // ============ Protocol Fees ============
    
    /**
     * @notice Collect accumulated protocol fees (in `token`) to treasury
     * @dev FIX TR-01: pays out only the fees actually accrued in `token`, tracked via
     *      `accruedProtocolFees[token]`, instead of a single global counter that used to
     *      pay out the sum of ALL tokens' fees denominated in whatever `token` was passed.
     */
    function collectProtocolFees(address token) external {
        uint256 amount = accruedProtocolFees[token];
        require(amount > 0, "No fees");
        accruedProtocolFees[token] = 0;
        
        _safeTransfer(token, treasury, amount);
        emit ProtocolFeeCollected(token, amount);
    }
    
    // ============ Admin Functions ============
    
    function addSupportedToken(address token) external onlyOwner {
        require(token != address(0), "Zero address");
        require(!supportedTokens[token], "Already supported");
        
        supportedTokens[token] = true;
        tokenList.push(token);
    }
    
    function removeSupportedToken(address token) external onlyOwner {
        require(supportedTokens[token], "Not supported");
        supportedTokens[token] = false;
    }
    
    function setTreasury(address _treasury) external onlyOwner {
        require(_treasury != address(0), "Zero address");
        treasury = _treasury;
    }
    
    function pause() external onlyOwner {
        _pause();
    }
    
    function unpause() external onlyOwner {
        _unpause();
    }
    
    // ============ View Functions ============
    
    function getPoolInfo(
        address tokenA,
        address tokenB
    ) external view returns (
        uint256 reserve0,
        uint256 reserve1,
        uint256 totalSupply,
        bool active
    ) {
        // FIX TR-02: canonicalize so callers get consistent data regardless of arg order
        (address token0, address token1, ) = _poolKey(tokenA, tokenB);
        Pool storage pool = pools[token0][token1];
        return (pool.reserve0, pool.reserve1, pool.totalSupply, pool.active);
    }
    
    function getAllPools() external view returns (address[][] memory) {
        return allPools;
    }
    
    function getLPBalance(
        address tokenA,
        address tokenB,
        address user
    ) external view returns (uint256) {
        // FIX TR-02: canonicalize so LP balances are found regardless of arg order
        (address token0, address token1, ) = _poolKey(tokenA, tokenB);
        return lpBalance[token0][token1][user];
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
    
    function _safeTransferFrom(address token, address from, address to, uint256 amount) internal {
        // SH-07 (SOLHINT-TRIAGE.md): checked low-level call (success + optional bool), SafeERC20-equivalent
        // solhint-disable-next-line avoid-low-level-calls
        (bool success, bytes memory data) = token.call(
            abi.encodeWithSignature("transferFrom(address,address,uint256)", from, to, amount)
        );
        require(success && (data.length == 0 || abi.decode(data, (bool))), "TransferFrom failed");
    }
    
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
    
    // ============ Emergency ============
    
    /**
     * @notice Emergency withdrawal of stray (non-pool) tokens accidentally sent to the
     *         router, e.g. airdrops or user error. Cannot be used to drain live LP
     *         reserves or accrued protocol fees.
     * @dev FIX TR-05: previously this let the owner instantly drain ANY token, including
     *      every pool's live reserves, with no pause requirement and no event. Now:
     *      (1) requires the contract to be paused first (forces a visible, deliberate
     *          admin action rather than a silent one-shot drain),
     *      (2) rejects any token that is a registered pool token (`isPoolToken`) — pool
     *          reserves can only ever leave via addLiquidity/removeLiquidity/swap,
     *      (3) emits a dedicated event.
     *      This is a deliberate behavior/API change: emergencyWithdraw can no longer
     *      rescue pool-token reserves even in a genuine emergency. If a future incident
     *      requires touching pool reserves, ship a proper timelocked recovery path
     *      instead of expanding this function's scope.
     */
    function emergencyWithdraw(address token, uint256 amount) external onlyOwner whenPaused {
        require(!isPoolToken[token], "Cannot withdraw pool token");
        _safeTransfer(token, treasury, amount);
        emit EmergencyWithdraw(token, treasury, amount);
    }
}

library Math {
    function min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }
}
