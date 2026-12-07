// Cross-platform `REPORT_GAS=true hardhat test` -> gas-report.txt, then flags user-facing
// functions whose MAX observed gas exceeds 500k (Task 1d).
//   npm run gas
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const LIMIT = 500_000;
// Owner/admin functions are not "user-facing"; they're listed separately, not flagged.
const ADMIN = /^(add|remove|set|update|pause|unpause|transferOwnership|acceptOwnership|renounce|emergency|distributeYield|distributeAirdrop|distributeInsurancePayout|createPool|endSeason|startSeason|propose|execute|verifyMerchantTier|withdrawETH|createVestingWallet|schedule|cancel|grantRole|revokeRole)/;

const res = spawnSync(process.execPath, [require.resolve("hardhat/internal/cli/cli.js"), "test"], {
  stdio: "inherit",
  env: { ...process.env, REPORT_GAS: "true" },
});
if (res.status !== 0) process.exit(res.status ?? 1);

const file = path.join(__dirname, "..", "gas-report.txt");
const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
const hot = [];
let section = "";
for (const line of lines) {
  if (/Deployments/.test(line)) section = "deploy";
  if (/Methods/.test(line)) section = "methods";
  if (section !== "methods") continue;
  // ·  Contract  ·  Method  ·  Min  ·  Max  ·  Avg  ·  # calls  ·
  const cells = line.split(/[·|]/).map((c) => c.trim()).filter(Boolean);
  if (cells.length < 6) continue;
  const [contract, method, , maxRaw, avgRaw] = cells;
  // single-call rows show "-" for min/max; fall back to avg
  const num = (s) => Number(String(s).replace(/[^0-9]/g, ""));
  const max = num(maxRaw) || num(avgRaw);
  if (!Number.isFinite(max) || max === 0) continue;
  if (max > LIMIT) hot.push({ contract, method, max, admin: ADMIN.test(method) });
}

const user = hot.filter((h) => !h.admin);
const admin = hot.filter((h) => h.admin);
const fmt = (h) => `  ${h.contract}.${h.method}  max=${h.max.toLocaleString("en-US")}`;
const summary = [
  "",
  `==== Functions with MAX gas > ${LIMIT.toLocaleString("en-US")} (from gas-report.txt) ====`,
  `User-facing (FLAGGED): ${user.length}`,
  ...user.map(fmt),
  `Admin/owner-only (informational): ${admin.length}`,
  ...admin.map(fmt),
  "",
].join("\n");
fs.appendFileSync(file, summary);
console.log(summary);
