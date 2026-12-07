// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {VestingWallet} from "@openzeppelin/contracts/finance/VestingWallet.sol";
import {VestingWalletCliff} from "@openzeppelin/contracts/finance/VestingWalletCliff.sol";

/**
 * @title DreamcadianVestingWallet
 * @notice Cliff + linear vesting for one beneficiary. A thin wrapper around OpenZeppelin's
 *         audited VestingWallet / VestingWalletCliff: no vesting math is implemented here.
 *         Deployed per beneficiary by DreamcadianVestingFactory (contracts/DreamcadianVesting.sol).
 * @dev Schedule (from OZ):
 *        t <  cliff                -> 0 vested
 *        cliff <= t < start+dur    -> totalAllocation * (t - start) / duration
 *        t >= start + duration     -> totalAllocation
 *      totalAllocation = current balance + already released, so late top-ups vest on the same
 *      curve (and are partly vested immediately).
 *
 *      The beneficiary is the OZ `owner()`. The beneficiary can hand the wallet to a new
 *      address with transferOwnership() (OZ Ownable, 1-step). That is deliberate OZ behaviour.
 *      Nobody else, including the factory owner, can redirect, claw back or accelerate vesting.
 *
 *      DCDN-specific operational notes (see docs/ALLOCATION.md §3):
 *      - DCDN burns 1% on every transfer, so a wallet funded with X receives 0.99·X, and each
 *        release() delivers `amount` and then burns 1% of it from the beneficiary.
 *      - DCDN's max-wallet cap (210,000) applies to this wallet and to the beneficiary. Exclude
 *        both via DreamCoin.setExcludedFromLimits() before funding or releasing large amounts.
 */
contract DreamcadianVestingWallet is VestingWalletCliff {
    /// @param beneficiary Receives vested tokens (becomes the OZ owner of this wallet).
    /// @param startTimestamp Unix time vesting starts (the cliff is measured from here).
    /// @param durationSeconds Total vesting length from `startTimestamp`. Must be >= cliffSeconds.
    /// @param cliffSeconds Nothing is releasable until `startTimestamp + cliffSeconds`.
    constructor(
        address beneficiary,
        uint64 startTimestamp,
        uint64 durationSeconds,
        uint64 cliffSeconds
    )
        VestingWallet(beneficiary, startTimestamp, durationSeconds)
        VestingWalletCliff(cliffSeconds)
    {}
}
