// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20Like {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/**
 * @title PaymentReferenceRouter
 * @notice Routes ERC-20 payments to the settlement wallet while emitting a
 * deterministic payment reference. Funds keep using the existing wallet-based
 * payout path; matching stops relying on wallet/amount/time inference.
 */
contract PaymentReferenceRouter {
    address public immutable settlementWallet;

    mapping(bytes32 => bool) public paidReferences;

    event PaymentReceived(
        bytes32 indexed paymentReference,
        address indexed payer,
        address indexed token,
        uint256 amount,
        address settlementWallet,
        uint64 refundEligibleAt
    );

    constructor(address _settlementWallet) {
        require(_settlementWallet != address(0), "settlement wallet required");
        settlementWallet = _settlementWallet;
    }

    function pay(
        bytes32 paymentReference,
        address token,
        uint256 amount,
        uint64 refundDelaySeconds
    ) external {
        require(paymentReference != bytes32(0), "payment reference required");
        require(token != address(0), "token required");
        require(amount > 0, "amount required");
        require(!paidReferences[paymentReference], "payment reference already paid");

        paidReferences[paymentReference] = true;
        require(IERC20Like(token).transferFrom(msg.sender, settlementWallet, amount), "transfer failed");

        emit PaymentReceived(
            paymentReference,
            msg.sender,
            token,
            amount,
            settlementWallet,
            uint64(block.timestamp) + refundDelaySeconds
        );
    }
}
