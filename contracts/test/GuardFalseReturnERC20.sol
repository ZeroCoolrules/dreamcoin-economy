// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev Non-compliant ERC20 that silently returns `false` from transfer/transferFrom
/// instead of reverting (mimicking real-world tokens like older USDT behavior on
/// failure paths). Used to prove GC-04: SafeERC20 must revert loudly on a `false`
/// return instead of the pre-fix raw `.call` that ignored the return value.
contract GuardFalseReturnERC20 is ERC20 {
    constructor() ERC20("FalseReturn", "FALSE") {
        _mint(msg.sender, 1_000_000 ether);
    }

    function transferFrom(address, address, uint256) public pure override returns (bool) {
        return false;
    }

    function transfer(address, uint256) public pure override returns (bool) {
        return false;
    }
}
