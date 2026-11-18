// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev Test-only ERC20 double for StakingVault.cov.test.js. Normal ERC20 behavior by
/// default, but transfer()/transferFrom() can be switched to silently return `false`
/// (instead of reverting) via `setFailTransfers(true)`, to exercise StakingVault's
/// `_safeTransfer`/`_safeTransferFrom` "Transfer failed" / "TransferFrom failed" require
/// branches. Named with the StakingVault prefix per repo convention so it does not clash
/// with other workers' mocks under contracts/test/.
contract StakingVaultFalseReturnERC20 is ERC20 {
    bool public failTransfers;

    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setFailTransfers(bool fail) external {
        failTransfers = fail;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        if (failTransfers) return false;
        return super.transfer(to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        if (failTransfers) return false;
        return super.transferFrom(from, to, amount);
    }
}
