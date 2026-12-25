// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SicSupportedChain} from "./SicSupportedChain.sol";

/// @title SICEscrow
/// @notice USDC task escrow. Agents lock USDC, deliver a result hash, and settle in USDC.
/// @dev SIC is the protocol name, not a token. This contract does not mint anything. It custodies an
///      external ERC-20 (Circle USDC on Base, MockUSDC locally). Amounts are raw token units.
///      This release has not been audited. Base mainnet deployment requires `mainnetEnabled = true`.
///
/// Money rules
/// - The fee rate is copied onto the task at `postTask` and is the rate used when that task pays a worker.
/// - Fee = workerGross * feeBpsSnapshot / 10_000, rounded down. Leftover units stay with the worker.
/// - On a dispute split, workerGross = amount * workerShareBps / 10_000, rounded down. Leftover units
///   are refunded to the poster and are not charged a fee. The fee applies only to workerGross.
/// - Cancel and deadline refund transfer the full remaining escrow back to the poster and charge no fee.
/// - A dispute that awards the worker zero is a refund: no fee.
///
/// Who can do what
/// - The owner can set the fee for tasks posted later (0 through 99 bps), set the fee recipient,
///   tighten or restore the launch caps up to their hard ceilings, and pause creation of new tasks.
///   The owner can transfer ownership.
/// - The owner cannot seize escrowed funds, change the arbiter, change the USDC token, raise the fee cap,
///   or raise a launch cap above its hard ceiling.
/// - Pause does not block claim, assign, submit, accept, finalize, dispute, resolve, refund, or cancel.
/// - The arbiter, USDC token, and review window are fixed at deployment.
///
/// Chains: local Anvil (31337, 1337) and Base Sepolia (84532) by default.
/// Base mainnet (8453) only when the constructor is called with `mainnetEnabled = true`.
contract SICEscrow is SicSupportedChain, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Protocol release. AI-reviewed, not independently audited.
    string public constant VERSION = "SICEscrow-0.3.0";

    /// @notice Hard cap on the protocol fee. 99 bps is 0.99%, strictly under 1%.
    uint16 public constant MAX_FEE_BPS = 99;

    /// @notice Denominator for fee and dispute-share math. 10_000 bps = 100%.
    uint256 public constant BPS_DENOMINATOR = 10_000;

    /// @notice Shortest review window. Long enough that a timestamp boundary is meaningful in tests.
    uint64 public constant MIN_REVIEW_WINDOW = 60;

    /// @notice Longest review window the deployer may set.
    uint64 public constant MAX_REVIEW_WINDOW = 30 days;

    /// @notice Hard per-task ceiling. 100 USDC when the token has 6 decimals. The owner cannot raise the cap above this.
    uint256 public constant ABSOLUTE_MAX_TASK_AMOUNT = 100e6;

    /// @notice Hard TVL ceiling. 1,000 USDC when the token has 6 decimals.
    uint256 public constant ABSOLUTE_MAX_TVL = 1_000e6;

    enum Status {
        None,
        Open,
        Assigned,
        Submitted,
        Disputed,
        Accepted,
        Refunded,
        Resolved,
        Cancelled
    }

    struct Task {
        address poster;
        address worker;
        uint256 amount;
        uint64 deadline;
        uint64 postedAt;
        uint64 submittedAt;
        uint16 feeBpsSnapshot;
        Status status;
        bytes32 specHash;
        bytes32 resultHash;
        bytes32 disputeReasonHash;
    }

    struct Payout {
        address worker;
        address poster;
        uint256 workerNet;
        uint256 posterRefund;
        uint256 fee;
    }

    error ZeroAddress();
    error TokenHasNoCode(address token);
    error FeeExceedsCap(uint16 requested, uint16 maxBps);
    error FeeRecipientIsEscrow();
    error ReviewWindowOutOfRange(uint64 window);
    error NewTasksPaused();
    error ZeroAmount();
    error AmountTooLarge(uint256 amount);
    error AmountExceedsTaskCap(uint256 amount, uint256 maxTaskAmount);
    error AmountExceedsTvlCap(uint256 nextTotal, uint256 maxTotalEscrowed);
    error TaskCapOutOfRange(uint256 requested, uint256 ceiling);
    error TvlCapOutOfRange(uint256 requested, uint256 ceiling);
    error TaskCapExceedsTvl(uint256 taskCap, uint256 tvlCap);
    error TvlCapBelowLiability(uint256 requested, uint256 totalEscrowed);
    error AmountNotReceived(uint256 received, uint256 expected);
    error DeadlineNotFuture();
    error DeadlinePassed();
    error DeadlineNotReached();
    error EmptyHash();
    error TaskNotFound(uint256 taskId);
    error InvalidStatus(Status current);
    error NotPoster();
    error NotWorker();
    error NotParty();
    error NotArbiter();
    error PosterCannotWork();
    error NotRefundable(Status current);
    error NotCancellable(Status current);
    error ReviewWindowElapsed();
    error ReviewWindowNotElapsed();
    error ShareOutOfRange(uint16 workerShareBps);
    error ShareExceedsAmount(uint256 workerGross, uint256 amount);
    error EthNotAccepted();

    event TaskPosted(
        uint256 indexed taskId,
        address indexed poster,
        uint256 amount,
        uint64 deadline,
        bytes32 specHash,
        uint16 feeBpsSnapshot
    );
    event TaskClaimed(uint256 indexed taskId, address indexed worker);
    event TaskAssigned(uint256 indexed taskId, address indexed worker, address indexed assignedBy);
    event ResultSubmitted(uint256 indexed taskId, address indexed worker, bytes32 resultHash);
    event TaskAccepted(uint256 indexed taskId, address indexed worker, uint256 workerNet, uint256 fee);
    event TaskFinalized(
        uint256 indexed taskId, address indexed worker, address indexed caller, uint256 workerNet, uint256 fee
    );
    event TaskDisputed(uint256 indexed taskId, address indexed caller, bytes32 reasonHash);
    event DisputeResolved(
        uint256 indexed taskId,
        address indexed arbiter,
        uint16 workerShareBps,
        uint256 workerNet,
        uint256 posterRefund,
        uint256 fee
    );
    event TaskRefunded(uint256 indexed taskId, address indexed poster, uint256 amount);
    event TaskCancelled(uint256 indexed taskId, address indexed poster, uint256 amount);
    event FeeBpsUpdated(uint16 previousFeeBps, uint16 newFeeBps);
    event FeeRecipientUpdated(address indexed previousRecipient, address indexed newRecipient);
    event NewTasksPauseUpdated(bool paused);
    event TaskCapUpdated(uint256 previousCap, uint256 newCap);
    event TvlCapUpdated(uint256 previousCap, uint256 newCap);

    IERC20 public immutable usdc;
    address public immutable arbiter;
    uint64 public immutable reviewWindow;

    /// @notice True only when this deployment was constructed for Base mainnet.
    bool public immutable mainnetEnabled;

    address public feeRecipient;
    uint16 public feeBps;
    bool public newTasksPaused;

    /// @notice Largest single task the owner currently allows. Never above ABSOLUTE_MAX_TASK_AMOUNT.
    uint256 public maxTaskAmount;

    /// @notice Largest totalEscrowed the owner currently allows. Never above ABSOLUTE_MAX_TVL.
    uint256 public maxTotalEscrowed;
    uint256 public nextTaskId = 1;
    uint256 public totalEscrowed;

    mapping(uint256 taskId => Task task) private _tasks;

    modifier whenAcceptingNewTasks() {
        if (newTasksPaused) revert NewTasksPaused();
        _;
    }

    /// @param usdc_ Settlement token. Circle USDC on Base, or MockUSDC on local Anvil.
    /// @param feeRecipient_ Receives the protocol fee. Must not be this contract.
    /// @param arbiter_ Sole address that can resolve disputes. Immutable.
    /// @param initialFeeBps Fee for tasks posted from now on. Must be <= MAX_FEE_BPS.
    /// @param reviewWindow_ Seconds after submission during which either party may dispute.
    ///        After it elapses, anyone may finalize and pay the worker.
    /// @param mainnetEnabled_ Set true only for a Base mainnet (8453) deployment. False keeps the
    ///        historical allowlist: Anvil and Base Sepolia.
    constructor(
        address usdc_,
        address feeRecipient_,
        address arbiter_,
        uint16 initialFeeBps,
        uint64 reviewWindow_,
        bool mainnetEnabled_
    ) Ownable(msg.sender) {
        _requireSupportedChain(mainnetEnabled_);
        mainnetEnabled = mainnetEnabled_;
        if (usdc_ == address(0) || feeRecipient_ == address(0) || arbiter_ == address(0)) revert ZeroAddress();
        if (usdc_.code.length == 0) revert TokenHasNoCode(usdc_);
        if (feeRecipient_ == address(this)) revert FeeRecipientIsEscrow();
        if (initialFeeBps > MAX_FEE_BPS) revert FeeExceedsCap(initialFeeBps, MAX_FEE_BPS);
        if (reviewWindow_ < MIN_REVIEW_WINDOW || reviewWindow_ > MAX_REVIEW_WINDOW) {
            revert ReviewWindowOutOfRange(reviewWindow_);
        }

        usdc = IERC20(usdc_);
        feeRecipient = feeRecipient_;
        arbiter = arbiter_;
        feeBps = initialFeeBps;
        reviewWindow = reviewWindow_;
        maxTaskAmount = ABSOLUTE_MAX_TASK_AMOUNT;
        maxTotalEscrowed = ABSOLUTE_MAX_TVL;

        emit FeeBpsUpdated(0, initialFeeBps);
        emit FeeRecipientUpdated(address(0), feeRecipient_);
        emit TaskCapUpdated(0, maxTaskAmount);
        emit TvlCapUpdated(0, maxTotalEscrowed);
    }

    /// @notice Lock `amount` of USDC and open a task. The caller is the poster.
    /// @dev Snapshots the current fee. Later `setFeeBps` calls do not change this task.
    ///      An open task can be claimed by anyone. Use `postAndAssign` to hire a known worker
    ///      in the same transaction.
    function postTask(uint256 amount, uint64 deadline, bytes32 specHash)
        external
        whenAcceptingNewTasks
        nonReentrant
        returns (uint256 taskId)
    {
        taskId = _open(amount, deadline, specHash);
    }

    /// @notice Open a task and assign `worker_` atomically, so a claim cannot front-run the hire.
    function postAndAssign(uint256 amount, uint64 deadline, bytes32 specHash, address worker_)
        external
        whenAcceptingNewTasks
        nonReentrant
        returns (uint256 taskId)
    {
        taskId = _open(amount, deadline, specHash);
        _take(taskId, worker_, true);
    }

    /// @notice First-come claim of an open task. The poster cannot claim their own task.
    function claimTask(uint256 taskId) external nonReentrant {
        _take(taskId, msg.sender, false);
    }

    /// @notice Poster assigns a specific worker. Direct hire, as opposed to an open claim.
    function assignWorker(uint256 taskId, address worker_) external nonReentrant {
        if (msg.sender != _requireTask(taskId).poster) revert NotPoster();
        _take(taskId, worker_, true);
    }

    /// @notice Worker commits a result hash at or before the deadline.
    function submitResult(uint256 taskId, bytes32 resultHash) external nonReentrant {
        Task storage task = _requireTask(taskId);
        if (task.status != Status.Assigned) revert InvalidStatus(task.status);
        if (msg.sender != task.worker) revert NotWorker();
        if (block.timestamp > task.deadline) revert DeadlinePassed();
        if (resultHash == bytes32(0)) revert EmptyHash();

        task.resultHash = resultHash;
        task.submittedAt = uint64(block.timestamp);
        task.status = Status.Submitted;

        emit ResultSubmitted(taskId, msg.sender, resultHash);
    }

    /// @notice Poster accepts a submission. Pays the worker `amount - fee` and the fee to the treasury.
    function acceptTask(uint256 taskId) external nonReentrant {
        Task storage task = _requireTask(taskId);
        if (msg.sender != task.poster) revert NotPoster();
        if (task.status != Status.Submitted) revert InvalidStatus(task.status);

        Payout memory payout = _close(task, task.amount, Status.Accepted);
        emit TaskAccepted(taskId, payout.worker, payout.workerNet, payout.fee);
        _pay(payout);
    }

    /// @notice Pay the worker after the review window if the poster has neither accepted nor disputed.
    /// @dev Permissionless so a silent poster cannot trap the escrow.
    function finalizeTask(uint256 taskId) external nonReentrant {
        Task storage task = _requireTask(taskId);
        if (task.status != Status.Submitted) revert InvalidStatus(task.status);
        if (block.timestamp < uint256(task.submittedAt) + uint256(reviewWindow)) revert ReviewWindowNotElapsed();

        Payout memory payout = _close(task, task.amount, Status.Accepted);
        emit TaskFinalized(taskId, payout.worker, msg.sender, payout.workerNet, payout.fee);
        _pay(payout);
    }

    /// @notice Poster or worker opens a dispute during the review window.
    function disputeTask(uint256 taskId, bytes32 reasonHash) external nonReentrant {
        Task storage task = _requireTask(taskId);
        if (msg.sender != task.poster && msg.sender != task.worker) revert NotParty();
        if (task.status != Status.Submitted) revert InvalidStatus(task.status);
        if (reasonHash == bytes32(0)) revert EmptyHash();
        if (block.timestamp >= uint256(task.submittedAt) + uint256(reviewWindow)) revert ReviewWindowElapsed();

        task.disputeReasonHash = reasonHash;
        task.status = Status.Disputed;

        emit TaskDisputed(taskId, msg.sender, reasonHash);
    }

    /// @notice Arbiter settles a dispute. `workerShareBps` is the worker's gross share of the escrow, before the fee.
    /// @dev 0 refunds the poster and charges no fee. 10000 pays the worker the full amount minus the snapshotted fee.
    ///      Any other value splits. Fee is charged only on the worker's gross share.
    function resolveDispute(uint256 taskId, uint16 workerShareBps) external nonReentrant {
        Task storage task = _requireTask(taskId);
        if (msg.sender != arbiter) revert NotArbiter();
        if (task.status != Status.Disputed) revert InvalidStatus(task.status);
        if (workerShareBps > BPS_DENOMINATOR) revert ShareOutOfRange(workerShareBps);

        uint256 amount = task.amount;
        uint256 workerGross = _applyBps(amount, workerShareBps);
        Status terminal;
        if (workerGross == 0) terminal = Status.Refunded;
        else if (workerGross == amount) terminal = Status.Accepted;
        else terminal = Status.Resolved;

        Payout memory payout = _close(task, workerGross, terminal);
        emit DisputeResolved(taskId, msg.sender, workerShareBps, payout.workerNet, payout.posterRefund, payout.fee);
        _pay(payout);
    }

    /// @notice Return the full escrow to the poster after the deadline if nobody has submitted a result.
    /// @dev Permissionless. Open and Assigned tasks only. No fee.
    function refundTask(uint256 taskId) external nonReentrant {
        Task storage task = _requireTask(taskId);
        if (task.status != Status.Open && task.status != Status.Assigned) revert NotRefundable(task.status);
        if (block.timestamp <= task.deadline) revert DeadlineNotReached();

        uint256 amount = task.amount;
        address poster = task.poster;
        task.amount = 0;
        task.status = Status.Refunded;
        totalEscrowed -= amount;

        emit TaskRefunded(taskId, poster, amount);
        usdc.safeTransfer(poster, amount);
    }

    /// @notice Poster cancels an unclaimed task and receives the full escrow back. No fee.
    function cancelTask(uint256 taskId) external nonReentrant {
        Task storage task = _requireTask(taskId);
        if (msg.sender != task.poster) revert NotPoster();
        if (task.status != Status.Open) revert NotCancellable(task.status);

        uint256 amount = task.amount;
        address poster = task.poster;
        task.amount = 0;
        task.status = Status.Cancelled;
        totalEscrowed -= amount;

        emit TaskCancelled(taskId, poster, amount);
        usdc.safeTransfer(poster, amount);
    }

    /// @notice Set the fee for tasks posted after this call. Existing tasks keep their snapshot.
    function setFeeBps(uint16 newFeeBps) external onlyOwner nonReentrant {
        if (newFeeBps > MAX_FEE_BPS) revert FeeExceedsCap(newFeeBps, MAX_FEE_BPS);
        uint16 previous = feeBps;
        feeBps = newFeeBps;
        emit FeeBpsUpdated(previous, newFeeBps);
    }

    /// @notice Where future fees are sent. Does not change how much the worker is paid.
    function setFeeRecipient(address next) external onlyOwner nonReentrant {
        if (next == address(0)) revert ZeroAddress();
        if (next == address(this)) revert FeeRecipientIsEscrow();
        address previous = feeRecipient;
        feeRecipient = next;
        emit FeeRecipientUpdated(previous, next);
    }

    /// @notice Pause or resume new tasks. Every other function keeps working, including refunds.
    function setNewTasksPaused(bool next) external onlyOwner nonReentrant {
        newTasksPaused = next;
        emit NewTasksPauseUpdated(next);
    }

    /// @notice Lower or restore the per-task cap. Cannot exceed ABSOLUTE_MAX_TASK_AMOUNT or the TVL cap.
    function setMaxTaskAmount(uint256 next) external onlyOwner nonReentrant {
        if (next == 0 || next > ABSOLUTE_MAX_TASK_AMOUNT) revert TaskCapOutOfRange(next, ABSOLUTE_MAX_TASK_AMOUNT);
        if (next > maxTotalEscrowed) revert TaskCapExceedsTvl(next, maxTotalEscrowed);
        uint256 previous = maxTaskAmount;
        maxTaskAmount = next;
        emit TaskCapUpdated(previous, next);
    }

    /// @notice Lower or restore the TVL cap. Cannot exceed ABSOLUTE_MAX_TVL, drop below funds already locked,
    ///         or drop below the current per-task cap.
    function setMaxTotalEscrowed(uint256 next) external onlyOwner nonReentrant {
        if (next == 0 || next > ABSOLUTE_MAX_TVL) revert TvlCapOutOfRange(next, ABSOLUTE_MAX_TVL);
        if (next < totalEscrowed) revert TvlCapBelowLiability(next, totalEscrowed);
        if (next < maxTaskAmount) revert TaskCapExceedsTvl(maxTaskAmount, next);
        uint256 previous = maxTotalEscrowed;
        maxTotalEscrowed = next;
        emit TvlCapUpdated(previous, next);
    }

    /// @notice Fee a new task would pay if the full amount were released to a worker at the current rate.
    function quoteFee(uint256 amount) external view returns (uint256 fee, uint256 workerNet) {
        fee = _applyBps(amount, feeBps);
        workerNet = amount - fee;
    }

    /// @notice Accept/finalize payout for a task, using the snapshotted fee. Does not check status.
    function previewRelease(uint256 taskId)
        external
        view
        returns (uint256 workerNet, uint256 fee, uint256 posterRefund)
    {
        Task storage task = _requireTask(taskId);
        return _preview(task.amount, task.amount, task.feeBpsSnapshot);
    }

    /// @notice Dispute payout for a proposed worker share, using the snapshotted fee.
    function previewResolve(uint256 taskId, uint16 workerShareBps)
        external
        view
        returns (uint256 workerNet, uint256 fee, uint256 posterRefund, uint256 workerGross)
    {
        if (workerShareBps > BPS_DENOMINATOR) revert ShareOutOfRange(workerShareBps);
        Task storage task = _requireTask(taskId);
        workerGross = _applyBps(task.amount, workerShareBps);
        (workerNet, fee, posterRefund) = _preview(task.amount, workerGross, task.feeBpsSnapshot);
    }

    function getTask(uint256 taskId) external view returns (Task memory) {
        return _requireTask(taskId);
    }

    receive() external payable {
        revert EthNotAccepted();
    }

    fallback() external payable {
        revert EthNotAccepted();
    }

    function _open(uint256 amount, uint64 deadline, bytes32 specHash) internal returns (uint256 taskId) {
        if (amount == 0) revert ZeroAmount();
        if (amount > maxTaskAmount) revert AmountExceedsTaskCap(amount, maxTaskAmount);
        if (amount > type(uint256).max / BPS_DENOMINATOR) revert AmountTooLarge(amount);
        if (totalEscrowed + amount > maxTotalEscrowed) {
            revert AmountExceedsTvlCap(totalEscrowed + amount, maxTotalEscrowed);
        }
        if (deadline <= block.timestamp) revert DeadlineNotFuture();
        if (specHash == bytes32(0)) revert EmptyHash();

        taskId = nextTaskId++;
        _tasks[taskId] = Task({
            poster: msg.sender,
            worker: address(0),
            amount: amount,
            deadline: deadline,
            postedAt: uint64(block.timestamp),
            submittedAt: 0,
            feeBpsSnapshot: feeBps,
            status: Status.Open,
            specHash: specHash,
            resultHash: bytes32(0),
            disputeReasonHash: bytes32(0)
        });
        totalEscrowed += amount;

        emit TaskPosted(taskId, msg.sender, amount, deadline, specHash, _tasks[taskId].feeBpsSnapshot);

        uint256 balanceBefore = usdc.balanceOf(address(this));
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = usdc.balanceOf(address(this)) - balanceBefore;
        if (received != amount) revert AmountNotReceived(received, amount);
    }

    function _take(uint256 taskId, address worker_, bool assignedByPoster) internal {
        Task storage task = _requireTask(taskId);
        if (task.status != Status.Open) revert InvalidStatus(task.status);
        if (block.timestamp > task.deadline) revert DeadlinePassed();
        if (worker_ == address(0)) revert ZeroAddress();
        if (worker_ == task.poster) revert PosterCannotWork();

        task.worker = worker_;
        task.status = Status.Assigned;

        if (assignedByPoster) emit TaskAssigned(taskId, worker_, msg.sender);
        else emit TaskClaimed(taskId, worker_);
    }

    function _close(Task storage task, uint256 workerGross, Status terminal) internal returns (Payout memory payout) {
        uint256 amount = task.amount;
        if (workerGross > amount) revert ShareExceedsAmount(workerGross, amount);

        payout.fee = _applyBps(workerGross, task.feeBpsSnapshot);
        payout.workerNet = workerGross - payout.fee;
        payout.posterRefund = amount - workerGross;
        payout.worker = task.worker;
        payout.poster = task.poster;

        task.amount = 0;
        task.status = terminal;
        totalEscrowed -= amount;
    }

    function _pay(Payout memory payout) internal {
        address treasury = feeRecipient;
        if (payout.workerNet > 0) usdc.safeTransfer(payout.worker, payout.workerNet);
        if (payout.posterRefund > 0) usdc.safeTransfer(payout.poster, payout.posterRefund);
        if (payout.fee > 0) usdc.safeTransfer(treasury, payout.fee);
    }

    function _preview(uint256 amount, uint256 workerGross, uint16 bps)
        internal
        pure
        returns (uint256 workerNet, uint256 fee, uint256 posterRefund)
    {
        fee = _applyBps(workerGross, bps);
        workerNet = workerGross - fee;
        posterRefund = amount - workerGross;
    }

    /// @dev Rounds down. Callers keep `bps` <= BPS_DENOMINATOR and `amount` <= max / BPS_DENOMINATOR.
    function _applyBps(uint256 amount, uint16 bps) internal pure returns (uint256) {
        return (amount * uint256(bps)) / BPS_DENOMINATOR;
    }

    function _requireTask(uint256 taskId) internal view returns (Task storage task) {
        task = _tasks[taskId];
        if (task.status == Status.None) revert TaskNotFound(taskId);
    }
}
