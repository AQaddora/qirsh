// SPDX-License-Identifier: MIT
pragma solidity 0.8.19;

// Test-only contracts. Never deployed, never part of contracts/artifacts/forwarders.json.

interface IFactory {
    function flush(address destination, address collector, address feeToken, uint256 fee, bytes32 salt, address token)
        external
        returns (uint256, uint256);
}

/// @notice A plain ERC-20: transfer() returns true. Can freeze holders and break balanceOf.
contract MockERC20 {
    mapping(address => uint256) public balances;
    mapping(address => bool) public frozen;
    bool public balanceOfReverts;

    event Transfer(address indexed from, address indexed to, uint256 value);

    function mint(address to, uint256 amount) external {
        balances[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function setFrozen(address holder, bool value) external {
        frozen[holder] = value;
    }

    function setBalanceOfReverts(bool value) external {
        balanceOfReverts = value;
    }

    function balanceOf(address holder) external view returns (uint256) {
        require(!balanceOfReverts, "balanceOf disabled");
        return balances[holder];
    }

    function transfer(address to, uint256 amount) external virtual returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) internal {
        require(!frozen[from] && !frozen[to], "frozen");
        require(balances[from] >= amount, "insufficient");
        balances[from] -= amount;
        balances[to] += amount;
        emit Transfer(from, to, amount);
    }
}

/// @notice Behaves like TRON USDT on the point that matters: a successful transfer() returns false.
contract MockUSDT is MockERC20 {
    function transfer(address to, uint256 amount) external override returns (bool) {
        _move(msg.sender, to, amount);
        return false;
    }
}

/// @notice Says a transfer succeeded and moves nothing.
contract LyingToken is MockERC20 {
    function transfer(address, uint256 amount) external view override returns (bool) {
        require(balances[msg.sender] >= amount, "insufficient");
        return true;
    }
}

/// @notice Calls factory.flush with attacker-chosen arguments from inside transfer(), before moving funds.
contract ReentrantToken is MockERC20 {
    address public factory;
    address public attackDestination;
    address public attackCollector;
    uint256 public attackFee;
    bytes32 public attackSalt;
    bool private entered;
    uint256 public reentryAttempts;

    /// @dev With a fee, the fee token of the attacked address is this token.
    function setAttack(address factory_, address destination, address collector, uint256 fee, bytes32 salt) external {
        factory = factory_;
        attackDestination = destination;
        attackCollector = collector;
        attackFee = fee;
        attackSalt = salt;
    }

    function transfer(address to, uint256 amount) external override returns (bool) {
        if (!entered && factory != address(0)) {
            entered = true;
            reentryAttempts++;
            address feeToken = attackFee == 0 ? address(0) : address(this);
            try IFactory(factory).flush(attackDestination, attackCollector, feeToken, attackFee, attackSalt, address(this)) {} catch {}
            entered = false;
        }
        if (balances[msg.sender] < amount) return false;
        _move(msg.sender, to, amount);
        return true;
    }
}

/// @notice A destination that refuses TRX.
contract RejectingReceiver {
    receive() external payable {
        revert("no thanks");
    }
}
