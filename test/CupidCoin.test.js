const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  loadFixture,
  time,
} = require("@nomicfoundation/hardhat-network-helpers");

const MAX_SUPPLY = ethers.parseUnits("100000000", 18);
const DENOMINATOR = 10000n;
const BURN_RATE = 50n; // 0.5%

// helper: amount actually credited to a recipient after the 0.5% transfer burn
// (the contract burns 0.5% of the *transferred* amount back out of the recipient
// right after crediting it, see CupidCoin._update).
function afterBurn(amount) {
  const burn = (amount * BURN_RATE) / DENOMINATOR;
  return amount - burn;
}

describe("CupidCoin", function () {
  async function deployFixture() {
    const [owner, treasury, airdrop, alice, bob, carol, other] =
      await ethers.getSigners();

    const CupidCoin = await ethers.getContractFactory("CupidCoin");
    const cupid = await CupidCoin.deploy(treasury.address, airdrop.address);
    await cupid.waitForDeployment();

    const Counter = await ethers.getContractFactory("Counter");
    const counter = await Counter.deploy();
    await counter.waitForDeployment();

    return { cupid, counter, owner, treasury, airdrop, alice, bob, carol, other };
  }

  // Fund `to` with `amount` CUPID from the treasury (accounting for the 0.5% burn
  // on transfer, so `to` actually ends up with >= amount when we ask for `amount`
  // pre-burn units — callers that need an exact post-burn balance should use
  // fundExact instead).
  async function fund(cupid, treasury, to, amount) {
    await cupid.connect(treasury).transfer(to.address, amount);
  }

  describe("Deployment / tokenomics", function () {
    it("mints exactly MAX_SUPPLY split across treasury/community/airdrop at deploy", async function () {
      const { cupid, treasury, airdrop } = await loadFixture(deployFixture);

      const treasuryExpected =
        (MAX_SUPPLY * 3000n) / DENOMINATOR + // ecosystem
        (MAX_SUPPLY * 1500n) / DENOMINATOR + // team
        (MAX_SUPPLY * 1000n) / DENOMINATOR; // partnerships
      const communityExpected = (MAX_SUPPLY * 3000n) / DENOMINATOR;
      const airdropExpected = (MAX_SUPPLY * 1500n) / DENOMINATOR;

      expect(await cupid.totalSupply()).to.equal(MAX_SUPPLY);
      expect(await cupid.balanceOf(treasury.address)).to.equal(treasuryExpected);
      expect(await cupid.balanceOf(airdrop.address)).to.equal(airdropExpected);
      expect(await cupid.balanceOf(await cupid.getAddress())).to.equal(
        communityExpected
      );
      expect(await cupid.rewardPool()).to.equal(communityExpected);
    });

    it("reverts on zero-address treasury or airdrop distributor", async function () {
      const [owner, treasury] = await ethers.getSigners();
      const CupidCoin = await ethers.getContractFactory("CupidCoin");
      await expect(
        CupidCoin.deploy(ethers.ZeroAddress, treasury.address)
      ).to.be.revertedWith("Zero address");
      await expect(
        CupidCoin.deploy(treasury.address, ethers.ZeroAddress)
      ).to.be.revertedWith("Zero address");
    });
  });

  // ==========================================================================
  // CC-01 — unbounded _mint() for staking rewards replaced with a fixed pool
  // ==========================================================================
  describe("CC-01 — staking rewards paid from a fixed rewardPool, never minted", function () {
    it("claimRewards() never increases totalSupply (rewards come from _transfer, not _mint)", async function () {
      const { cupid, treasury, alice } = await loadFixture(deployFixture);
      const stakeAmount = ethers.parseUnits("1000000", 18); // 1M CUPID

      await fund(cupid, treasury, alice, stakeAmount);
      const aliceBal = await cupid.balanceOf(alice.address);
      await cupid.connect(alice).stake(aliceBal, 7 * 24 * 3600);

      const supplyBefore = await cupid.totalSupply();

      // accrue a year of rewards
      await time.increase(365 * 24 * 3600);

      await cupid.connect(alice).claimRewards();
      const supplyAfter = await cupid.totalSupply();

      // Rewards are transferred (with the usual 0.5% burn on transfer), so
      // supply can only stay flat or shrink slightly — it must never grow.
      expect(supplyAfter).to.be.lte(supplyBefore);
      expect(supplyAfter).to.be.lte(MAX_SUPPLY);
    });

    it("decrements rewardPool by exactly the amount paid out", async function () {
      const { cupid, treasury, alice } = await loadFixture(deployFixture);
      const stakeAmount = ethers.parseUnits("2000000", 18);
      await fund(cupid, treasury, alice, stakeAmount);
      const aliceBal = await cupid.balanceOf(alice.address);
      await cupid.connect(alice).stake(aliceBal, 7 * 24 * 3600);

      const poolBefore = await cupid.rewardPool();
      await time.increase(30 * 24 * 3600);

      const tx = await cupid.connect(alice).claimRewards();
      const receipt = await tx.wait();
      const claimedEvent = receipt.logs
        .map((l) => {
          try {
            return cupid.interface.parseLog(l);
          } catch {
            return null;
          }
        })
        .find((e) => e && e.name === "RewardClaimed");
      expect(claimedEvent).to.not.be.undefined;
      const paid = claimedEvent.args.reward;

      const poolAfter = await cupid.rewardPool();
      expect(poolBefore - poolAfter).to.equal(paid);
    });

  });

  describe("CC-01b — reward pool depletion behavior (separate, cleaner scenario)", function () {
    it("first claim drains the pool to 0, second claim then reverts with 'reward pool depleted'", async function () {
      const { cupid, treasury, alice } = await loadFixture(deployFixture);

      const treasuryBal = await cupid.balanceOf(treasury.address);
      const stakeAmount = treasuryBal / 2n; // huge stake, ~27.5M CUPID
      await cupid.connect(treasury).stake(stakeAmount, 1460 * 24 * 3600);

      // Let ~100 years pass so accrued rewards are guaranteed to exceed the
      // fixed reward pool (30M CUPID at deploy).
      await time.increase(100 * 365 * 24 * 3600);

      const poolBefore = await cupid.rewardPool();
      expect(poolBefore).to.be.gt(0n);

      // First claim should succeed and drain the pool to exactly 0 (paid = pool).
      await expect(cupid.connect(treasury).claimRewards()).to.emit(
        cupid,
        "RewardClaimed"
      );
      expect(await cupid.rewardPool()).to.equal(0n);

      // Advance a bit more time so `pending` computed on the next claim is > 0
      // (otherwise it would revert with "no rewards" instead, masking the fix).
      await time.increase(24 * 3600);

      await expect(
        cupid.connect(treasury).claimRewards()
      ).to.be.revertedWith("CupidCoin: reward pool depleted");
    });

    // (Historical) UNRESOLVED: the audit notes (notes/CupidCoin.md, CC-01 section and residual
    // risks) explicitly claim: "the pool ... pays out less than the accrued
    // `pending` amount (down to 0) rather than reverting on `unstake()` (so
    // principal can always be withdrawn)". This is NOT what the patched contract
    // does. `stake()` moves the staker's tokens into the contract via `_transfer`,
    // which (per the unconditional 0.5% burn-on-transfer in `_update`) burns 0.5%
    // of the STAKED amount out of the contract's own balance immediately after
    // crediting it — but `userStake.amount` still records the FULL pre-burn amount
    // as owed principal. That 0.5% "leak" is invisible in the `rewardPool`
    // accounting (rewardPool is untouched by staking deposits) and is only masked
    // in normal usage by the size of the reward-pool cushion sitting in the same
    // token balance. Once a large staker also drains the (now-shared) contract
    // balance down via `claimRewards()`, there is provably not enough real token
    // balance left for `unstake()` to return the staker's full recorded principal,
    // and `unstake()` REVERTS with `ERC20InsufficientBalance` instead of returning
    // principal — directly contradicting the documented trade-off. Reproduced
    // below with real numbers (see error captured while writing this test):
    //   staked (owed) principal: 27,500,000e18
    //   actual contract balance after pool drain: 27,362,500e18 (short by exactly
    //   0.5% of the staked amount, i.e. the burn silently taken at stake() time)
    // This is a genuine remaining bug in CupidCoin's interaction between the
    // universal 0.5% transfer burn and the CC-01 fixed-reward-pool staking
    // design — NOT something we should paper over by shrinking the test until it
    // passes. FIXED 2026-09-23 by FIX CC-08 (custody transfers exempt from burn); test now enforced.
    it("CC-08 (was UNRESOLVED, now fixed): unstake() returns the FULL principal even after the reward pool is drained", async function () {
      const { cupid, treasury, alice } = await loadFixture(deployFixture);

      const treasuryBal = await cupid.balanceOf(treasury.address);
      const stakeAmount = treasuryBal / 2n;
      const lock = 7 * 24 * 3600;
      await cupid.connect(treasury).stake(stakeAmount, lock);

      // Drain the pool via a huge time jump + claim.
      await time.increase(100 * 365 * 24 * 3600);
      await cupid.connect(treasury).claimRewards();
      expect(await cupid.rewardPool()).to.equal(0n);

      const balBeforeUnstake = await cupid.balanceOf(treasury.address);
      await expect(cupid.connect(treasury).unstake()).to.emit(cupid, "Unstaked");
      const balAfterUnstake = await cupid.balanceOf(treasury.address);

      // Custody legs are burn-exempt (FIX CC-08): exactly the recorded principal comes back.
      expect(balAfterUnstake - balBeforeUnstake).to.equal(stakeAmount);
      expect(await cupid.balanceOf(await cupid.getAddress())).to.be.gte(await cupid.rewardPool());
    });
  });

  // ==========================================================================
  // CC-02 — dual delegation systems collapsed into ERC20Votes only
  // ==========================================================================
  describe("CC-02 — ERC20Votes is the sole delegation system; custom partial delegation removed", function () {
    it("the old partial-delegation API (delegate(address,uint256), removeDelegation, delegatedAmounts) no longer exists on the ABI", async function () {
      const { cupid } = await loadFixture(deployFixture);
      const fragments = cupid.interface.fragments
        .filter((f) => f.type !== "constructor")
        .map((f) => f.format());

      // delegate() must exist with exactly 1 argument (ERC20Votes signature),
      // never the old 2-argument (address,uint256) partial-delegation version.
      const delegateFns = cupid.interface.fragments.filter(
        (f) => f.type === "function" && f.name === "delegate"
      );
      expect(delegateFns.length).to.equal(1);
      expect(delegateFns[0].inputs.length).to.equal(1);
      expect(delegateFns[0].inputs[0].type).to.equal("address");

      expect(
        fragments.some((f) => f.includes("removeDelegation"))
      ).to.equal(false);
      expect(
        fragments.some((f) => f.includes("delegatedAmounts"))
      ).to.equal(false);
      expect(
        fragments.some((f) => f.includes("receivedDelegations"))
      ).to.equal(false);
    });

    it("an account's own balance does NOT count toward getVotes()/getVotingPower() until it self-delegates", async function () {
      const { cupid, treasury, alice } = await loadFixture(deployFixture);
      await fund(cupid, treasury, alice, ethers.parseUnits("10000", 18));

      expect(await cupid.getVotes(alice.address)).to.equal(0n);
      // getVotingPower = sqrt(getVotes + stake); with 0 votes and 0 stake it's 0.
      expect(await cupid.getVotingPower(alice.address)).to.equal(0n);

      await cupid.connect(alice).delegate(alice.address);

      const bal = await cupid.balanceOf(alice.address);
      expect(await cupid.getVotes(alice.address)).to.equal(bal);
      expect(await cupid.getVotingPower(alice.address)).to.be.gt(0n);
    });

    it("delegating to a third party moves voting power to the delegatee, not the delegator", async function () {
      const { cupid, treasury, alice, bob } = await loadFixture(deployFixture);
      await fund(cupid, treasury, alice, ethers.parseUnits("10000", 18));

      await cupid.connect(alice).delegate(bob.address);

      const aliceBal = await cupid.balanceOf(alice.address);
      expect(await cupid.getVotes(bob.address)).to.equal(aliceBal);
      expect(await cupid.getVotes(alice.address)).to.equal(0n);
    });

    it("getVotingPower includes both delegated-in votes and the account's own stake", async function () {
      const { cupid, treasury, alice, bob } = await loadFixture(deployFixture);
      await fund(cupid, treasury, alice, ethers.parseUnits("40000", 18));

      // alice stakes 10k, delegates her own remaining liquid balance to herself
      await cupid.connect(alice).stake(ethers.parseUnits("10000", 18), 7 * 24 * 3600);
      await cupid.connect(alice).delegate(alice.address);

      const votes = await cupid.getVotes(alice.address);
      const stakeInfo = await cupid.stakes(alice.address);
      const expectedPower = isqrt(votes + stakeInfo.amount);

      expect(await cupid.getVotingPower(alice.address)).to.equal(expectedPower);
    });
  });

  // ==========================================================================
  // CC-03 — dynamic, bounded quorum instead of a trivial fixed constant
  // ==========================================================================
  describe("CC-03 — quorum scales with supply and is bounded [1%, 50%]", function () {
    it("setQuorumBps reverts outside the [MIN_QUORUM_BPS, MAX_QUORUM_BPS] bounds", async function () {
      const { cupid, owner } = await loadFixture(deployFixture);
      const min = await cupid.MIN_QUORUM_BPS();
      const max = await cupid.MAX_QUORUM_BPS();

      await expect(cupid.connect(owner).setQuorumBps(min - 1n)).to.be.revertedWith(
        "CupidCoin: quorum out of bounds"
      );
      await expect(cupid.connect(owner).setQuorumBps(max + 1n)).to.be.revertedWith(
        "CupidCoin: quorum out of bounds"
      );
      await expect(cupid.connect(owner).setQuorumBps(min)).to.not.be.reverted;
      await expect(cupid.connect(owner).setQuorumBps(max)).to.not.be.reverted;
    });

    it("only the owner can change quorumBps", async function () {
      const { cupid, alice } = await loadFixture(deployFixture);
      await expect(cupid.connect(alice).setQuorumBps(1000))
        .to.be.revertedWithCustomError(cupid, "OwnableUnauthorizedAccount")
        .withArgs(alice.address);
    });

    it("quorumVotes() rises when quorumBps is increased, and is never below the fixed floor", async function () {
      const { cupid, owner } = await loadFixture(deployFixture);
      const before = await cupid.quorumVotes();

      await cupid.connect(owner).setQuorumBps(5000); // max, 50%
      const after = await cupid.quorumVotes();
      expect(after).to.be.gt(before);

      await cupid.connect(owner).setQuorumBps(100); // min, 1%
      const floorCase = await cupid.quorumVotes();
      const PROPOSAL_THRESHOLD = await cupid.PROPOSAL_THRESHOLD();
      const floor = isqrt(PROPOSAL_THRESHOLD * 3n);
      expect(floorCase).to.be.gte(floor);
    });

    it("execute() reverts with 'Quorum not reached' when forVotes clears majority but not quorum", async function () {
      const { cupid, owner, treasury, alice, bob, counter } = await loadFixture(
        deployFixture
      );
      await cupid.connect(owner).setAllowedTarget(await counter.getAddress(), true);
      // push quorum very high so a small proposer can't reach it
      await cupid.connect(owner).setQuorumBps(5000);

      // fund alice just above proposal threshold and have her self-delegate
      const threshold = await cupid.PROPOSAL_THRESHOLD();
      await fund(cupid, treasury, alice, threshold + ethers.parseUnits("1000", 18));
      await cupid.connect(alice).delegate(alice.address);

      const targets = [await counter.getAddress()];
      const values = [0n];
      const calldatas = [counter.interface.encodeFunctionData("increment")];
      const tx = await cupid.connect(alice).propose("bump counter", targets, values, calldatas);
      const receipt = await tx.wait();
      const proposalId = 1n;

      await time.increase(24 * 3600 + 1); // VOTING_DELAY
      await cupid.connect(alice).castVote(proposalId, true);

      await time.increase(7 * 24 * 3600 + 2 * 24 * 3600 + 10); // VOTING_PERIOD + EXECUTION_DELAY
      await expect(cupid.execute(proposalId)).to.be.revertedWith(
        "Quorum not reached"
      );
    });
  });

  // ==========================================================================
  // CC-04 — execute() restricted to an owner-managed allowlist of contracts
  // ==========================================================================
  describe("CC-04 — execute() only calls allowlisted contract targets", function () {
    it("propose() reverts if a target is an EOA (no code)", async function () {
      const { cupid, treasury, alice, bob } = await loadFixture(deployFixture);
      const threshold = await cupid.PROPOSAL_THRESHOLD();
      await fund(cupid, treasury, alice, threshold + ethers.parseUnits("1000", 18));

      await expect(
        cupid
          .connect(alice)
          .propose("bad", [bob.address], [0n], ["0x"])
      ).to.be.revertedWith("CupidCoin: target not a contract");
    });

    it("propose() reverts if a contract target is not on the allowlist", async function () {
      const { cupid, treasury, alice, counter } = await loadFixture(deployFixture);
      const threshold = await cupid.PROPOSAL_THRESHOLD();
      await fund(cupid, treasury, alice, threshold + ethers.parseUnits("1000", 18));

      await expect(
        cupid
          .connect(alice)
          .propose(
            "bad",
            [await counter.getAddress()],
            [0n],
            [counter.interface.encodeFunctionData("increment")]
          )
      ).to.be.revertedWith("CupidCoin: target not allowlisted");
    });

    it("only the owner can update the allowlist", async function () {
      const { cupid, alice, counter } = await loadFixture(deployFixture);
      await expect(
        cupid.connect(alice).setAllowedTarget(await counter.getAddress(), true)
      )
        .to.be.revertedWithCustomError(cupid, "OwnableUnauthorizedAccount")
        .withArgs(alice.address);
    });

    it("execute() re-checks the allowlist at execution time and reverts if the target was de-allowlisted after propose()", async function () {
      const { cupid, owner, treasury, alice, counter } = await loadFixture(
        deployFixture
      );
      const counterAddr = await counter.getAddress();
      await cupid.connect(owner).setAllowedTarget(counterAddr, true);
      // Lower quorum to its floor so we don't need an enormous voter balance
      // just to get PAST quorum — the point of this test is the allowlist
      // re-check, not quorum sizing.
      await cupid.connect(owner).setQuorumBps(await cupid.MIN_QUORUM_BPS());

      const threshold = await cupid.PROPOSAL_THRESHOLD();
      await fund(cupid, treasury, alice, threshold + ethers.parseUnits("30000", 18));
      await cupid.connect(alice).delegate(alice.address);

      const targets = [counterAddr];
      const values = [0n];
      const calldatas = [counter.interface.encodeFunctionData("increment")];
      await cupid.connect(alice).propose("bump", targets, values, calldatas);
      const proposalId = 1n;

      await time.increase(24 * 3600 + 1);
      await cupid.connect(alice).castVote(proposalId, true);

      // sanity: quorum was in fact reached with this vote (isolates the
      // allowlist re-check as the sole reason execute() should revert below)
      const proposal = await cupid.getProposal(proposalId);
      expect(proposal.forVotes).to.be.gte(await cupid.quorumVotes());

      // Owner removes the target from the allowlist AFTER proposal creation,
      // before execution — execute() must catch this, not just propose().
      await cupid.connect(owner).setAllowedTarget(counterAddr, false);

      await time.increase(7 * 24 * 3600 + 2 * 24 * 3600 + 10);
      await expect(cupid.execute(proposalId)).to.be.revertedWith(
        "CupidCoin: target not allowlisted"
      );
    });
  });

  // ==========================================================================
  // CC-05/06 — bounded + length-matched proposal action arrays
  // ==========================================================================
  describe("CC-05/06 — proposal action arrays are bounded and length-matched", function () {
    it("propose() reverts with too many actions (> MAX_PROPOSAL_ACTIONS)", async function () {
      const { cupid, owner, treasury, alice, counter } = await loadFixture(
        deployFixture
      );
      const counterAddr = await counter.getAddress();
      await cupid.connect(owner).setAllowedTarget(counterAddr, true);

      const threshold = await cupid.PROPOSAL_THRESHOLD();
      await fund(cupid, treasury, alice, threshold + ethers.parseUnits("1000", 18));

      const max = await cupid.MAX_PROPOSAL_ACTIONS();
      const n = Number(max) + 1;
      const targets = new Array(n).fill(counterAddr);
      const values = new Array(n).fill(0n);
      const calldatas = new Array(n).fill(
        counter.interface.encodeFunctionData("increment")
      );

      await expect(
        cupid.connect(alice).propose("too many", targets, values, calldatas)
      ).to.be.revertedWith("CupidCoin: invalid action count");
    });

    it("propose() reverts with zero actions", async function () {
      const { cupid, treasury, alice } = await loadFixture(deployFixture);
      const threshold = await cupid.PROPOSAL_THRESHOLD();
      await fund(cupid, treasury, alice, threshold + ethers.parseUnits("1000", 18));

      await expect(
        cupid.connect(alice).propose("empty", [], [], [])
      ).to.be.revertedWith("CupidCoin: invalid action count");
    });

    it("propose() reverts on mismatched array lengths", async function () {
      const { cupid, owner, treasury, alice, counter } = await loadFixture(
        deployFixture
      );
      const counterAddr = await counter.getAddress();
      await cupid.connect(owner).setAllowedTarget(counterAddr, true);

      const threshold = await cupid.PROPOSAL_THRESHOLD();
      await fund(cupid, treasury, alice, threshold + ethers.parseUnits("1000", 18));

      await expect(
        cupid
          .connect(alice)
          .propose(
            "mismatch",
            [counterAddr, counterAddr],
            [0n],
            [counter.interface.encodeFunctionData("increment")]
          )
      ).to.be.revertedWith("CupidCoin: length mismatch");
    });
  });

  // ==========================================================================
  // CC-07 — recoverable ETH via withdrawETH()
  // ==========================================================================
  describe("CC-07 — ETH sent to the contract can be recovered by the owner", function () {
    it("owner can withdraw ETH accidentally sent to the contract", async function () {
      const { cupid, owner, other } = await loadFixture(deployFixture);
      const value = ethers.parseEther("1");

      await owner.sendTransaction({ to: await cupid.getAddress(), value });
      expect(await ethers.provider.getBalance(await cupid.getAddress())).to.equal(
        value
      );

      const before = await ethers.provider.getBalance(other.address);
      await expect(cupid.connect(owner).withdrawETH(other.address))
        .to.emit(cupid, "EthWithdrawn")
        .withArgs(other.address, value);
      const after = await ethers.provider.getBalance(other.address);

      expect(after - before).to.equal(value);
      expect(await ethers.provider.getBalance(await cupid.getAddress())).to.equal(0n);
    });

    it("non-owner cannot withdraw ETH", async function () {
      const { cupid, owner, alice, other } = await loadFixture(deployFixture);
      await owner.sendTransaction({
        to: await cupid.getAddress(),
        value: ethers.parseEther("1"),
      });

      await expect(cupid.connect(alice).withdrawETH(other.address))
        .to.be.revertedWithCustomError(cupid, "OwnableUnauthorizedAccount")
        .withArgs(alice.address);
    });

    it("reverts if there is no ETH balance to withdraw", async function () {
      const { cupid, owner, other } = await loadFixture(deployFixture);
      await expect(
        cupid.connect(owner).withdrawETH(other.address)
      ).to.be.revertedWith("CupidCoin: no ETH");
    });
  });

  // ==========================================================================
  // Happy path — normal usage still works end to end after all fixes
  // ==========================================================================
  describe("Happy path", function () {
    it("transfer applies the 0.5% burn as before", async function () {
      const { cupid, treasury, alice } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("1000", 18);
      const supplyBefore = await cupid.totalSupply();

      await cupid.connect(treasury).transfer(alice.address, amount);

      expect(await cupid.balanceOf(alice.address)).to.equal(afterBurn(amount));
      const supplyAfter = await cupid.totalSupply();
      expect(supplyBefore - supplyAfter).to.equal(amount - afterBurn(amount));
    });

    it("full stake -> accrue -> claimRewards -> unstake lifecycle works", async function () {
      const { cupid, treasury, alice } = await loadFixture(deployFixture);
      const seed = ethers.parseUnits("100000", 18);
      await fund(cupid, treasury, alice, seed);
      const staked = await cupid.balanceOf(alice.address);

      await expect(cupid.connect(alice).stake(staked, 30 * 24 * 3600)).to.emit(
        cupid,
        "Staked"
      );

      const stakeInfo = await cupid.stakes(alice.address);
      expect(stakeInfo.amount).to.equal(staked);
      expect(await cupid.totalStaked()).to.equal(staked);

      await time.increase(10 * 24 * 3600);
      await expect(cupid.connect(alice).claimRewards()).to.emit(
        cupid,
        "RewardClaimed"
      );

      // lock isn't over yet -> unstake must revert
      await expect(cupid.connect(alice).unstake()).to.be.revertedWith(
        "CupidCoin: stake locked"
      );

      await time.increase(21 * 24 * 3600); // past the 30 day lock
      await expect(cupid.connect(alice).unstake()).to.emit(cupid, "Unstaked");

      const finalStake = await cupid.stakes(alice.address);
      expect(finalStake.amount).to.equal(0n);
      expect(await cupid.totalStaked()).to.equal(0n);
    });

    it("full governance lifecycle: propose -> vote -> wait -> execute succeeds against an allowlisted target", async function () {
      const { cupid, owner, treasury, alice, bob, counter } = await loadFixture(
        deployFixture
      );
      const counterAddr = await counter.getAddress();
      await cupid.connect(owner).setAllowedTarget(counterAddr, true);
      // Use the quorum floor here too — this test is about the end-to-end
      // propose/vote/execute flow working, not about tuning voter turnout.
      await cupid.connect(owner).setQuorumBps(await cupid.MIN_QUORUM_BPS());

      const threshold = await cupid.PROPOSAL_THRESHOLD();
      await fund(cupid, treasury, alice, threshold + ethers.parseUnits("30000", 18));
      await fund(cupid, treasury, bob, ethers.parseUnits("5000", 18));
      await cupid.connect(alice).delegate(alice.address);
      await cupid.connect(bob).delegate(bob.address);

      const targets = [counterAddr];
      const values = [0n];
      const calldatas = [counter.interface.encodeFunctionData("increment")];
      await expect(
        cupid.connect(alice).propose("bump the counter", targets, values, calldatas)
      ).to.emit(cupid, "ProposalCreated");
      const proposalId = 1n;

      await time.increase(24 * 3600 + 1);
      await cupid.connect(alice).castVote(proposalId, true);
      await cupid.connect(bob).castVote(proposalId, true);

      await time.increase(7 * 24 * 3600 + 2 * 24 * 3600 + 10);
      expect(await counter.value()).to.equal(0n);
      await expect(cupid.execute(proposalId)).to.emit(cupid, "ProposalExecuted");
      expect(await counter.value()).to.equal(1n);
    });

    it("proposal below threshold cannot be created", async function () {
      const { cupid, treasury, alice, counter } = await loadFixture(deployFixture);
      await fund(cupid, treasury, alice, ethers.parseUnits("100", 18));
      await expect(
        cupid.connect(alice).propose("tiny", [], [], [])
      ).to.be.revertedWith("CupidCoin: below proposal threshold");
    });
  });

  // ==========================================================================
  // Invariants
  // ==========================================================================
  describe("Invariants", function () {
    it("totalSupply never exceeds MAX_SUPPLY and never increases after deploy across many stake/claim/transfer cycles", async function () {
      const { cupid, treasury, alice, bob, carol } = await loadFixture(deployFixture);
      const supplyAtDeploy = await cupid.totalSupply();
      expect(supplyAtDeploy).to.equal(MAX_SUPPLY);

      const users = [alice, bob, carol];
      for (const u of users) {
        await fund(cupid, treasury, u, ethers.parseUnits("50000", 18));
      }

      let lastSupply = await cupid.totalSupply();
      for (let i = 0; i < 3; i++) {
        for (const u of users) {
          const bal = await cupid.balanceOf(u.address);
          if (bal > 0n) {
            await cupid.connect(u).stake(bal / 2n > 0n ? bal / 2n : bal, 7 * 24 * 3600);
          }
        }
        await time.increase(5 * 24 * 3600);
        for (const u of users) {
          const s = await cupid.stakes(u.address);
          if (s.amount > 0n) {
            try {
              await cupid.connect(u).claimRewards();
            } catch (e) {
              // "no rewards" can legitimately happen with tiny accruals; anything
              // else is unexpected and should fail the test.
              expect(e.message).to.include("no rewards");
            }
          }
        }
        // transfers between users, still must never exceed cap
        const aliceBal = await cupid.balanceOf(alice.address);
        if (aliceBal > 0n) {
          await cupid.connect(alice).transfer(bob.address, aliceBal / 4n > 0n ? aliceBal / 4n : aliceBal);
        }

        const supplyNow = await cupid.totalSupply();
        expect(supplyNow).to.be.lte(MAX_SUPPLY);
        expect(supplyNow).to.be.lte(lastSupply); // monotonically non-increasing (burns only)
        lastSupply = supplyNow;
      }
    });

    it("rewardPool never goes negative and never exceeds its initial allocation", async function () {
      const { cupid, treasury, alice } = await loadFixture(deployFixture);
      const initialPool = await cupid.rewardPool();
      const seed = ethers.parseUnits("500000", 18);
      await fund(cupid, treasury, alice, seed);
      const bal = await cupid.balanceOf(alice.address);
      await cupid.connect(alice).stake(bal, 7 * 24 * 3600);

      for (let i = 0; i < 5; i++) {
        await time.increase(60 * 24 * 3600);
        try {
          await cupid.connect(alice).claimRewards();
        } catch (e) {
          expect(e.message).to.include("no rewards");
        }
        const pool = await cupid.rewardPool();
        expect(pool).to.be.gte(0n);
        expect(pool).to.be.lte(initialPool);
      }
    });

    it("a staker cannot claim the same accrued reward twice in a row (two claims mined in the same block: second gets nothing)", async function () {
      const { cupid, treasury, alice } = await loadFixture(deployFixture);
      const seed = ethers.parseUnits("100000", 18);
      await fund(cupid, treasury, alice, seed);
      const bal = await cupid.balanceOf(alice.address);
      await cupid.connect(alice).stake(bal, 7 * 24 * 3600);

      await time.increase(10 * 24 * 3600);
      await cupid.connect(alice).claimRewards();

      // Hardhat auto-mining advances the block timestamp by >=1s per tx, which
      // lets a tiny amount of new reward accrue between two claims even "right
      // after" each other — that's correct continuous accrual, not a bug. To
      // isolate the actual double-claim protection (rewardDebt bookkeeping) we
      // disable automine and mine both the accrual-free 2nd claim attempt in
      // the very same block/timestamp as the first, so no new reward accrues.
      await ethers.provider.send("evm_setAutomine", [false]);
      try {
        const cupidAddr = await cupid.getAddress();
        const data = cupid.interface.encodeFunctionData("claimRewards", []);
        const nonce = await ethers.provider.getTransactionCount(alice.address);

        const tx1Hash = (
          await alice.sendTransaction({ to: cupidAddr, data, nonce, gasLimit: 300000 })
        ).hash;
        const tx2Hash = (
          await alice.sendTransaction({
            to: cupidAddr,
            data,
            nonce: nonce + 1,
            gasLimit: 300000,
          })
        ).hash;

        await ethers.provider.send("evm_mine", []); // both txs land in the same block/timestamp

        const [receipt1, receipt2] = await Promise.all([
          ethers.provider.getTransactionReceipt(tx1Hash),
          ethers.provider.getTransactionReceipt(tx2Hash),
        ]);

        expect(receipt1.status).to.equal(1); // first claim succeeds
        expect(receipt2.status).to.equal(0); // second claim in the same block reverts (no rewards)
      } finally {
        await ethers.provider.send("evm_setAutomine", [true]);
      }
    });

    it("total staked equals the sum of individual stake amounts", async function () {
      const { cupid, treasury, alice, bob, carol } = await loadFixture(deployFixture);
      const users = [alice, bob, carol];
      for (const u of users) {
        await fund(cupid, treasury, u, ethers.parseUnits("10000", 18));
        const bal = await cupid.balanceOf(u.address);
        await cupid.connect(u).stake(bal, 7 * 24 * 3600);
      }

      let sum = 0n;
      for (const u of users) {
        const s = await cupid.stakes(u.address);
        sum += s.amount;
      }
      expect(await cupid.totalStaked()).to.equal(sum);
    });
  });
});

// Integer sqrt matching the contract's Babylonian-method _sqrt, for computing
// expected values off-chain in tests.
function isqrt(x) {
  if (x === 0n) return 0n;
  let z = (x + 1n) / 2n;
  let y = x;
  while (z < y) {
    y = z;
    z = (x / z + z) / 2n;
  }
  return y;
}
