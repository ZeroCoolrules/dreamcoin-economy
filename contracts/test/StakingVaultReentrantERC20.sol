// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test double (NOT production): an ERC20 that, once armed, re-enters `target` with
/// `payload` from inside its own balance update (i.e. mid transfer/transferFrom). The re-entrant
/// call's failure is caught and its revert data recorded, so a test can prove the vault rejected
/// it with ReentrancyGuardReentrantCall() while the outer call still completes normally.
/// If the re-entrant call ever SUCCEEDS, the whole outer transfer reverts ("reentry succeeded").
contract StakingVaultReentrantERC20 is ERC20 {
    address public target;
    bytes public payload;
    bool public armed;
    bool public reentryAttempted;
    bytes public reentryRevertData;

    constructor() ERC20("Reentrant", "REENT") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function arm(address target_, bytes calldata payload_) external {
        target = target_;
        payload = payload_;
        armed = true;
        reentryAttempted = false;
        delete reentryRevertData;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (armed && from != address(0) && to != address(0)) {
            armed = false; // one shot, no recursion
            reentryAttempted = true;
            (bool ok, bytes memory ret) = target.call(payload);
            require(!ok, "reentry succeeded");
            reentryRevertData = ret;
        }
    }
}
