// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev Minimal mock Chainlink-compatible price feed matching the local
/// AggregatorV3Interface declared in GuardCoin.sol (same selectors/ABI).
/// Lets tests control price, decimals, and staleness for GC-05 tests.
contract GuardMockAggregatorV3 {
    uint8 public decimals_;
    int256 public answer;
    uint256 public updatedAt;
    uint80 public roundId;

    constructor(uint8 decimals__, int256 initialAnswer) {
        decimals_ = decimals__;
        answer = initialAnswer;
        updatedAt = block.timestamp;
        roundId = 1;
    }

    function decimals() external view returns (uint8) {
        return decimals_;
    }

    function setAnswer(int256 newAnswer) external {
        answer = newAnswer;
        updatedAt = block.timestamp;
        roundId += 1;
    }

    function setUpdatedAt(uint256 newUpdatedAt) external {
        updatedAt = newUpdatedAt;
    }

    function latestRoundData()
        external
        view
        returns (
            uint80,
            int256,
            uint256,
            uint256,
            uint80
        )
    {
        return (roundId, answer, updatedAt, updatedAt, roundId);
    }
}
