// SPDX-License-Identifier: MIT
pragma solidity 0.8.21;

// Test-only contracts. Importing EntryPoint here makes Hardhat compile the canonical v0.6 EntryPoint
// so tests can deploy it on the local network. Do not deploy these to a live chain.
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";

contract MockToken is ERC20 {
    constructor() ERC20("Mock Token", "MOCK") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract Reverter {
    function boom() external pure {
        revert("boom");
    }
}
