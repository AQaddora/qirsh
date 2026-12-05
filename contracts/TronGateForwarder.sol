// SPDX-License-Identifier: MIT
pragma solidity 0.8.19;

/// @title TronGate forwarder logic
/// @notice Logic behind every deposit address. Deposit addresses are EIP-1167 clones of this contract,
///         created by the factory with CREATE2. The contract has no storage and no owner: it only obeys the
///         factory, and the factory can only ever name the destination that is hashed into the clone's address.
contract TronGateForwarder {
    /// @notice The factory that deployed this logic contract. Lives in code, so clones see it through delegatecall.
    address public immutable factory;

    constructor() {
        factory = msg.sender;
    }

    /// @notice Lets a deployed deposit address receive TRX from contracts.
    receive() external payable {}

    /// @notice Sends this address's whole balance of `token` to `destination`.
    /// @dev TRON USDT returns false from a successful transfer(), so neither the call's success flag nor its
    ///      return data is trusted. The only check is that the balance of this address went down.
    function flushToken(address token, address destination) external returns (uint256 moved) {
        require(msg.sender == factory, "TG: only factory");
        uint256 before = _balanceOf(token);
        if (before == 0) return 0;
        (bool ignored, ) = token.call(abi.encodeWithSelector(0xa9059cbb, destination, before));
        ignored;
        uint256 remaining = _balanceOf(token);
        require(remaining < before, "TG: token did not move");
        moved = before - remaining;
    }

    /// @notice Sends this address's whole TRX balance to `destination`.
    function flushTRX(address payable destination) external returns (uint256 moved) {
        require(msg.sender == factory, "TG: only factory");
        moved = address(this).balance;
        if (moved == 0) return 0;
        (bool ok, ) = destination.call{value: moved}("");
        require(ok, "TG: TRX send failed");
    }

    function _balanceOf(address token) private view returns (uint256 balance) {
        (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        require(ok && data.length >= 32, "TG: balanceOf failed");
        balance = abi.decode(data, (uint256));
    }
}
