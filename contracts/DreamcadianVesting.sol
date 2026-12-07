// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {DreamcadianVestingWallet} from "./DreamcadianVestingWallet.sol";

/**
 * @title DreamcadianVestingFactory
 * @notice Canonical registry that deploys one DreamcadianVestingWallet per beneficiary
 *         (team, treasury, advisors). Only the factory owner (the Safe / timelock) can create
 *         wallets, so the on-chain list of vesting wallets is authoritative for the public
 *         allocation page. The factory never holds tokens and has no power over wallets after
 *         creation.
 */
contract DreamcadianVestingFactory is Ownable {
    /// @dev Every wallet ever created, in creation order.
    address[] private _wallets;
    /// @dev beneficiary => wallets created for them (a beneficiary may have several grants).
    mapping(address => address[]) private _walletsOf;
    /// @notice wallet => human-readable label (e.g. "team:alice", "treasury", "advisor:bob").
    mapping(address => string) public labelOf;
    /// @notice true for wallets deployed by this factory.
    mapping(address => bool) public isFactoryWallet;

    event VestingWalletCreated(
        address indexed wallet,
        address indexed beneficiary,
        uint64 start,
        uint64 duration,
        uint64 cliff,
        string label
    );

    error ZeroBeneficiary();
    error ZeroDuration();

    constructor(address initialOwner) Ownable(initialOwner) {}

    /**
     * @notice Deploy a new cliff + linear vesting wallet. Fund it afterwards with a plain ERC20
     *         transfer to the returned address.
     * @dev Cliff > duration is rejected by OZ VestingWalletCliff (InvalidCliffDuration).
     *      Beneficiary == 0 is rejected here (OZ would also reject it with OwnableInvalidOwner).
     */
    function createVestingWallet(
        address beneficiary,
        uint64 startTimestamp,
        uint64 durationSeconds,
        uint64 cliffSeconds,
        string calldata label
    ) external onlyOwner returns (address wallet) {
        if (beneficiary == address(0)) revert ZeroBeneficiary();
        if (durationSeconds == 0) revert ZeroDuration();

        wallet = address(
            new DreamcadianVestingWallet(beneficiary, startTimestamp, durationSeconds, cliffSeconds)
        );

        _wallets.push(wallet);
        _walletsOf[beneficiary].push(wallet);
        labelOf[wallet] = label;
        isFactoryWallet[wallet] = true;

        emit VestingWalletCreated(wallet, beneficiary, startTimestamp, durationSeconds, cliffSeconds, label);
    }

    /// @notice Number of wallets created by this factory.
    function walletCount() external view returns (uint256) {
        return _wallets.length;
    }

    /// @notice All wallets created by this factory, in creation order.
    function allWallets() external view returns (address[] memory) {
        return _wallets;
    }

    /// @notice Wallets created for `beneficiary` (as originally registered; see note on
    ///         VestingWallet ownership transfers in DreamcadianVestingWallet).
    function walletsOf(address beneficiary) external view returns (address[] memory) {
        return _walletsOf[beneficiary];
    }
}
