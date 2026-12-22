// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IOracleExportBundle} from "../interfaces/IOracleExportBundle.sol";

/// @dev Test double. Checks no signature or proof.
contract MockOracleExportBundle is IOracleExportBundle {
    mapping(bytes32 => bool) public rejected;

    function setRejected(bytes32 stationId, bool value) external {
        rejected[stationId] = value;
    }

    function verify(ExportedReading calldata reading, bytes[] calldata)
        external
        view
        returns (bool, int64)
    {
        if (rejected[reading.stationId]) return (false, 0);
        return (true, reading.valueScaled100);
    }
}

/// @dev Beneficiary that refuses payment.
contract RejectingBeneficiary {
    receive() external payable {
        revert("no");
    }
}
