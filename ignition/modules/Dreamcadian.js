// Phase-1 launch module: Dreamcadian (DCDN) — contract DreamCoin.sol — launches FIRST, alone.
// Deploys the token, optionally authorises the mining minter, then hands ownership to the multisig.
//
//   npx hardhat ignition deploy ignition/modules/Dreamcadian.js \
//     --network baseSepolia --parameters ignition/parameters/baseSepolia.json --verify
//
// Constructor: DreamCoin(devFund, treasury). 10% pre-mine goes to `treasury`; the rest only via
// mine() by authorised minters (capped at MAX_SUPPLY incl. pendingLockedRewards — FIX DC-01).
// NOTE: contract is OZ Ownable (1-step). A typo in `finalOwner` is unrecoverable — triple-check it.
const { buildModule } = require("@nomicfoundation/hardhat-ignition/modules");

module.exports = buildModule("Dreamcadian", (m) => {
  const devFund = m.getParameter("devFund");
  const treasury = m.getParameter("treasury");
  const minter = m.getParameter("minter");          // mining/participation contract (or ops EOA on testnet)
  const finalOwner = m.getParameter("finalOwner");  // Gnosis Safe (3-of-5) — NOT an EOA on mainnet

  const dreamcadian = m.contract("DreamCoin", [devFund, treasury]);

  const addMinter = m.call(dreamcadian, "addMinter", [minter], { id: "addMinter" });
  // Ownership handoff is always the LAST step.
  m.call(dreamcadian, "transferOwnership", [finalOwner], { id: "handoff", after: [addMinter] });

  return { dreamcadian };
});
