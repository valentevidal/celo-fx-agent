// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title ClaimEscrow
 * @notice Solves the shared escrow limitation by allowing senders to lock funds 
 *         against a hashed claim code. Recipients claim by revealing the preimage.
 */
contract ClaimEscrow is ReentrancyGuard {
    IERC20 public immutable stablecoin;
    
    struct Claim {
        address sender;
        uint256 amount;
        string currency;
        bool isClaimed;
        uint256 createdAt;
        uint256 expiresAt;
    }

    // mapping from keccak256(claimCode) to Claim
    mapping(bytes32 => Claim) public claims;
    
    event FundsLocked(bytes32 indexed codeHash, address indexed sender, uint256 amount, string currency, uint256 expiresAt);
    event FundsClaimed(bytes32 indexed codeHash, address indexed recipient, uint256 amount, string payoutMethod);
    event FundsRefunded(bytes32 indexed codeHash, address indexed sender, uint256 amount);

    constructor(address _stablecoin) {
        stablecoin = IERC20(_stablecoin);
    }

    /**
     * @notice Lock funds for a specific claim code.
     * @param codeHash keccak256 of the plain text claim code (e.g., "STL-XXXX")
     * @param currency Target fiat currency code (e.g., "NGN")
     * @param durationSeconds How long the claim is valid (e.g., 7 days)
     */
    function lockFunds(bytes32 codeHash, uint256 amount, string calldata currency, uint256 durationSeconds) external nonReentrant {
        require(amount > 0, "Amount must be > 0");
        require(claims[codeHash].sender == address(0), "Claim code already exists");
        
        require(stablecoin.transferFrom(msg.sender, address(this), amount), "Transfer failed");
        
        claims[codeHash] = Claim({
            sender: msg.sender,
            amount: amount,
            currency: currency,
            isClaimed: false,
            createdAt: block.timestamp,
            expiresAt: block.timestamp + durationSeconds
        });

        emit FundsLocked(codeHash, msg.sender, amount, currency, block.timestamp + durationSeconds);
    }

    /**
     * @notice Claim the funds by revealing the plain text claim code.
     * @param plainCode The plain text claim code (e.g., "STL-D001742B1F83")
     * @param payoutMethod Identifier for the payout method (e.g., "wallet:0x...")
     */
    function claimFunds(string calldata plainCode, string calldata payoutMethod) external nonReentrant {
        bytes32 codeHash = keccak256(abi.encodePacked(plainCode));
        Claim storage claim = claims[codeHash];
        
        require(claim.sender != address(0), "Invalid claim code");
        require(!claim.isClaimed, "Already claimed");
        require(block.timestamp <= claim.expiresAt, "Claim expired");

        claim.isClaimed = true;
        
        require(stablecoin.transfer(msg.sender, claim.amount), "Payout failed");

        emit FundsClaimed(codeHash, msg.sender, claim.amount, payoutMethod);
    }

    /**
     * @notice Refund the sender if the claim expires unclaimed.
     */
    function refund(bytes32 codeHash) external nonReentrant {
        Claim storage claim = claims[codeHash];
        require(claim.sender == msg.sender, "Not sender");
        require(!claim.isClaimed, "Already claimed");
        require(block.timestamp > claim.expiresAt, "Not expired yet");

        claim.isClaimed = true; // Prevent re-entrancy / double refund
        require(stablecoin.transfer(msg.sender, claim.amount), "Refund failed");

        emit FundsRefunded(codeHash, msg.sender, claim.amount);
    }
}
