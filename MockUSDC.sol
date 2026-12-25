// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {SicSupportedChain} from "./SicSupportedChain.sol";

/// @title MockUSDC
/// @notice Local and test stand-in for USDC. 6 decimals, unlimited public mint, no value.
/// @dev Never point a production escrow at this token. Base Sepolia deploys use Circle's USDC.
///      The public mint is intentional and obvious: this contract is not a dollar claim.
contract MockUSDC is SicSupportedChain, ERC20 {
    constructor() ERC20("Mock USDC (SIC local)", "USDC") {
        _requireSupportedChain();
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice Mints arbitrary test balances. There is no supply cap and no owner.
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
