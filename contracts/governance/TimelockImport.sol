// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Import-only shim: makes Hardhat compile OpenZeppelin's audited TimelockController and emit an
// artifact for it, so Ignition (ignition/modules/DreamcadianTimelock.js) and tests can deploy it
// unmodified. No code of our own lives here, on purpose.
// solhint-disable-next-line no-unused-import
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
