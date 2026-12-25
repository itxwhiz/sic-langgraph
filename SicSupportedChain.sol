// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Chain allowlist for SIC. Testnet is the default. Base mainnet is opt-in.
/// @dev Passing `mainnetEnabled = false` allows only local Anvil and Base Sepolia.
///      Passing `true` also allows Base mainnet (8453). Every other chain still reverts.
abstract contract SicSupportedChain {
    error UnsupportedChain(uint256 chainId);

    uint256 public constant ANVIL_CHAIN_ID = 31337;
    uint256 public constant ANVIL_LEGACY_CHAIN_ID = 1337;
    uint256 public constant BASE_SEPOLIA_CHAIN_ID = 84532;
    uint256 public constant BASE_MAINNET_CHAIN_ID = 8453;

    /// @notice Testnet and local chains only. Used by MockUSDC, which must not deploy on mainnet.
    function _requireSupportedChain() internal view {
        _requireSupportedChain(false);
    }

    /// @param mainnetEnabled When true, Base mainnet (8453) is also accepted.
    function _requireSupportedChain(bool mainnetEnabled) internal view {
        uint256 id = block.chainid;
        if (id == ANVIL_CHAIN_ID || id == ANVIL_LEGACY_CHAIN_ID || id == BASE_SEPOLIA_CHAIN_ID) {
            return;
        }
        if (mainnetEnabled && id == BASE_MAINNET_CHAIN_ID) {
            return;
        }
        revert UnsupportedChain(id);
    }
}
