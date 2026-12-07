// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Test double (NOT production): a USDT-style token whose transfer/transferFrom return
/// NOTHING (no bool). Used to prove StakingVault's low-level _safeTransfer/_safeTransferFrom accept
/// empty return data (the `data.length == 0` branch) like OZ SafeERC20 does.
contract StakingVaultNoReturnERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external {
        allowance[msg.sender][spender] = amount;
    }

    function transfer(address to, uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        require(balanceOf[from] >= amount, "balance");
        require(allowance[from][msg.sender] >= amount, "allowance");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}
