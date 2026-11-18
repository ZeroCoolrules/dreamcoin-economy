// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal mock target used to exercise CupidCoin governance execute() calls
/// in tests (CC-04 allowlist checks). Not a production contract.
contract Counter {
    uint256 public value;

    function increment() external {
        value += 1;
    }

    function setValue(uint256 v) external {
        value = v;
    }
}
