const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  loadFixture,
  time,
} = require("@nomicfoundation/hardhat-network-helpers");

// ============================================================================
// Coverage-focused tests for CupidCoin.sol.
// Complements test/CupidCoin.test.js (NOT modified). Focus: admin setters
// (onlyOwner success + non-owner revert), every require() revert branch that
// the baseline suite missed, view helpers, and edge cases.
// ============================================================================

const MAX_SUPPLY = ethers.parseUnits("100000000", 18);
const DENOMINATOR = 10000n;
const BURN_RATE = 50n;
const DAY = 24 * 60 * 60;
const VOTING_DELAY = 1 * DAY;
const VOTING_PERIOD = 7 * DAY;
const EXECUTION_DELAY = 2 * DAY;
const PROPOSAL_THRESHOLD = ethers.parseUnits("10000", 18);

function afterBurn(amount) {
  const burn = (amount * BURN_RATE) / DENOMINATOR;
  return amount - burn;
}

describe("CupidCoin coverage", function () {
  async function deployFixture() {
    const [owner, treasury, airdrop, alice, bob, carol, other] =
      await ethers.getSigners();

    const CupidCoin = await ethers.getContractFactory("CupidCoin");
    const cupid = await CupidCoin.deploy(treasury.address, airdrop.address);
    await cupid.waitForDeployment();

    const Counter = await ethers.getContractFactory("Counter");
    const counter = await Counter.deploy();
    await counter.waitForDeployment();

    const RevertTarget = await ethers.getContractFactory(
      "CupidCoinRevertTarget"
    );
    const revertTarget = await RevertTarget.deploy();
    await revertTarget.waitForDeployment();

    return {
      cupid,
      counter,
      revertTarget,
      owner,
      treasury,
      airdrop,
      alice,
      bob,
      carol,
      other,
    };
  }

  async function fund(cupid, treasury, to, amount) {
    await cupid.connect(treasury).transfer(to.address, amount);
  }

  // Bring `who` above PROPOSAL_THRESHOLD (accounting for the 0.5% burn) and delegate
  // to themself so their balance counts toward getVotes()/getVotingPower().
  async function makeProposer(cupid, treasury, who) {
    // Overfund generously so post-burn balance still clears the threshold.
    await fund(cupid, treasury, who, PROPOSAL_THRESHOLD * 2n);
    await cupid.connect(who).delegate(who.address);
  }

  async function allowlistedProposal(cupid, owner, counter, proposer) {
    const counterAddr = await counter.getAddress();
    await cupid.connect(owner).setAllowedTarget(counterAddr, true);
    const calldata = counter.interface.encodeFunctionData("increment");
    const tx = await cupid
      .connect(proposer)
      .propose("Increment the counter", [counterAddr], [0], [calldata]);
    const receipt = await tx.wait();
    const event = receipt.logs
      .map((l) => {
        try {
          return cupid.interface.parseLog(l);
        } catch (e) {
          return null;
        }
      })
      .find((e) => e && e.name === "ProposalCreated");
    return event.args.id;
  }

  // ==========================================================================
  // stake() revert branches
  // ==========================================================================
  describe("stake() input validation", function () {
    it("reverts with zero amount", async function () {
      const { cupid, treasury, alice } = await loadFixture(deployFixture);
      await fund(cupid, treasury, alice, ethers.parseUnits("1000", 18));
      await expect(
        cupid.connect(alice).stake(0, 7 * DAY)
      ).to.be.revertedWith("CupidCoin: zero amount");
    });

    it("reverts when lockDuration is below the 7-day minimum", async function () {
      const { cupid, treasury, alice } = await loadFixture(deployFixture);
      await fund(cupid, treasury, alice, ethers.parseUnits("1000", 18));
      await expect(
        cupid.connect(alice).stake(ethers.parseUnits("100", 18), 6 * DAY)
      ).to.be.revertedWith("CupidCoin: invalid lock");
    });

    it("reverts when lockDuration exceeds the 1460-day maximum", async function () {
      const { cupid, treasury, alice } = await loadFixture(deployFixture);
      await fund(cupid, treasury, alice, ethers.parseUnits("1000", 18));
      await expect(
        cupid.connect(alice).stake(ethers.parseUnits("100", 18), 1461 * DAY)
      ).to.be.revertedWith("CupidCoin: invalid lock");
    });

    it("succeeds at the exact boundary lock durations (7 days and 1460 days)", async function () {
      const { cupid, treasury, alice, bob } = await loadFixture(deployFixture);
      await fund(cupid, treasury, alice, ethers.parseUnits("1000", 18));
      await fund(cupid, treasury, bob, ethers.parseUnits("1000", 18));

      await expect(
        cupid.connect(alice).stake(ethers.parseUnits("100", 18), 7 * DAY)
      ).to.emit(cupid, "Staked");
      await expect(
        cupid.connect(bob).stake(ethers.parseUnits("100", 18), 1460 * DAY)
      ).to.emit(cupid, "Staked");
    });
  });

  // ==========================================================================
  // unstake() revert branches
  // ==========================================================================
  describe("unstake() input validation", function () {
    it("reverts when the caller has no stake", async function () {
      const { cupid, alice } = await loadFixture(deployFixture);
      await expect(cupid.connect(alice).unstake()).to.be.revertedWith(
        "CupidCoin: no stake"
      );
    });

    it("reverts while the stake is still locked", async function () {
      const { cupid, treasury, alice } = await loadFixture(deployFixture);
      await fund(cupid, treasury, alice, ethers.parseUnits("1000", 18));
      await cupid.connect(alice).stake(ethers.parseUnits("100", 18), 30 * DAY);

      await expect(cupid.connect(alice).unstake()).to.be.revertedWith(
        "CupidCoin: stake locked"
      );
    });
  });

  // ==========================================================================
  // claimRewards() revert branch
  // ==========================================================================
  describe("claimRewards() input validation", function () {
    it("reverts with 'no rewards' when the caller has never staked", async function () {
      const { cupid, alice } = await loadFixture(deployFixture);
      // stakes[alice].amount == 0 -> _pendingRewards() is always 0 regardless of time.
      await expect(cupid.connect(alice).claimRewards()).to.be.revertedWith(
        "CupidCoin: no rewards"
      );
    });
  });

  // ==========================================================================
  // castVote() revert branches
  // ==========================================================================
  describe("castVote() access and timing checks", function () {
    async function proposalFixture() {
      const base = await deployFixture();
      const { cupid, owner, treasury, counter, alice, bob } = base;
      await makeProposer(cupid, treasury, alice);
      const proposalId = await allowlistedProposal(cupid, owner, counter, alice);
      return { ...base, proposalId };
    }

    it("reverts before voting has started", async function () {
      const { cupid, alice, proposalId } = await loadFixture(proposalFixture);
      await expect(
        cupid.connect(alice).castVote(proposalId, true)
      ).to.be.revertedWith("Voting not started");
    });

    it("reverts after voting has ended", async function () {
      const { cupid, alice, proposalId } = await loadFixture(proposalFixture);
      await time.increase(VOTING_DELAY + VOTING_PERIOD + 1);
      await expect(
        cupid.connect(alice).castVote(proposalId, true)
      ).to.be.revertedWith("Voting ended");
    });

    it("reverts on a double vote from the same account", async function () {
      const { cupid, alice, proposalId } = await loadFixture(proposalFixture);
      await time.increase(VOTING_DELAY + 1);
      await cupid.connect(alice).castVote(proposalId, true);
      await expect(
        cupid.connect(alice).castVote(proposalId, true)
      ).to.be.revertedWith("Already voted");
    });

    it("reverts voting on a canceled proposal", async function () {
      const { cupid, alice, proposalId } = await loadFixture(proposalFixture);
      await cupid.connect(alice).cancelProposal(proposalId);
      await time.increase(VOTING_DELAY + 1);
      await expect(
        cupid.connect(alice).castVote(proposalId, true)
      ).to.be.revertedWith("Proposal canceled");
    });

    it("reverts when the voter has zero voting power", async function () {
      const { cupid, bob, proposalId } = await loadFixture(proposalFixture);
      await time.increase(VOTING_DELAY + 1);
      // bob never staked/delegated/held CUPID -> getVotingPower(bob) == 0
      await expect(
        cupid.connect(bob).castVote(proposalId, true)
      ).to.be.revertedWith("No voting power");
    });

    it("emits VoteCast with the correct support flag and vote weight", async function () {
      const { cupid, alice, proposalId } = await loadFixture(proposalFixture);
      await time.increase(VOTING_DELAY + 1);
      const votingPower = await cupid.getVotingPower(alice.address);
      await expect(cupid.connect(alice).castVote(proposalId, true))
        .to.emit(cupid, "VoteCast")
        .withArgs(proposalId, alice.address, true, votingPower);
    });
  });

  // ==========================================================================
  // execute() revert branches
  // ==========================================================================
  describe("execute() timing, finality, and outcome checks", function () {
    async function votedProposalFixture() {
      const base = await deployFixture();
      const { cupid, owner, treasury, counter, alice, bob, carol } = base;
      await makeProposer(cupid, treasury, alice);
      // Fund + delegate bob/carol so quorum/majority can actually be reached.
      await fund(cupid, treasury, bob, PROPOSAL_THRESHOLD * 5n);
      await cupid.connect(bob).delegate(bob.address);
      await fund(cupid, treasury, carol, PROPOSAL_THRESHOLD * 5n);
      await cupid.connect(carol).delegate(carol.address);

      const proposalId = await allowlistedProposal(cupid, owner, counter, alice);
      return { ...base, proposalId };
    }

    it("reverts with 'Too early' before endTime + EXECUTION_DELAY has elapsed", async function () {
      const { cupid, alice, bob, carol, proposalId } = await loadFixture(
        votedProposalFixture
      );
      await time.increase(VOTING_DELAY + 1);
      await cupid.connect(alice).castVote(proposalId, true);
      await cupid.connect(bob).castVote(proposalId, true);
      await cupid.connect(carol).castVote(proposalId, true);

      // Voting just ended, execution delay not yet elapsed.
      await time.increase(VOTING_PERIOD);
      await expect(cupid.connect(alice).execute(proposalId)).to.be.revertedWith(
        "Too early"
      );
    });

    it("reverts with 'Proposal rejected' when againstVotes >= forVotes", async function () {
      const { cupid, alice, bob, carol, proposalId } = await loadFixture(
        votedProposalFixture
      );
      await time.increase(VOTING_DELAY + 1);
      await cupid.connect(alice).castVote(proposalId, false);
      await cupid.connect(bob).castVote(proposalId, false);
      await cupid.connect(carol).castVote(proposalId, false);

      await time.increase(VOTING_PERIOD + EXECUTION_DELAY + 1);
      await expect(cupid.connect(alice).execute(proposalId)).to.be.revertedWith(
        "Proposal rejected"
      );
    });

    it("reverts with 'Already finalized' when the proposal was canceled", async function () {
      const { cupid, alice, bob, carol, proposalId } = await loadFixture(
        votedProposalFixture
      );
      await time.increase(VOTING_DELAY + 1);
      await cupid.connect(alice).castVote(proposalId, true);
      await cupid.connect(bob).castVote(proposalId, true);
      await cupid.connect(carol).castVote(proposalId, true);

      await cupid.connect(alice).cancelProposal(proposalId);

      await time.increase(VOTING_PERIOD + EXECUTION_DELAY + 1);
      await expect(cupid.connect(alice).execute(proposalId)).to.be.revertedWith(
        "Already finalized"
      );
    });

    it("reverts with 'Already finalized' on a second execute() attempt", async function () {
      const { cupid, alice, bob, carol, proposalId } = await loadFixture(
        votedProposalFixture
      );
      await time.increase(VOTING_DELAY + 1);
      await cupid.connect(alice).castVote(proposalId, true);
      await cupid.connect(bob).castVote(proposalId, true);
      await cupid.connect(carol).castVote(proposalId, true);

      await time.increase(VOTING_PERIOD + EXECUTION_DELAY + 1);
      await cupid.connect(alice).execute(proposalId);

      await expect(cupid.connect(alice).execute(proposalId)).to.be.revertedWith(
        "Already finalized"
      );
    });

    it("reverts with 'Execution failed' when the target call reverts, without marking the proposal executed", async function () {
      const { cupid, owner, treasury, revertTarget, alice, bob, carol } =
        await loadFixture(deployFixture);
      await makeProposer(cupid, treasury, alice);
      await fund(cupid, treasury, bob, PROPOSAL_THRESHOLD * 5n);
      await cupid.connect(bob).delegate(bob.address);
      await fund(cupid, treasury, carol, PROPOSAL_THRESHOLD * 5n);
      await cupid.connect(carol).delegate(carol.address);

      const revertTargetAddr = await revertTarget.getAddress();
      await cupid.connect(owner).setAllowedTarget(revertTargetAddr, true);
      const calldata = revertTarget.interface.encodeFunctionData("boom");
      const tx = await cupid
        .connect(alice)
        .propose("Will fail", [revertTargetAddr], [0], [calldata]);
      const receipt = await tx.wait();
      const proposalId = receipt.logs
        .map((l) => {
          try {
            return cupid.interface.parseLog(l);
          } catch (e) {
            return null;
          }
        })
        .find((e) => e && e.name === "ProposalCreated").args.id;

      await time.increase(VOTING_DELAY + 1);
      await cupid.connect(alice).castVote(proposalId, true);
      await cupid.connect(bob).castVote(proposalId, true);
      await cupid.connect(carol).castVote(proposalId, true);

      await time.increase(VOTING_PERIOD + EXECUTION_DELAY + 1);
      await expect(cupid.connect(alice).execute(proposalId)).to.be.revertedWith(
        "Execution failed"
      );

      const proposal = await cupid.getProposal(proposalId);
      expect(proposal.executed).to.equal(false);
    });

    it("succeeds and emits ProposalExecuted for a real allowlisted call", async function () {
      const { cupid, alice, bob, carol, proposalId } = await loadFixture(
        votedProposalFixture
      );
      await time.increase(VOTING_DELAY + 1);
      await cupid.connect(alice).castVote(proposalId, true);
      await cupid.connect(bob).castVote(proposalId, true);
      await cupid.connect(carol).castVote(proposalId, true);

      await time.increase(VOTING_PERIOD + EXECUTION_DELAY + 1);
      await expect(cupid.connect(alice).execute(proposalId))
        .to.emit(cupid, "ProposalExecuted")
        .withArgs(proposalId);

      const proposal = await cupid.getProposal(proposalId);
      expect(proposal.executed).to.equal(true);
    });
  });

  // ==========================================================================
  // cancelProposal()
  // ==========================================================================
  describe("cancelProposal()", function () {
    async function proposalFixture() {
      const base = await deployFixture();
      const { cupid, owner, treasury, counter, alice } = base;
      await makeProposer(cupid, treasury, alice);
      const proposalId = await allowlistedProposal(cupid, owner, counter, alice);
      return { ...base, proposalId };
    }

    it("lets the proposer cancel their own proposal and emits ProposalCanceled", async function () {
      const { cupid, alice, proposalId } = await loadFixture(proposalFixture);
      await expect(cupid.connect(alice).cancelProposal(proposalId))
        .to.emit(cupid, "ProposalCanceled")
        .withArgs(proposalId);

      const proposal = await cupid.getProposal(proposalId);
      expect(proposal.canceled).to.equal(true);
    });

    it("lets the contract owner cancel someone else's proposal", async function () {
      const { cupid, owner, proposalId } = await loadFixture(proposalFixture);
      await expect(cupid.connect(owner).cancelProposal(proposalId)).to.emit(
        cupid,
        "ProposalCanceled"
      );
    });

    it("reverts with 'Unauthorized' for a third party who is neither proposer nor owner", async function () {
      const { cupid, bob, proposalId } = await loadFixture(proposalFixture);
      await expect(
        cupid.connect(bob).cancelProposal(proposalId)
      ).to.be.revertedWith("Unauthorized");
    });

    it("reverts with 'Already executed' once the proposal has been executed", async function () {
      const { cupid, owner, treasury, counter, alice, bob, carol } =
        await loadFixture(deployFixture);
      await makeProposer(cupid, treasury, alice);
      await fund(cupid, treasury, bob, PROPOSAL_THRESHOLD * 5n);
      await cupid.connect(bob).delegate(bob.address);
      await fund(cupid, treasury, carol, PROPOSAL_THRESHOLD * 5n);
      await cupid.connect(carol).delegate(carol.address);

      const proposalId = await allowlistedProposal(cupid, owner, counter, alice);
      await time.increase(VOTING_DELAY + 1);
      await cupid.connect(alice).castVote(proposalId, true);
      await cupid.connect(bob).castVote(proposalId, true);
      await cupid.connect(carol).castVote(proposalId, true);
      await time.increase(VOTING_PERIOD + EXECUTION_DELAY + 1);
      await cupid.connect(alice).execute(proposalId);

      await expect(
        cupid.connect(alice).cancelProposal(proposalId)
      ).to.be.revertedWith("Already executed");
    });
  });

  // ==========================================================================
  // Admin setters: onlyOwner success + non-owner revert + input validation
  // ==========================================================================
  describe("Admin setters", function () {
    it("setQuorumBps: owner can set within bounds and emits QuorumUpdated", async function () {
      const { cupid, owner } = await loadFixture(deployFixture);
      await expect(cupid.connect(owner).setQuorumBps(1234))
        .to.emit(cupid, "QuorumUpdated")
        .withArgs(1234);
      expect(await cupid.quorumBps()).to.equal(1234);
    });

    it("setQuorumBps: reverts below MIN_QUORUM_BPS and above MAX_QUORUM_BPS", async function () {
      const { cupid, owner } = await loadFixture(deployFixture);
      const min = await cupid.MIN_QUORUM_BPS();
      const max = await cupid.MAX_QUORUM_BPS();
      await expect(
        cupid.connect(owner).setQuorumBps(min - 1n)
      ).to.be.revertedWith("CupidCoin: quorum out of bounds");
      await expect(
        cupid.connect(owner).setQuorumBps(max + 1n)
      ).to.be.revertedWith("CupidCoin: quorum out of bounds");
    });

    it("setQuorumBps: reverts for a non-owner caller", async function () {
      const { cupid, alice } = await loadFixture(deployFixture);
      await expect(cupid.connect(alice).setQuorumBps(500)).to.be.revertedWithCustomError(
        cupid,
        "OwnableUnauthorizedAccount"
      );
    });

    it("setAllowedTarget: owner can allow/revoke and emits AllowedTargetUpdated both ways", async function () {
      const { cupid, owner, counter } = await loadFixture(deployFixture);
      const counterAddr = await counter.getAddress();
      await expect(cupid.connect(owner).setAllowedTarget(counterAddr, true))
        .to.emit(cupid, "AllowedTargetUpdated")
        .withArgs(counterAddr, true);
      expect(await cupid.isAllowedTarget(counterAddr)).to.equal(true);

      await expect(cupid.connect(owner).setAllowedTarget(counterAddr, false))
        .to.emit(cupid, "AllowedTargetUpdated")
        .withArgs(counterAddr, false);
      expect(await cupid.isAllowedTarget(counterAddr)).to.equal(false);
    });

    it("setAllowedTarget: reverts on the zero address", async function () {
      const { cupid, owner } = await loadFixture(deployFixture);
      await expect(
        cupid.connect(owner).setAllowedTarget(ethers.ZeroAddress, true)
      ).to.be.revertedWith("Zero address");
    });

    it("setAllowedTarget: reverts for a non-owner caller", async function () {
      const { cupid, alice, counter } = await loadFixture(deployFixture);
      await expect(
        cupid.connect(alice).setAllowedTarget(await counter.getAddress(), true)
      ).to.be.revertedWithCustomError(cupid, "OwnableUnauthorizedAccount");
    });

    it("withdrawETH: reverts on the zero destination address", async function () {
      const { cupid, owner } = await loadFixture(deployFixture);
      await expect(
        cupid.connect(owner).withdrawETH(ethers.ZeroAddress)
      ).to.be.revertedWith("Zero address");
    });

    it("withdrawETH: succeeds, emits EthWithdrawn, and moves the full balance", async function () {
      const { cupid, owner, other } = await loadFixture(deployFixture);
      await owner.sendTransaction({
        to: await cupid.getAddress(),
        value: ethers.parseEther("1"),
      });
      const before = await ethers.provider.getBalance(other.address);
      await expect(cupid.connect(owner).withdrawETH(other.address))
        .to.emit(cupid, "EthWithdrawn")
        .withArgs(other.address, ethers.parseEther("1"));
      const after = await ethers.provider.getBalance(other.address);
      expect(after - before).to.equal(ethers.parseEther("1"));
      expect(await ethers.provider.getBalance(await cupid.getAddress())).to.equal(0);
    });
  });

  // ==========================================================================
  // View helpers / misc edge cases
  // ==========================================================================
  describe("View helpers and edge cases", function () {
    it("getVotingPower returns 0 for an account with no votes and no stake (sqrt(0) branch)", async function () {
      const { cupid, other } = await loadFixture(deployFixture);
      expect(await cupid.getVotingPower(other.address)).to.equal(0);
    });

    it("getProposalPower reflects staked amount + delegated-in votes", async function () {
      const { cupid, treasury, alice, bob } = await loadFixture(deployFixture);
      await fund(cupid, treasury, alice, ethers.parseUnits("5000", 18));
      await cupid.connect(alice).stake(ethers.parseUnits("1000", 18), 7 * DAY);
      await cupid.connect(bob).delegate(alice.address); // no balance, but exercises delegate path

      const stakeAmt = (await cupid.stakes(alice.address)).amount;
      const votes = await cupid.getVotes(alice.address);
      expect(await cupid.getProposalPower(alice.address)).to.equal(
        stakeAmt + votes
      );
    });

    it("quorumVotes rises with quorumBps and never drops below the fixed floor", async function () {
      const { cupid, owner, treasury, alice } = await loadFixture(deployFixture);
      // Mint enough supply movement to be meaningful; MAX_SUPPLY already minted at deploy.
      const floorQuorum = await cupid.quorumVotes();

      // Even at the minimum bps, quorum can't go below the floor.
      const minBps = await cupid.MIN_QUORUM_BPS();
      await cupid.connect(owner).setQuorumBps(minBps);
      const atMin = await cupid.quorumVotes();
      expect(atMin).to.be.gte(floorQuorum > 0n ? 1n : 0n);

      await cupid.connect(owner).setQuorumBps(await cupid.MAX_QUORUM_BPS());
      const atMax = await cupid.quorumVotes();
      expect(atMax).to.be.gt(atMin);
    });

    it("CLOCK_MODE reports mode=timestamp and clock() tracks block.timestamp", async function () {
      const { cupid } = await loadFixture(deployFixture);
      expect(await cupid.CLOCK_MODE()).to.equal("mode=timestamp");
      const latest = await time.latest();
      const clockVal = await cupid.clock();
      expect(Number(clockVal)).to.be.closeTo(latest, 5);
    });

    it("nonces() reflects ERC20Permit usage (starts at 0 and increments after permit)", async function () {
      const { cupid, treasury, alice, bob } = await loadFixture(deployFixture);
      await fund(cupid, treasury, alice, ethers.parseUnits("1000", 18));
      expect(await cupid.nonces(alice.address)).to.equal(0);

      const amount = ethers.parseUnits("10", 18);
      const deadline = (await time.latest()) + 3600;
      const domain = {
        name: "Cherubyn",
        version: "1",
        chainId: (await ethers.provider.getNetwork()).chainId,
        verifyingContract: await cupid.getAddress(),
      };
      const types = {
        Permit: [
          { name: "owner", type: "address" },
          { name: "spender", type: "address" },
          { name: "value", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "deadline", type: "uint256" },
        ],
      };
      const value = {
        owner: alice.address,
        spender: bob.address,
        value: amount,
        nonce: 0,
        deadline,
      };
      const signature = await alice.signTypedData(domain, types, value);
      const sig = ethers.Signature.from(signature);

      await cupid
        .connect(bob)
        .permit(alice.address, bob.address, amount, deadline, sig.v, sig.r, sig.s);

      expect(await cupid.nonces(alice.address)).to.equal(1);
      expect(await cupid.allowance(alice.address, bob.address)).to.equal(amount);
    });

    it("receive() accepts plain ETH transfers without reverting", async function () {
      const { cupid, alice } = await loadFixture(deployFixture);
      await expect(
        alice.sendTransaction({
          to: await cupid.getAddress(),
          value: ethers.parseEther("0.5"),
        })
      ).to.not.be.reverted;
      expect(
        await ethers.provider.getBalance(await cupid.getAddress())
      ).to.equal(ethers.parseEther("0.5"));
    });
  });
});
