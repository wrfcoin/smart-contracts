// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IOracleExportBundle} from "./interfaces/IOracleExportBundle.sol";

/**
 * @title QuorumParametricWeatherInsurance
 * @notice Experimental reference: one sponsor-funded weather policy that pays when the median of
 *         three or more named stations reaches a threshold.
 * @dev Unaudited and not deployed; chain 888 runs no Solidity. No verifier implementing
 *      `IOracleExportBundle` exists in this repository, only a test mock.
 *      Binds the insured measurement type, observation interval, eligible physical
 *      station allowlist, odd-count median quorum (>= 3 distinct stations),
 *      mainnet ("111") origin, and sponsor collateral recovery after expiry.
 *
 *      Limit: every named station must report. If one stays silent, the policy cannot
 *      settle: the beneficiary gets nothing and the sponsor recovers the collateral
 *      after expiry, even if the other stations reached the threshold.
 */
contract QuorumParametricWeatherInsurance is ReentrancyGuard {
    string public constant MAINNET_CHAIN_ID = "111";
    uint256 public constant MIN_STATIONS = 3;
    uint256 public constant MAX_STATIONS = 15; // odd upper bound

    IOracleExportBundle public immutable oracle;
    address public immutable sponsor;
    address public immutable beneficiary;
    bytes32 public immutable measurementType;
    int64 public immutable thresholdScaled100;
    uint256 public immutable requiredStationCount;
    uint64 public immutable windowStartUtc;
    uint64 public immutable windowEndUtc;
    uint64 public immutable targetBucketUtc;
    uint64 public immutable disputeUnlockTime;
    uint64 public immutable expiryTime;
    uint64 public immutable maxAgeSecs;
    uint64 public immutable maxBucketSpanSecs;
    uint256 public immutable payoutAmount;

    mapping(bytes32 => bool) public allowedStations;
    bool public settled;
    bool public refunded;
    int64 public settledMedian;

    error AlreadySettled();
    error AlreadyRefunded();
    error PolicyActive();
    error PolicyTerminal();
    error DisputeWindowOpen();
    error PolicyExpired();
    error PolicyNotExpired();
    error InvalidStationCount();
    error WrongSourceChain();
    error WrongMeasurementType();
    error UnauthorizedStation();
    error DuplicateStationId();
    error OutsideCoverageWindow();
    error MismatchedObservationBucket();
    error StaleObservation();
    error InvalidOracleProof();
    error BelowThreshold(int64 median);
    error InsufficientEscrow();
    error NoSurplus();
    error TransferFailed();

    event Settled(int64 medianValue, uint256 payout);
    event Refunded(address indexed sponsor, uint256 amount);
    event SurplusWithdrawn(address indexed sponsor, uint256 amount);

    constructor(
        IOracleExportBundle oracle_,
        address sponsor_,
        address beneficiary_,
        bytes32 measurementType_,
        bytes32[] memory eligibleStations_,
        int64 thresholdScaled100_,
        uint64 windowStartUtc_,
        uint64 windowEndUtc_,
        uint64 targetBucketUtc_,
        uint64 disputeUnlockTime_,
        uint64 expiryTime_,
        uint64 maxAgeSecs_,
        uint64 maxBucketSpanSecs_,
        uint256 payoutAmount_
    ) payable {
        require(address(oracle_) != address(0), "oracle=0");
        require(sponsor_ != address(0), "sponsor=0");
        require(beneficiary_ != address(0), "beneficiary=0");
        uint256 len = eligibleStations_.length;
        require(len >= MIN_STATIONS && len <= MAX_STATIONS && (len % 2) == 1, "odd stations 3..15");
        require(windowEndUtc_ > windowStartUtc_, "bad window");
        uint64 windowSpan = windowEndUtc_ - windowStartUtc_;
        require(targetBucketUtc_ >= windowStartUtc_ && targetBucketUtc_ <= windowEndUtc_, "bad targetBucket");
        require(maxBucketSpanSecs_ <= windowSpan, "bad bucketSpan");
        // Delayed-verification policy: freshness is measured relative to windowEndUtc
        // so valid observations remain settleable after disputeUnlockTime.
        // Require the target bucket itself to satisfy freshness so settlement is feasible.
        require(maxAgeSecs_ > 0 && maxAgeSecs_ >= maxBucketSpanSecs_, "maxAge<bucketSpan");
        require(windowEndUtc_ - targetBucketUtc_ <= maxAgeSecs_, "targetBucket stale");
        require(disputeUnlockTime_ >= windowEndUtc_, "unlock<windowEnd");
        require(expiryTime_ > disputeUnlockTime_, "bad expiry");
        require(payoutAmount_ > 0, "payout=0");
        require(msg.value >= payoutAmount_, "escrow<payout");
        oracle = oracle_;
        sponsor = sponsor_;
        beneficiary = beneficiary_;
        measurementType = measurementType_;
        thresholdScaled100 = thresholdScaled100_;
        requiredStationCount = len;
        windowStartUtc = windowStartUtc_;
        windowEndUtc = windowEndUtc_;
        targetBucketUtc = targetBucketUtc_;
        disputeUnlockTime = disputeUnlockTime_;
        expiryTime = expiryTime_;
        maxAgeSecs = maxAgeSecs_;
        maxBucketSpanSecs = maxBucketSpanSecs_;
        payoutAmount = payoutAmount_;
        for (uint256 i = 0; i < len; i++) {
            bytes32 sid = eligibleStations_[i];
            require(!allowedStations[sid], "duplicate eligible station");
            allowedStations[sid] = true;
        }
    }

    receive() external payable {
        if (settled || refunded) revert PolicyTerminal();
    }

    function settle(
        IOracleExportBundle.ExportedReading[] calldata readings,
        bytes[][] calldata quorumSignatures
    ) external nonReentrant returns (int64 medianValue) {
        if (settled) revert AlreadySettled();
        if (refunded) revert AlreadyRefunded();
        if (block.timestamp < disputeUnlockTime) revert DisputeWindowOpen();
        if (block.timestamp > expiryTime) revert PolicyExpired();
        uint256 n = readings.length;
        // Require the FULL predetermined odd insured population (no selective subset sampling).
        if (n != requiredStationCount || quorumSignatures.length != n) {
            revert InvalidStationCount();
        }
        if (address(this).balance < payoutAmount) revert InsufficientEscrow();

        int64[] memory vals = new int64[](n);
        bytes32 expectedChain = keccak256(bytes(MAINNET_CHAIN_ID));
        uint64 minTs = type(uint64).max;
        uint64 maxTs = 0;

        for (uint256 i = 0; i < n; i++) {
            IOracleExportBundle.ExportedReading calldata r = readings[i];
            if (keccak256(bytes(r.sourceChainId)) != expectedChain) revert WrongSourceChain();
            if (r.measurementType != measurementType) revert WrongMeasurementType();
            if (!allowedStations[r.stationId]) revert UnauthorizedStation();
            if (r.obsUtc < windowStartUtc || r.obsUtc > windowEndUtc) revert OutsideCoverageWindow();
            // Delayed-verification freshness evaluated against insured windowEndUtc.
            if (windowEndUtc - r.obsUtc > maxAgeSecs) {
                revert StaleObservation();
            }
            // Bind every reading to the single canonical targetBucketUtc so multiple
            // qualifying buckets cannot be cherry-picked.
            uint64 bucketDelta = r.obsUtc >= targetBucketUtc
                ? r.obsUtc - targetBucketUtc
                : targetBucketUtc - r.obsUtc;
            if (bucketDelta > maxBucketSpanSecs) revert MismatchedObservationBucket();
            if (r.obsUtc < minTs) minTs = r.obsUtc;
            if (r.obsUtc > maxTs) maxTs = r.obsUtc;
            for (uint256 j = 0; j < i; j++) {
                if (readings[j].stationId == r.stationId) revert DuplicateStationId();
            }
            (bool ok, int64 val) = oracle.verify(r, quorumSignatures[i]);
            if (!ok) revert InvalidOracleProof();
            vals[i] = val;
        }
        if (maxTs - minTs > maxBucketSpanSecs) revert MismatchedObservationBucket();

        // Insertion sort for exact deterministic median (odd n <= 15).
        for (uint256 i = 1; i < n; i++) {
            int64 key = vals[i];
            uint256 j = i;
            while (j > 0 && vals[j - 1] > key) {
                vals[j] = vals[j - 1];
                j--;
            }
            vals[j] = key;
        }

        medianValue = vals[n / 2];
        if (medianValue < thresholdScaled100) revert BelowThreshold(medianValue);

        settled = true;
        settledMedian = medianValue;

        (bool sent, ) = beneficiary.call{value: payoutAmount}("");
        if (!sent) revert TransferFailed();

        emit Settled(medianValue, payoutAmount);
    }

    /// Reclaim unused collateral once the policy has expired unsettled.
    function refundAfterExpiry() external nonReentrant {
        if (settled) revert AlreadySettled();
        if (refunded) revert AlreadyRefunded();
        if (block.timestamp <= expiryTime) revert PolicyNotExpired();
        refunded = true;
        uint256 bal = address(this).balance;
        (bool sent, ) = sponsor.call{value: bal}("");
        if (!sent) revert TransferFailed();
        emit Refunded(sponsor, bal);
    }

    /// Recover any excess collateral remaining after settlement.
    function withdrawSurplus() external nonReentrant {
        if (!settled) revert PolicyActive();
        uint256 bal = address(this).balance;
        if (bal == 0) revert NoSurplus();
        (bool sent, ) = sponsor.call{value: bal}("");
        if (!sent) revert TransferFailed();
        emit SurplusWithdrawn(sponsor, bal);
    }
}
