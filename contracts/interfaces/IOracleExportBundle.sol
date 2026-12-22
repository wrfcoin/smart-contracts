// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/**
 * @title IOracleExportBundle
 * @notice Proposed interface for checking a WRFCoin weather reading on another chain.
 * @dev Design only: no verifier implements it yet. EVM signatures are classical
 *      secp256k1 and are not post-quantum.
 */
interface IOracleExportBundle {
    struct ExportedReading {
        string sourceChainId;   // Must equal "111" for WRFCoin mainnet (reject "888")
        uint64 height;          // BFT-finalized source block height
        bytes32 stateRoot;      // Finalized state root at `height`
        bytes32 stationId;      // Canonical physical station identifier
        bytes32 measurementType;// e.g. keccak256("wind_gust_cm_s")
        bytes32 stationKey;     // Canonical key ("obs:<station_id>:<ts_utc>")
        int64 valueScaled100;   // Integer value scaled x100 (e.g. wind cm/s or temp C x100)
        uint64 obsUtc;          // Observation UTC timestamp (seconds)
        bytes32[] merkleProof;  // Sorted-pair SHA-256 proof into `stateRoot`
    }

    /**
     * @notice Verify chain identity, freshness, replay protection, BFT quorum
     *         signatures, and Merkle inclusion proof. Marks the bundle consumed.
     */
    function verifyAndConsume(
        ExportedReading calldata reading,
        bytes[] calldata quorumSignatures
    ) external returns (bool valid, int64 valueScaled100);
}
