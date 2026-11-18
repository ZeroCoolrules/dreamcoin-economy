// Phase-2+ module: the rest of the economy, built on the already-deployed Dreamcadian module.
// Only deploy AFTER Dreamcadian has live holders (see GO-LIVE-RUNBOOK Phase 0).
//
// Deliberately NOT automated here (chain-specific, must be done by the Safe after review):
//   - Custovyn (GuardCoin): addCollateralAsset(token, weight, chainlinkFeed), addOracle(), setOracleThreshold(),
//     and treasury.approve(custovyn, bondingAllocation)  <- REQUIRED for bond() since FIX GC-08
//   - StakingVault: addRewardToken(token, ratePerSecond) + depositRewards() funding
//   - Router: createPool()/addLiquidity() — initial price is a business decision
const { buildModule } = require("@nomicfoundation/hardhat-ignition/modules");
const DreamcadianModule = require("./Dreamcadian");

module.exports = buildModule("FullEconomy", (m) => {
  const { dreamcadian } = m.useModule(DreamcadianModule);

  const treasury = m.getParameter("treasury");
  const airdropDistributor = m.getParameter("airdropDistributor");
  const merchantPool = m.getParameter("merchantPool");
  const earningContract = m.getParameter("earningContract");
  const oracle = m.getParameter("oracle");
  const finalOwner = m.getParameter("finalOwner");

  const cherubyn = m.contract("CupidCoin", [treasury, airdropDistributor]);
  const scintrel = m.contract("SparkCoin", [treasury, merchantPool]);
  const smeltara = m.contract("ForgeCoin", [treasury, earningContract]);
  const custovyn = m.contract("GuardCoin", [treasury, oracle]);
  const vault = m.contract("StakingVault", [treasury]);
  const router = m.contract("TokenEconomyRouter", [treasury]);

  // Wiring
  const w1 = m.call(smeltara, "setDreamToken", [dreamcadian], { id: "smeltara_setDreamToken" });
  const w2 = m.call(vault, "addPool", [dreamcadian, 100], { id: "vault_addPool_dreamcadian" });
  const tokens = { dreamcadian, cherubyn, scintrel, smeltara, custovyn };
  const wires = [w1, w2];
  for (const [name, t] of Object.entries(tokens)) {
    wires.push(m.call(router, "addSupportedToken", [t], { id: `router_support_${name}` }));
  }

  // Ownership handoff last (Dreamcadian's own handoff happens inside its module).
  for (const [name, c] of Object.entries({ cherubyn, scintrel, smeltara, custovyn, vault, router })) {
    m.call(c, "transferOwnership", [finalOwner], { id: `handoff_${name}`, after: wires });
  }

  return { dreamcadian, cherubyn, scintrel, smeltara, custovyn, vault, router };
});
