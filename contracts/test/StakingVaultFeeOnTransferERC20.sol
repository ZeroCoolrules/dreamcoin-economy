// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test double for StakingVault.test.js: burns 1% of every transfer (mint/burn excluded),
/// like the Stiletto (STLT) token. Not a production contract.
contract StakingVaultFeeOnTransferERC20 is ERC20 {
    constructor() ERC20("Fee On Transfer", "FOT") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 burnAmount = value / 100;
            super._update(from, address(0), burnAmount);
            value -= burnAmount;
        }
        super._update(from, to, value);
    }
}
