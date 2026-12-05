// SPDX-License-Identifier: MIT
pragma solidity 0.8.19;

import "./TronGateForwarder.sol";

/// @title TronGate forwarder factory
/// @notice Ownerless and stateless. A deposit address is the CREATE2 address of an EIP-1167 clone whose salt is
///         keccak256(abi.encode(destination, salt)). Anyone may deploy a clone or flush it, and the only place
///         its funds can go is the destination that is part of its address.
contract TronGateForwarderFactory {
    /// @notice Logic contract every clone delegates to.
    address public immutable implementation;
    /// @notice keccak256 of the clone creation code (constant for this factory).
    bytes32 public immutable cloneCodeHash;
    /// @notice First byte of the CREATE2 preimage on this chain: 0x41 on the TVM, 0xff on the EVM.
    bytes1 public immutable create2Prefix;

    event ForwarderDeployed(address indexed forwarder, address indexed destination, bytes32 salt);
    /// @param token The token that moved, or address(0) for TRX.
    event Flushed(address indexed forwarder, address indexed destination, address indexed token, uint256 amount);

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

    /// @notice The deposit address for (destination, salt). It exists as an address before any deployment.
    function forwarderAddress(address destination, bytes32 salt) public view returns (address) {
        return _derive(create2Prefix, _salt(destination, salt), cloneCodeHash);
    }

    /// @notice Same derivation with an explicit prefix. Lets tests cross-check the 0x41 formula on an EVM.
    function forwarderAddressWithPrefix(bytes1 prefix, address destination, bytes32 salt) external view returns (address) {
        return _derive(prefix, _salt(destination, salt), cloneCodeHash);
    }

    function isDeployed(address destination, bytes32 salt) external view returns (bool) {
        return forwarderAddress(destination, salt).code.length != 0;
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

    // ---------------------------------------------------------------- actions (all permissionless)

    /// @notice Deploys the clone for (destination, salt) if it is not deployed yet. Idempotent.
    function deploy(address destination, bytes32 salt) public returns (address forwarder) {
        require(destination != address(0), "TG: zero destination");
        forwarder = forwarderAddress(destination, salt);
        if (forwarder.code.length == 0) {
            bytes memory code = _cloneCode(implementation);
            bytes32 s = _salt(destination, salt);
            address created;
            assembly {
                created := create2(0, add(code, 0x20), mload(code), s)
            }
            require(created == forwarder, "TG: create2 failed");
            emit ForwarderDeployed(forwarder, destination, salt);
        }
    }

    /// @notice Deploys if needed, then sends the deposit address's whole `token` balance to `destination`.
    function flush(address destination, bytes32 salt, address token) public returns (uint256 amount) {
        address forwarder = deploy(destination, salt);
        amount = TronGateForwarder(payable(forwarder)).flushToken(token, destination);
        if (amount != 0) emit Flushed(forwarder, destination, token, amount);
    }

    /// @notice Deploys if needed, then sends the deposit address's whole TRX balance to `destination`.
    function flushTRX(address destination, bytes32 salt) external returns (uint256 amount) {
        address forwarder = deploy(destination, salt);
        amount = TronGateForwarder(payable(forwarder)).flushTRX(payable(destination));
        if (amount != 0) emit Flushed(forwarder, destination, address(0), amount);
    }

    /// @notice flush() for many deposit addresses of one destination. Empty addresses are skipped, not reverted.
    function flushMany(address destination, bytes32[] calldata salts, address token) external returns (uint256 total) {
        for (uint256 i = 0; i < salts.length; i++) {
            total += flush(destination, salts[i], token);
        }
    }

    // ---------------------------------------------------------------- internals

    function _salt(address destination, bytes32 salt) private pure returns (bytes32) {
        return keccak256(abi.encode(destination, salt));
    }

    function _derive(bytes1 prefix, bytes32 salt, bytes32 codeHash) private view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(prefix, address(this), salt, codeHash)))));
    }

    /// @dev EIP-1167 minimal proxy creation code for `impl` (55 bytes, 45 bytes of runtime code).
    function _cloneCode(address impl) private pure returns (bytes memory) {
        return abi.encodePacked(hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", impl, hex"5af43d82803e903d91602b57fd5bf3");
    }
}
