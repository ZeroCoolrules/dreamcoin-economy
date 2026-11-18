// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev Minimal, fully-standard-compliant mock ERC20 used ONLY by
/// TokenEconomyRouter.test.js. Named distinctly (RouterMockERC20) to avoid clashing
/// with mock contracts other test files in this shared repo may add/remove under
/// contracts/test/.
contract RouterMockERC20 is ERC20 {
    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
