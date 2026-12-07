# Incident Runbook — Dreamcadian (DCDN) and the economy contracts

**Write it before you need it.** Rehearse it on Base Sepolia (or a fork: `scripts/user-journey.js`) before mainnet.
Alerts that trigger these playbooks are specified in `docs/MONITORING.md`. Every privileged function and its holder
is listed in `docs/PRIVILEGED-FUNCTIONS.md`.

> **The single most important fact:** **DCDN has no `pause()`**, no blacklist and no way to move or burn a
> holder's tokens. On DCDN you can *stop new issuance* (`removeMinter`, `renounceMinterRights`) and change
> exemptions, and every one of those goes through the **48-hour TimelockController**. There is no instant kill switch.
> Only StakingVault and TokenEconomyRouter can be paused, and only by their owner.

---

## 0. Roles and contact sheet (fill in — BLOCKED ON OWNER)

| Role | Who | Primary device | Backup | Reachable via |
|---|---|---|---|---|
| Incident commander (IC) | _TBD_ | | | |
| Safe signer 1…5 (3-of-5) | _TBD_ | hardware wallet | | |
| Comms lead | _TBD_ | | | X @dreamcadian, Telegram, Discord |
| Auditor / security contact | _TBD (vendor not chosen)_ | | | |
| Bounty platform | _TBD (Immunefi?)_ | | | |

Addresses: `docs/ADDRESSES.md`. Safe UI: `https://app.safe.global` (Base). Timelock `minDelay` = 48h (172800 s).

---

## 1. Detection → severity

| Sev | Meaning | Examples (see MONITORING.md) | Response time |
|---|---|---|---|
| **P1** | Funds or supply at risk now / admin action nobody approved | unexpected `MinterAdded`, `CallScheduled` that isn't in the Safe queue, `OwnershipTransferStarted`, unexplained large `mine()`, StakingVault `Insufficient reward reserve` reverts | **15 min**: IC on call, Safe signers paged |
| **P2** | Abnormal but not yet harmful | whale transfer ≥ 50k DCDN (**PROPOSED** threshold), oracle staleness, reserve < 7 days of emissions | 4 h |
| **P3** | Log / dashboard | routine claims, small transfers | next business day |

**First 15 minutes (any P1):** (1) IC opens a private war-room channel. (2) Confirm the alert on the explorer
(tx hash, `from`, decoded calldata). (3) Check the Safe queue and the Timelock (`CallScheduled` events) for a
matching **approved** proposal. If one exists and it matches, downgrade. (4) If not, continue below.

---

## 2. Contain

### Admin key compromise
Trigger: a `CallScheduled` / `CallSalt` on the Timelock, or any admin event, with no matching approved proposal.

1. **Cancel it inside the 48h window.** The Safe holds `CANCELLER_ROLE`:
   `TimelockController.cancel(bytes32 id)`. `id` comes from the `CallScheduled` event (topic1) or
   `hashOperation(target, value, data, predecessor, salt)` / `hashOperationBatch(...)`.
2. If a **Safe signer key** is compromised: remaining signers immediately execute Safe
   `removeOwner(prevOwner, owner, threshold)` / `swapOwner(...)` (Safe owner management, not timelocked).
3. If the **Safe itself** is compromised (≥ 3 keys), DCDN admin is lost after 48h. You have that window to
   communicate (§3) and to coordinate exchange / DEX delistings. There is no on-chain undo. Prevention is the only control.
4. If DCDN shows `OwnershipTransferStarted(prev, newOwner)` with an unexpected `newOwner`: do **not** let anyone
   call `acceptOwnership`. The current owner (Timelock) re-nominates the correct owner via a scheduled
   `transferOwnership(correct)`, which overwrites the pending nominee.

### Unexpected mint / compromised minter
Trigger: `MinterAdded` not in the Safe queue, `BlockMined` / `RewardsLocked` volume spike, `remainingSupply()` drop.

1. Schedule, then execute after 48h: `DreamCoin.removeMinter(minter)` **and**
   `DreamCoin.setExcludedFromLimits(minter, false)` (removeMinter does *not* clear the exemption).
   Use `scheduleBatch` for both in one operation.
2. Rewards are locked 30 days per tranche, so stolen issuance becomes liquid **no earlier than 30 days** after the
   `mine()`. Locked tranches **cannot be clawed back** by any function. Publish the affected address so
   exchanges can watch for it on day 30.
3. If the minter policy itself is broken, consider `renounceMinterRights()` (**irreversible**: ends all
   future DCDN issuance). Owner decision only.
4. Note: one `mine()` call with a huge `miningPower` can reserve **all** remaining supply (no per-call cap, see
   docs/ALLOCATION.md E-1). Treat any single `RewardsLocked` > 1,000 DCDN (**PROPOSED**) as P1.

