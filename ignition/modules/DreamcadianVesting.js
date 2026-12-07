// Vesting for the DCDN pre-mine (see docs/ALLOCATION.md, all terms PROPOSED — owner must approve).
//
// Deploys DreamcadianVestingFactory (owned by the deployer during setup), creates one
// cliff+linear DreamcadianVestingWallet per bucket, then hands the factory to `finalOwner`
// (the Safe or the timelock) so only governance can add per-person grants later.
//
// Funding is NOT done here: the pre-mine sits in the treasury Safe, which Ignition cannot sign
// for. After this module (and the DCDN limit exclusions in DreamcadianSecured.js) the Safe sends
// plain DCDN transfers to the wallet addresses; scripts/vesting-funding-batch.js produces the
// Safe Transaction Builder batch for that.
//
// Default durations are the PROPOSED terms from docs/ALLOCATION.md (1 "month" = 365/12 days).
const { buildModule } = require("@nomicfoundation/hardhat-ignition/modules");

const DAY = 24 * 60 * 60;
const MONTH = Math.floor((365 * DAY) / 12);

module.exports = buildModule("DreamcadianVesting", (m) => {
  const finalOwner = m.getParameter("finalOwner");
  const vestingStart = m.getParameter("vestingStart"); // unix seconds — BLOCKED ON OWNER (TGE date)

  const treasuryBeneficiary = m.getParameter("treasuryBeneficiary");
  const teamBeneficiary = m.getParameter("teamBeneficiary");
  const advisorsBeneficiary = m.getParameter("advisorsBeneficiary");

  // PROPOSED — owner must approve
  const treasuryDuration = m.getParameter("treasuryDuration", 24 * MONTH);
  const treasuryCliff = m.getParameter("treasuryCliff", 0);
  const teamDuration = m.getParameter("teamDuration", 48 * MONTH);
  const teamCliff = m.getParameter("teamCliff", 12 * MONTH);
  const advisorsDuration = m.getParameter("advisorsDuration", 24 * MONTH);
  const advisorsCliff = m.getParameter("advisorsCliff", 6 * MONTH);

  const deployer = m.getAccount(0);
  const factory = m.contract("DreamcadianVestingFactory", [deployer]);

  const grants = [
    ["treasury", treasuryBeneficiary, treasuryDuration, treasuryCliff],
    ["team", teamBeneficiary, teamDuration, teamCliff],
    ["advisors", advisorsBeneficiary, advisorsDuration, advisorsCliff],
  ];

  const wallets = {};
  const creations = [];
  for (const [label, beneficiary, duration, cliff] of grants) {
    const call = m.call(factory, "createVestingWallet", [beneficiary, vestingStart, duration, cliff, label], {
      id: `create_${label}`,
    });
    creations.push(call);
    const addr = m.readEventArgument(call, "VestingWalletCreated", "wallet", { id: `read_${label}` });
    wallets[`${label}Vesting`] = m.contractAt("DreamcadianVestingWallet", addr, { id: `${label}Vesting` });
  }

  m.call(factory, "transferOwnership", [finalOwner], { id: "factory_handoff", after: creations });

  return { vestingFactory: factory, ...wallets };
});
