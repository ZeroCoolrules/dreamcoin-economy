// Fresh DCDN launch with the production admin model (use for mainnet and any Sepolia REDEPLOY).
// The original testnet module (Dreamcadian.js) is left untouched because the Base Sepolia journal
// in ignition/deployments/chain-84532/ reconciles against it.
//
// Order (everything privileged happens while the deployer is still the DCDN owner, handoff is LAST):
//   1. DreamCoin(devFund, treasury)              -> 2.1M pre-mine minted to `treasury` (the Safe)
//   2. addMinter(minter)
//   3. Vesting factory + bucket wallets          (DreamcadianVesting module; factory -> Safe)
//   4. setExcludedFromLimits(wallet, true)       for each vesting wallet (grants exceed 210k cap)
//   5. setExcludedFromLimits(deployer, false)    remove the constructor's deployer exemption
//   6. TimelockController(minDelay, [safe], [safe], 0x0)   (DreamcadianTimelock module)
//   7. transferOwnership(timelock)               -> Ownable2Step: timelock is PENDING owner
//
// AFTER this module (cannot be automated by Ignition on a live network):
//   a. Safe schedules  timelock.schedule(dcdn, 0, acceptOwnership(), 0, salt, minDelay)
//   b. wait minDelay (48h), Safe executes -> timelock becomes DCDN owner
//   c. Safe funds the vesting wallets from the treasury (scripts/vesting-funding-batch.js)
// Until (b), the deployer is still the owner: keep the deployer key offline and watch for calls.
//
//   npx hardhat ignition deploy ignition/modules/DreamcadianSecured.js --parameters ignition/parameters/local.json
const { buildModule } = require("@nomicfoundation/hardhat-ignition/modules");
const VestingModule = require("./DreamcadianVesting");
const TimelockModule = require("./DreamcadianTimelock");

module.exports = buildModule("DreamcadianSecured", (m) => {
  const devFund = m.getParameter("devFund");
  const treasury = m.getParameter("treasury");
  const minter = m.getParameter("minter");
  const deployer = m.getAccount(0);

  const dreamcadian = m.contract("DreamCoin", [devFund, treasury]);
  const addMinter = m.call(dreamcadian, "addMinter", [minter], { id: "addMinter" });

  const { vestingFactory, treasuryVesting, teamVesting, advisorsVesting } = m.useModule(VestingModule);
  const { timelock } = m.useModule(TimelockModule);

  const wiring = [addMinter];
  for (const [name, wallet] of Object.entries({ treasuryVesting, teamVesting, advisorsVesting })) {
    wiring.push(m.call(dreamcadian, "setExcludedFromLimits", [wallet, true], { id: `exclude_${name}` }));
  }
  wiring.push(
    m.call(dreamcadian, "setExcludedFromLimits", [deployer, false], { id: "unexclude_deployer" })
  );

  m.call(dreamcadian, "transferOwnership", [timelock], { id: "handoff_to_timelock", after: wiring });

  return { dreamcadian, timelock, vestingFactory, treasuryVesting, teamVesting, advisorsVesting };
});
