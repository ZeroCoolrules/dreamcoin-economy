// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal mock target used only to exercise CupidCoin.execute()'s "Execution
/// failed" revert branch (a proposal call whose target reverts). Not a production
/// contract. Prefixed CupidCoin* per repo convention for coverage-only helper mocks.
contract CupidCoinRevertTarget {
    function boom() external pure {
        revert("CupidCoinRevertTarget: always reverts");
    }
}
