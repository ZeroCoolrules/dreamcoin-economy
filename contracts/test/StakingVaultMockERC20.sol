// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Minimal mint-controlled ERC20 used purely as a test double for
/// StakingVault.test.js (stake token / reward tokens). Not a production contract.
/// Named uniquely (StakingVaultMockERC20) to avoid clashing with other test
/// suites' mock contracts sharing this contracts/test/ directory.
contract StakingVaultMockERC20 is ERC20 {
    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
