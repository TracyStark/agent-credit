// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @notice Single-principal secured-credit research prototype. Fixed 80% LTV.
/// Collateral and prefunded Bank liquidity are separately accounted for.
contract AgentCredit is ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    uint256 public constant LTV_BPS = 8000;
    bytes32 private constant DELEGATION_TYPEHASH = keccak256(
        "Delegation(address agent,uint256 sublimit,uint256 perPayment,uint64 expiresAt,uint256 nonce,uint256 deadline)"
    );
    IERC20 public immutable token;
    address public immutable human;
    address public immutable bank;
    uint256 public collateral;
    uint256 public liquidity;
    uint256 public creditLimit;
    uint256 public totalDebt;
    uint256 public totalReserved;

    struct Agent {
        bool active;
        uint64 expiresAt;
        uint256 sublimit;
        uint256 perPayment;
        uint256 debt;
        uint256 reserved;
    }
    struct DailyBudget {
        uint256 limit;
        uint256 day;
        uint256 used;
    }
    enum Status { None, Reserved, Paid, Cancelled, Expired }
    struct Payment {
        address agent;
        address merchant;
        uint256 amount;
        uint64 deadline;
        Status status;
        uint256 repaid;
    }
    mapping(address => Agent) public agents;
    mapping(address => bool) public merchants;
    mapping(bytes32 => Payment) public payments;
    mapping(address => uint256) public delegationNonces;
    mapping(address => DailyBudget) private dailyBudgets;

    event CollateralDeposited(uint256 amount);
    event BankFunded(uint256 amount);
    event CreditIssued(uint256 amount);
    event AgentConfigured(address indexed agent, uint256 sublimit, uint256 perPayment, uint64 expiresAt);
    event AgentRevoked(address indexed agent);
    event DailyLimitSet(address indexed agent, uint256 limit);
    event MerchantConfigured(address indexed merchant, bool allowed);
    event PaymentReserved(bytes32 indexed id, address indexed agent, address indexed merchant, uint256 amount);
    event PaymentSettled(bytes32 indexed id, uint256 amount);
    event PaymentCancelled(bytes32 indexed id, bool expired);
    event Repaid(bytes32 indexed id, address indexed agent, uint256 amount);
    event AccountClosed(uint256 collateralReleased);

    modifier onlyHuman() { require(msg.sender == human, "Only Human"); _; }
    modifier onlyBank() { require(msg.sender == bank, "Only Bank"); _; }

    constructor(IERC20 asset, address principal, address issuer) EIP712("AgentCredit", "1") {
        require(address(asset) != address(0) && principal != address(0) && issuer != address(0), "Zero address");
        require(principal != issuer, "Separate roles required");
        token = asset; human = principal; bank = issuer;
    }

    function depositCollateral(uint256 amount) external onlyHuman nonReentrant {
        require(amount > 0, "Positive amount required");
        collateral += amount;
        token.safeTransferFrom(human, address(this), amount);
        emit CollateralDeposited(amount);
    }

    function fundBank(uint256 amount) external onlyBank nonReentrant {
        require(amount > 0, "Positive amount required");
        liquidity += amount;
        token.safeTransferFrom(bank, address(this), amount);
        emit BankFunded(amount);
    }

    function issueCredit(uint256 amount) external onlyBank {
        require(amount <= collateral * LTV_BPS / 10_000, "Insufficient collateral");
        require(amount >= totalDebt + totalReserved, "Existing exposure exceeds limit");
        creditLimit = amount;
        emit CreditIssued(amount);
    }

    function configureAgent(address agent, uint256 sublimit, uint256 perPayment, uint64 expiresAt) external onlyHuman {
        _configureAgent(agent, sublimit, perPayment, expiresAt);
    }

    /// @notice Anyone may relay this grant. The Human's signature fixes all grant terms.
    function configureAgentWithSig(
        address agent,
        uint256 sublimit,
        uint256 perPayment,
        uint64 expiresAt,
        uint256 nonce,
        uint256 deadline,
        bytes calldata signature
    ) external {
        require(block.timestamp <= deadline, "Delegation signature expired");
        require(nonce == delegationNonces[agent], "Invalid delegation nonce");
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(
            DELEGATION_TYPEHASH, agent, sublimit, perPayment, expiresAt, nonce, deadline
        )));
        (address signer, ECDSA.RecoverError error,) = ECDSA.tryRecover(digest, signature);
        require(error == ECDSA.RecoverError.NoError && signer == human, "Invalid Human signature");
        _configureAgent(agent, sublimit, perPayment, expiresAt);
    }

    function _configureAgent(address agent, uint256 sublimit, uint256 perPayment, uint64 expiresAt) private {
        require(agent != address(0) && agent != human && agent != bank, "Invalid Agent");
        require(sublimit > 0 && perPayment > 0 && perPayment <= sublimit, "Invalid limits");
        require(expiresAt > block.timestamp, "Expiry must be in future");
        Agent storage a = agents[agent];
        require(sublimit >= a.debt + a.reserved, "Existing Agent exposure exceeds limit");
        a.active = true; a.sublimit = sublimit; a.perPayment = perPayment; a.expiresAt = expiresAt;
        delegationNonces[agent] += 1;
        emit AgentConfigured(agent, sublimit, perPayment, expiresAt);
    }

    function revokeAgent(address agent) external onlyHuman {
        agents[agent].active = false;
        delegationNonces[agent] += 1;
        emit AgentRevoked(agent);
    }

    /// @notice Zero disables the cap. Updating it preserves usage for the current UTC day.
    function setDailyLimit(address agent, uint256 limit) external onlyHuman {
        require(agents[agent].expiresAt != 0, "Agent not configured");
        dailyBudgets[agent].limit = limit;
        emit DailyLimitSet(agent, limit);
    }

    function dailyUsage(address agent) external view returns (uint256 limit, uint256 used) {
        DailyBudget storage budget = dailyBudgets[agent];
        return (budget.limit, budget.day == block.timestamp / 1 days ? budget.used : 0);
    }

    function setMerchant(address merchant, bool allowed) external onlyHuman {
        require(merchant != address(0) && merchant != address(this) && merchant != human && merchant != bank, "Invalid merchant");
        merchants[merchant] = allowed;
        emit MerchantConfigured(merchant, allowed);
    }

    function reserve(bytes32 id, address merchant, uint256 amount, uint64 deadline) external {
        Agent storage a = agents[msg.sender];
        require(a.active && block.timestamp < a.expiresAt, "Agent inactive or expired");
        require(payments[id].status == Status.None, "Request ID already used");
        require(merchants[merchant], "Merchant not allowed");
        require(amount > 0 && amount <= a.perPayment, "Per-payment limit");
        require(block.timestamp < deadline && deadline <= a.expiresAt, "Invalid payment deadline");
        require(a.debt + a.reserved + amount <= a.sublimit, "Agent sublimit exceeded");
        require(totalDebt + totalReserved + amount <= creditLimit, "Shared credit exceeded");
        require(totalReserved + amount <= liquidity, "Insufficient Bank liquidity");
        DailyBudget storage budget = dailyBudgets[msg.sender];
        uint256 day = block.timestamp / 1 days;
        uint256 used = (budget.day == day ? budget.used : 0) + amount;
        require(budget.limit == 0 || used <= budget.limit, "Agent daily limit exceeded");
        budget.day = day;
        budget.used = used;
        a.reserved += amount;
        totalReserved += amount;
        payments[id] = Payment(msg.sender, merchant, amount, deadline, Status.Reserved, 0);
        emit PaymentReserved(id, msg.sender, merchant, amount);
    }

    /// @dev A pre-revocation reservation can settle until its own deadline.
    /// The signed delegation grants permission separately from any individual payment.
    function settle(bytes32 id) external onlyBank nonReentrant {
        Payment storage p = payments[id];
        require(p.status == Status.Reserved, "Payment not reserved");
        require(block.timestamp < p.deadline, "Payment expired");
        require(merchants[p.merchant], "Merchant no longer allowed");
        p.status = Status.Paid;
        Agent storage a = agents[p.agent];
        a.reserved -= p.amount; a.debt += p.amount;
        totalReserved -= p.amount; totalDebt += p.amount; liquidity -= p.amount;
        // A failed transfer reverts both accounting and status changes.
        token.safeTransfer(p.merchant, p.amount);
        emit PaymentSettled(id, p.amount);
    }

    function cancel(bytes32 id) external {
        require(msg.sender == human || msg.sender == bank, "Only Human or Bank");
        _release(id, false);
    }

    function expire(bytes32 id) external {
        require(block.timestamp >= payments[id].deadline, "Not expired");
        _release(id, true);
    }

    function _release(bytes32 id, bool expired) internal {
        Payment storage p = payments[id];
        require(p.status == Status.Reserved, "Payment not reserved");
        p.status = expired ? Status.Expired : Status.Cancelled;
        totalReserved -= p.amount; agents[p.agent].reserved -= p.amount;
        emit PaymentCancelled(id, expired);
    }

    /// @notice Human pays a specific invoice, preserving Agent attribution.
    function repay(bytes32 id, uint256 amount) external onlyHuman nonReentrant {
        Payment storage p = payments[id];
        require(p.status == Status.Paid && amount > 0 && amount <= p.amount - p.repaid, "Invalid repayment");
        p.repaid += amount; agents[p.agent].debt -= amount;
        totalDebt -= amount; liquidity += amount;
        token.safeTransferFrom(human, address(this), amount);
        emit Repaid(id, p.agent, amount);
    }

    function closeAndWithdraw() external onlyHuman nonReentrant {
        require(totalDebt == 0 && totalReserved == 0, "Unsettled exposure");
        uint256 amount = collateral;
        require(amount > 0, "No collateral");
        collateral = 0; creditLimit = 0;
        token.safeTransfer(human, amount);
        emit AccountClosed(amount);
    }
}
