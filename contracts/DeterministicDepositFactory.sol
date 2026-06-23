// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20Minimal {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
}

contract DeterministicDepositVault {
    address public immutable factory;

    constructor() {
        factory = msg.sender;
    }

    modifier onlyFactory() {
        require(msg.sender == factory, "only factory");
        _;
    }

    function transferToken(address token, address to) external onlyFactory returns (uint256 amount) {
        amount = IERC20Minimal(token).balanceOf(address(this));
        require(amount > 0, "empty vault");
        require(IERC20Minimal(token).transfer(to, amount), "transfer failed");
    }
}

contract DeterministicDepositFactory {
    address public immutable operator;
    address public immutable settlementWallet;

    mapping(bytes32 => bool) public swept;
    mapping(bytes32 => bool) public refunded;

    event DepositDeployed(bytes32 indexed paymentReference, address indexed deposit);
    event Swept(bytes32 indexed paymentReference, address indexed deposit, address indexed token, uint256 amount);
    event Refunded(bytes32 indexed paymentReference, address indexed deposit, address indexed token, address recipient, uint256 amount);
    event Rescued(bytes32 indexed paymentReference, address indexed deposit, address indexed token, address recipient, uint256 amount);

    constructor(address _operator, address _settlementWallet) {
        require(_operator != address(0), "operator required");
        require(_settlementWallet != address(0), "settlement required");
        operator = _operator;
        settlementWallet = _settlementWallet;
    }

    modifier onlyOperator() {
        require(msg.sender == operator, "only operator");
        _;
    }

    function computeDepositAddress(bytes32 paymentReference) public view returns (address) {
        bytes32 bytecodeHash = keccak256(type(DeterministicDepositVault).creationCode);
        return address(uint160(uint256(keccak256(abi.encodePacked(
            bytes1(0xff),
            address(this),
            paymentReference,
            bytecodeHash
        )))));
    }

    function _deploy(bytes32 paymentReference) internal returns (address deposit) {
        deposit = computeDepositAddress(paymentReference);
        if (deposit.code.length == 0) {
            deposit = address(new DeterministicDepositVault{ salt: paymentReference }());
            emit DepositDeployed(paymentReference, deposit);
        }
    }

    function sweep(bytes32 paymentReference, address token) external onlyOperator returns (uint256 amount) {
        require(!swept[paymentReference], "already swept");
        require(!refunded[paymentReference], "already refunded");
        address deposit = _deploy(paymentReference);
        amount = DeterministicDepositVault(deposit).transferToken(token, settlementWallet);
        swept[paymentReference] = true;
        emit Swept(paymentReference, deposit, token, amount);
    }

    function refund(bytes32 paymentReference, address token, address recipient) external onlyOperator returns (uint256 amount) {
        require(recipient != address(0), "recipient required");
        require(!swept[paymentReference], "already swept");
        require(!refunded[paymentReference], "already refunded");
        address deposit = _deploy(paymentReference);
        amount = DeterministicDepositVault(deposit).transferToken(token, recipient);
        refunded[paymentReference] = true;
        emit Refunded(paymentReference, deposit, token, recipient, amount);
    }

    /**
     * @notice Recover tokens that arrive in a deterministic deposit vault after
     *         its normal sweep/refund lifecycle has already completed.
     * @dev This is intentionally operator-only and does not mutate swept/refunded
     *      state. It exists for late, duplicate, or accidental token transfers
     *      into already-used vault addresses.
     */
    function rescue(bytes32 paymentReference, address token, address recipient) external onlyOperator returns (uint256 amount) {
        require(recipient != address(0), "recipient required");
        address deposit = _deploy(paymentReference);
        amount = DeterministicDepositVault(deposit).transferToken(token, recipient);
        emit Rescued(paymentReference, deposit, token, recipient, amount);
    }
}
