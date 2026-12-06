// SPDX-License-Identifier: MIT
pragma solidity 0.8.19;

import "./TronGateForwarder.sol";

/// @title TronGate forwarder factory (v2)
/// @notice Ownerless. A deposit address is the CREATE2 address of an EIP-1167 clone whose salt is
///         keccak256(abi.encode(destination, collector, feeToken, fee, salt)). Anyone may deploy a clone or flush
///         it. Its funds can only go to the destination that is part of its address, except for at most `fee`
///         base units of `feeToken` in total, which can only go to the collector that is part of its address.
///         An address without a fee has collector = feeToken = address(0) and fee = 0.
contract TronGateForwarderFactory {
    /// @notice Contract generation. v1 had no fee terms and a different salt scheme.
    uint256 public constant VERSION = 2;

    /// @notice Logic contract every clone delegates to.
    address public immutable implementation;
    /// @notice keccak256 of the clone creation code (constant for this factory).
    bytes32 public immutable cloneCodeHash;
    /// @notice First byte of the CREATE2 preimage on this chain: 0x41 on the TVM, 0xff on the EVM.
    bytes1 public immutable create2Prefix;

    event ForwarderDeployed(
        address indexed forwarder,
        address indexed destination,
        address indexed collector,
        address feeToken,
        uint256 fee,
        bytes32 salt
    );
    /// @param token The token that moved, or address(0) for TRX.
    /// @param amount What reached the destination.
    /// @param fee What reached the collector.
    event Flushed(address indexed forwarder, address indexed destination, address indexed token, uint256 amount, uint256 fee);

    constructor() {
        address impl = address(new TronGateForwarder());
        bytes memory code = _cloneCode(impl);
        bytes32 codeHash = keccak256(code);
        // Calibrate the CREATE2 prefix against the chain itself, so a wrong formula can never ship:
        // create one throwaway clone and see which preimage reproduces its address.
        address probe;
        assembly {
            probe := create2(0, add(code, 0x20), mload(code), 0)
        }
        require(probe != address(0), "TG: probe failed");
        bytes1 prefix;
        if (probe == _derive(0x41, bytes32(0), codeHash)) prefix = 0x41;
        else if (probe == _derive(0xff, bytes32(0), codeHash)) prefix = 0xff;
        else revert("TG: unknown CREATE2 scheme");
        implementation = impl;
        cloneCodeHash = codeHash;
        create2Prefix = prefix;
    }

    // ---------------------------------------------------------------- views

    /// @notice The deposit address for these terms. It exists as an address before any deployment.
    function forwarderAddress(address destination, address collector, address feeToken, uint256 fee, bytes32 salt)
        public
        view
        returns (address)
    {
        return _derive(create2Prefix, _salt(destination, collector, feeToken, fee, salt), cloneCodeHash);
    }

    /// @notice Same derivation with an explicit prefix. Lets tests cross-check the 0x41 formula on an EVM.
    function forwarderAddressWithPrefix(
        bytes1 prefix,
        address destination,
        address collector,
        address feeToken,
        uint256 fee,
        bytes32 salt
    ) external view returns (address) {
        return _derive(prefix, _salt(destination, collector, feeToken, fee, salt), cloneCodeHash);
    }

    function isDeployed(address destination, address collector, address feeToken, uint256 fee, bytes32 salt)
        external
        view
        returns (bool)
    {
        return forwarderAddress(destination, collector, feeToken, fee, salt).code.length != 0;
    }

    /// @notice Balances of many holders in one call (the watcher's change detector).
    /// @dev All or nothing. If any balanceOf call fails or returns short data the whole call reverts: a silent 0
    ///      would look exactly like "someone flushed this address" to the watcher.
    function balancesOf(address token, address[] calldata holders) external view returns (uint256[] memory balances) {
        balances = new uint256[](holders.length);
        for (uint256 i = 0; i < holders.length; i++) {
            (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSelector(0x70a08231, holders[i]));
            require(ok && data.length >= 32, "TG: balanceOf failed");
            balances[i] = abi.decode(data, (uint256));
        }
    }

    /// @notice Fee already paid by each deposit address. An address that is not deployed yet has paid nothing.
    function feesPaid(address[] calldata forwarders) external view returns (uint256[] memory paid) {
        paid = new uint256[](forwarders.length);
        for (uint256 i = 0; i < forwarders.length; i++) {
            if (forwarders[i].code.length == 0) continue;
            paid[i] = TronGateForwarder(payable(forwarders[i])).feePaid();
        }
    }

    // ---------------------------------------------------------------- actions (all permissionless)

    /// @notice Deploys the clone for these terms if it is not deployed yet. Idempotent.
    function deploy(address destination, address collector, address feeToken, uint256 fee, bytes32 salt)
        public
        returns (address forwarder)
    {
        require(destination != address(0), "TG: zero destination");
        // One canonical encoding per address: no fee means no collector and no fee token, and the reverse.
        require((fee == 0) == (collector == address(0)) && (fee == 0) == (feeToken == address(0)), "TG: bad fee terms");
        bytes32 s = _salt(destination, collector, feeToken, fee, salt);
        forwarder = _derive(create2Prefix, s, cloneCodeHash);
        if (forwarder.code.length == 0) {
            bytes memory code = _cloneCode(implementation);
            address created;
            assembly {
                created := create2(0, add(code, 0x20), mload(code), s)
            }
            require(created == forwarder, "TG: create2 failed");
            emit ForwarderDeployed(forwarder, destination, collector, feeToken, fee, salt);
        }
    }

    /// @notice Deploys if needed, then sends the deposit address's whole `token` balance to `destination`. When
    ///         `token` is the fee token, the part of `fee` this address has not paid yet goes to `collector` first,
    ///         but only if the balance is larger than it.
    /// @return amount What reached the destination.
    /// @return feeTaken What reached the collector.
    function flush(address destination, address collector, address feeToken, uint256 fee, bytes32 salt, address token)
        public
        returns (uint256 amount, uint256 feeTaken)
    {
        address forwarder = deploy(destination, collector, feeToken, fee, salt);
        (amount, feeTaken) = TronGateForwarder(payable(forwarder)).flushToken(
            token,
            destination,
            collector,
            token == feeToken ? fee : 0
        );
        if (amount != 0 || feeTaken != 0) emit Flushed(forwarder, destination, token, amount, feeTaken);
    }

    /// @notice Deploys if needed, then sends the deposit address's whole TRX balance to `destination`. No fee.
    function flushTRX(address destination, address collector, address feeToken, uint256 fee, bytes32 salt)
        external
        returns (uint256 amount)
    {
        address forwarder = deploy(destination, collector, feeToken, fee, salt);
        amount = TronGateForwarder(payable(forwarder)).flushTRX(payable(destination));
        if (amount != 0) emit Flushed(forwarder, destination, address(0), amount, 0);
    }

    /// @notice flush() for many deposit addresses that share their terms. Empty addresses are skipped, not reverted.
    function flushMany(
        address destination,
        address collector,
        address feeToken,
        uint256 fee,
        bytes32[] calldata salts,
        address token
    ) external returns (uint256 total, uint256 totalFee) {
        for (uint256 i = 0; i < salts.length; i++) {
            (uint256 amount, uint256 feeTaken) = flush(destination, collector, feeToken, fee, salts[i], token);
            total += amount;
            totalFee += feeTaken;
        }
    }

    // ---------------------------------------------------------------- internals

    function _salt(address destination, address collector, address feeToken, uint256 fee, bytes32 salt)
        private
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(destination, collector, feeToken, fee, salt));
    }

    function _derive(bytes1 prefix, bytes32 salt, bytes32 codeHash) private view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(prefix, address(this), salt, codeHash)))));
    }

    /// @dev EIP-1167 minimal proxy creation code for `impl` (55 bytes, 45 bytes of runtime code).
    function _cloneCode(address impl) private pure returns (bytes memory) {
        return abi.encodePacked(hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", impl, hex"5af43d82803e903d91602b57fd5bf3");
    }
}
