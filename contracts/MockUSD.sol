// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Fixed-supply, valueless local test token. No public mint function.
contract MockUSD is ERC20 {
    constructor(address human, address bank) ERC20("Mock USD", "mUSD") {
        _mint(human, 10_000 * 10 ** 6);
        _mint(bank, 10_000 * 10 ** 6);
    }

    function decimals() public pure override returns (uint8) { return 6; }
}