### Pause procedure
Only **StakingVault** and **TokenEconomyRouter** have `pause()` / `unpause()`. DCDN, CHRB, SCTL, SMLT and CSTV do not.

| Contract | Call | What stops | What stays open |
|---|---|---|---|
| StakingVault | `pause()` | `stake()` | `unstake`, `claimRewards`, `claimAllRewards`, `depositRewards` |
| TokenEconomyRouter | `pause()` | `swapExactTokensForTokens`, `addLiquidity` | `removeLiquidity`, `collectProtocolFees`; `emergencyWithdraw` (non-pool tokens) becomes available |

- **Who calls it:** the contract owner. If the owner is the 48h Timelock, pause is **not instant**. Decide before
  launch whether these two contracts are owned by the Safe directly (see PRIVILEGED-FUNCTIONS.md, structural constraint).
- **How:** Safe UI → New transaction → Contract interaction → paste the address, ABI fragment `pause()`, collect 3 signatures, execute.
  Pre-sign nothing. Do keep a saved Transaction Builder JSON for `pause()` per contract so signers only review and sign.
- **Unpause** only after the patch is deployed / the root cause is confirmed (§4).

### Large transfer triage
1. Identify the sender and recipient (CEX hot wallet? DEX pair? vesting wallet `release()`? treasury Safe?).
2. If it's a DEX sell, check pool depth and price impact. Do nothing on-chain.
3. If the sender is a team / vesting beneficiary outside the published schedule, escalate to P1 (possible vesting
   wallet key compromise. Vesting can't be clawed back; the beneficiary can only move the grant with `transferOwnership`).

### Oracle failure / circuit breaker
(GuardCoin / CSTV only, not part of the DCDN launch.) Stale Chainlink price → `bond` / `requestRedemption` revert "Stale price".
1. Confirm feed status on data.chain.link (Base).
2. `GuardCoin.proposeCircuitBreakerOverride(true)` → wait the built-in `OVERRIDE_TIMELOCK` → `executeCircuitBreakerOverride()`.
3. If the feed address is wrong: `setCollateralPriceFeed(token, newFeed)` via the Timelock.

### Staking funds stuck
Trigger: `unstake` reverting with "Insufficient reward reserve" (`unstake` claims rewards first).
1. **Fastest un-brick:** top up the reserve: anyone can call `StakingVault.depositRewards(token, amount)` (needs `approve`).
2. Or, as owner: `setRewardTokenActive(index, false)` for the dry token. Unstakes then skip it (accrual for that token is forfeited while inactive).
3. Known design issue: with DCDN as the staked/reward token the vault is insolvent from the first deposit (1% transfer burn,
   see AUDIT-SCOPE.md). **Do not open a DCDN StakingVault pool on mainnet** until that's fixed.

---

## 3. Communicate

| When | What | Where |
|---|---|---|
| ≤ 1 h after a confirmed P1 | Short holding statement: what is affected, what is *not*, what users should do (usually: "do not interact with X, do not sign approvals from unknown sites") | X, Telegram, Discord pinned, website banner |
| Every 4–6 h while open | Status update, even if nothing changed | Same |
| After containment | Tx hashes of the containment actions (cancel / removeMinter / pause) | Same + ADDRESSES.md changelog |
| ≤ 7 days after close | Post-mortem (§5) | Blog / GitHub |

Rules: never post speculative root causes, never ask users for keys or signatures, always link the canonical
address page (`docs/ADDRESSES.md`) so users don't fall for scam "migration" contracts.

---

## 4. Patch

1. Reproduce on a **fork** at the incident block (`FORK_URL=… FORK_BLOCK=<n>`, see `scripts/user-journey.js` for the pattern).
2. Write the failing regression test first, then the fix. Full suite + `npm run lint` + `npm run coverage` must stay green.
3. Get the fix reviewed by the auditor (fix review) before deploying.
4. Contracts are **not upgradeable**. A fix means: deploy a new contract → migrate (announce, snapshot, let users
   withdraw/re-stake) → point integrations at the new address → update ADDRESSES.md.
   For DCDN itself a redeploy is a token migration, the most expensive outcome, which is why the audit comes first.
5. All admin steps go through the Safe → Timelock queue (48h). Plan the timeline around it.

---

## 5. Post-mortem (template)

```
Title / date / severity
Timeline (UTC): detection, decision points, containment tx hashes, resolution
Impact: funds, users, supply, downtime
Root cause (technical) and contributing factors (process)
What went well / what didn't
Action items: owner + due date (tests added, monitors added, runbook changes)
```

Publish it, add its monitors to MONITORING.md and its regression test to the suite, and update this runbook.
