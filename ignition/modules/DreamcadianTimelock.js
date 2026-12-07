// OpenZeppelin TimelockController that will own DCDN (and later the rest of the economy).
//
//   proposers = [safe]  -> PROPOSER_ROLE + CANCELLER_ROLE (OZ grants both to proposers)
//   executors = [safe]  -> EXECUTOR_ROLE (set to [0x000…0] to let anyone execute after the delay)
//   admin     = 0x0     -> no external admin; role changes must themselves go through the timelock
//
// minDelay defaults to 48h (172800 s). `safe` MUST be the production Gnosis Safe (3-of-5).
// The placeholder below is deliberately an obviously-fake address: BLOCKED ON OWNER.
const { buildModule } = require("@nomicfoundation/hardhat-ignition/modules");

const PLACEHOLDER_SAFE = "0x000000000000000000000000000000000000dEaD";
const DEFAULT_MIN_DELAY = 48 * 60 * 60;

module.exports = buildModule("DreamcadianTimelock", (m) => {
  const minDelay = m.getParameter("minDelay", DEFAULT_MIN_DELAY);
  const safe = m.getParameter("safe", PLACEHOLDER_SAFE);

  const timelock = m.contract("TimelockController", [minDelay, [safe], [safe], "0x0000000000000000000000000000000000000000"]);

  return { timelock };
});
