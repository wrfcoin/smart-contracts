// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IOracleExportBundle} from "../interfaces/IOracleExportBundle.sol";

/// @dev Test double. Checks no signature or proof; consumes each station and time once.
contract MockOracleExportBundle is IOracleExportBundle {
    mapping(bytes32 => bool) public consumed;
    mapping(bytes32 => bool) public rejected;

    function setRejected(bytes32 stationId, bool value) external {
        rejected[stationId] = value;
    }

    function verifyAndConsume(ExportedReading calldata reading, bytes[] calldata)
        external
        returns (bool, int64)
    {
        bytes32 key = keccak256(abi.encode(reading.stationId, reading.obsUtc));
        if (rejected[reading.stationId] || consumed[key]) return (false, 0);
        consumed[key] = true;
        return (true, reading.valueScaled100);
    }
}

/// @dev Beneficiary that refuses payment.
contract RejectingBeneficiary {
    receive() external payable {
        revert("no");
    }
}
