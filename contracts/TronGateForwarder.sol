// SPDX-License-Identifier: MIT
pragma solidity 0.8.19;

/// @title TronGate forwarder logic (v2)
/// @notice Logic behind every deposit address. Deposit addresses are EIP-1167 clones of this contract,
///         created by the factory with CREATE2. The contract has no owner: it only obeys the factory, and the
///         factory can only ever name the destination, fee collector and fee cap that are hashed into the
///         clone's address. Its only storage is `feePaid`, which lives in each clone.
contract TronGateForwarder {
    /// @notice The factory that deployed this logic contract. Lives in code, so clones see it through delegatecall.
    address public immutable factory;

    /// @notice Fee this deposit address has paid to its collector so far, in fee-token base units.
    /// @dev Clone storage (slot 0). It only grows, and never beyond the fee cap bound into the address, so
    ///      repeated flushes (partial payments, top-ups, late payments) cannot charge the fee twice.
    uint256 public feePaid;

    constructor() {
        factory = msg.sender;
    }

    /// @notice Lets a deployed deposit address receive TRX from contracts.
    receive() external payable {}

    /// @notice Sends this address's whole balance of `token` to `destination`, after paying `collector` whatever
    ///         part of `feeCap` this address has not paid yet.
    /// @param feeCap Total fee this address may ever pay, or 0 when `token` is not the fee token.
    /// @return amount What reached `destination`.
    /// @return feeTaken What reached `collector` in this call (0 or the whole unpaid fee).
    /// @dev The fee is taken only when the balance is larger than the unpaid fee (the dust rule): a flush never
    ///      pays the collector without paying the destination. A fee transfer that moves nothing (the collector
    ///      cannot receive) is skipped, so the collector can never block the destination's funds.
    ///      TRON USDT returns false from a successful transfer(), so neither the call's success flag nor its
    ///      return data is trusted. Only balance changes of this address are.
    function flushToken(address token, address destination, address collector, uint256 feeCap)
        external
        returns (uint256 amount, uint256 feeTaken)
    {
        require(msg.sender == factory, "TG: only factory");
        uint256 balance = _balanceOf(token);
        if (balance == 0) return (0, 0);
        uint256 paid = feePaid;
        if (feeCap > paid) {
            uint256 due = feeCap - paid;
            if (balance > due) {
                // Written before the transfer, so a token that re-enters cannot be charged against twice.
                feePaid = feeCap;
                _transfer(token, collector, due);
                uint256 left = _balanceOf(token);
                if (left == balance - due) {
                    feeTaken = due;
                    balance = left;
                } else {
                    // Exactly the fee or nothing: anything else is a token this contract does not understand.
                    require(left == balance, "TG: fee transfer mismatch");
                    feePaid = paid;
                }
            }
        }
        _transfer(token, destination, balance);
        uint256 remaining = _balanceOf(token);
        require(remaining < balance, "TG: token did not move");
        amount = balance - remaining;
    }

    /// @notice Sends this address's whole TRX balance to `destination`. TRX never pays a fee.
    function flushTRX(address payable destination) external returns (uint256 moved) {
        require(msg.sender == factory, "TG: only factory");
        moved = address(this).balance;
        if (moved == 0) return 0;
        (bool ok, ) = destination.call{value: moved}("");
        require(ok, "TG: TRX send failed");
    }

    function _transfer(address token, address to, uint256 value) private {
        (bool ignored, ) = token.call(abi.encodeWithSelector(0xa9059cbb, to, value));
        ignored;
    }

    function _balanceOf(address token) private view returns (uint256 balance) {
        (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        require(ok && data.length >= 32, "TG: balanceOf failed");
        balance = abi.decode(data, (uint256));
    }
}
