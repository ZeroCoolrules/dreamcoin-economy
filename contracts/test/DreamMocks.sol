// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Plain, fully-compliant ERC20 standing in for the real DREAM token in tests.
contract MockDream is ERC20 {
    constructor(uint256 initialSupply) ERC20("MockDream", "mDREAM") {
        _mint(msg.sender, initialSupply);
    }
}

/// @notice Non-standard ERC20 whose transfer() returns `false` on failure instead of
/// reverting, used to prove FC-01 (SafeERC20) actually reverts claimConversion() when
/// the underlying transfer "fails silently".
contract BadDreamToken is ERC20 {
    bool public transfersEnabled = true;

    constructor(uint256 initialSupply) ERC20("BadDream", "bDREAM") {
        _mint(msg.sender, initialSupply);
    }

    function setTransfersEnabled(bool enabled) external {
        transfersEnabled = enabled;
    }

    // Returns false instead of reverting when disabled - mimics a non-standard ERC20
    // that silently "fails" a transfer.
    function transfer(address to, uint256 amount) public override returns (bool) {
        if (!transfersEnabled) {
            return false;
        }
        return super.transfer(to, amount);
    }
}
