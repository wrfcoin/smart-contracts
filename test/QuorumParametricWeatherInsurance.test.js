'use strict';

const { expect } = require('chai');
const { ethers } = require('hardhat');
const { loadFixture, time } = require('@nomicfoundation/hardhat-network-helpers');

const id = (text) => ethers.keccak256(ethers.toUtf8Bytes(text));
const DAY = 86_400n;
const PAYOUT = ethers.parseEther('10');
const WIND = id('wind_gust_cm_s');
const STATIONS = ['a', 'b', 'c'].map((s) => id(`station-${s}`));

describe('QuorumParametricWeatherInsurance', function () {
  async function base() {
    const [sponsor, beneficiary, relayer] = await ethers.getSigners();
    const oracle = await (await ethers.getContractFactory('MockOracleExportBundle')).deploy();
    const start = BigInt(await time.latest()) + DAY;
    const terms = {
      oracle: await oracle.getAddress(),
      sponsor: sponsor.address,
      beneficiary: beneficiary.address,
      type: WIND,
      stations: STATIONS,
      threshold: 2_000n,
      start,
      end: start + DAY,
      bucket: start + DAY / 2n,
      unlock: start + 2n * DAY,
      expiry: start + 5n * DAY,
      maxAge: DAY,
      span: 3_600n,
      payout: PAYOUT,
    };
    return { sponsor, beneficiary, relayer, oracle, terms };
  }

  async function deploy(terms, value = PAYOUT) {
    const factory = await ethers.getContractFactory('QuorumParametricWeatherInsurance');
    return factory.deploy(
      terms.oracle, terms.sponsor, terms.beneficiary, terms.type, terms.stations, terms.threshold,
      terms.start, terms.end, terms.bucket, terms.unlock, terms.expiry, terms.maxAge, terms.span,
      terms.payout, { value },
    );
  }

  async function fixture() {
    const ctx = await base();
    return { ...ctx, policy: await deploy(ctx.terms) };
  }

  const reading = (terms, i, value, over = {}) => ({
    sourceChainId: '111',
    height: 1n,
    stateRoot: ethers.ZeroHash,
    stationId: STATIONS[i],
    measurementType: WIND,
    stationKey: ethers.ZeroHash,
    valueScaled100: value,
    obsUtc: terms.bucket,
    merkleProof: [],
    ...over,
  });
  const readings = (terms, values, over = {}) => values.map((v, i) => reading(terms, i, v, over));
  const SIGS = [[], [], []];

  it('pays the beneficiary once when the median reaches the threshold', async function () {
    const { policy, terms, beneficiary, relayer } = await loadFixture(fixture);
    await time.increaseTo(terms.unlock);
    const rows = readings(terms, [9_000n, 2_000n, 100n]);
    await expect(policy.connect(relayer).settle(rows, SIGS)).to.changeEtherBalance(beneficiary, PAYOUT);
    expect(await policy.settledMedian()).to.equal(2_000n);
    await expect(policy.settle(rows, SIGS)).to.be.revertedWithCustomError(policy, 'AlreadySettled');
    await time.increaseTo(terms.expiry + 1n);
    await expect(policy.refundAfterExpiry()).to.be.revertedWithCustomError(policy, 'AlreadySettled');
  });

  it('one extreme station cannot trigger the policy', async function () {
    const { policy, terms } = await loadFixture(fixture);
    await time.increaseTo(terms.unlock);
    await expect(policy.settle(readings(terms, [99_999n, 1_999n, 0n]), SIGS))
      .to.be.revertedWithCustomError(policy, 'BelowThreshold').withArgs(1_999n);
  });

  it('checking the readings directly on the oracle first does not stop the payout', async function () {
    const { policy, terms, oracle, sponsor, beneficiary, relayer } = await loadFixture(fixture);
    await time.increaseTo(terms.unlock);
    const rows = readings(terms, [3_000n, 3_000n, 3_000n]);
    for (const caller of [sponsor, relayer]) {
      for (const row of rows) {
        const data = oracle.interface.encodeFunctionData('verify', [row, []]);
        await (await caller.sendTransaction({ to: await oracle.getAddress(), data })).wait();
      }
    }
    await expect(policy.settle(rows, SIGS)).to.changeEtherBalance(beneficiary, PAYOUT);
  });

  it('two policies on the same readings both pay', async function () {
    const { policy, terms, beneficiary } = await loadFixture(fixture);
    const second = await deploy(terms);
    await time.increaseTo(terms.unlock);
    const rows = readings(terms, [3_000n, 3_000n, 3_000n]);
    await expect(policy.settle(rows, SIGS)).to.changeEtherBalance(beneficiary, PAYOUT);
    await expect(second.settle(rows, SIGS)).to.changeEtherBalance(beneficiary, PAYOUT);
  });

  it('one silent station means no payout and a refund to the sponsor', async function () {
    const { policy, terms, sponsor } = await loadFixture(fixture);
    await time.increaseTo(terms.unlock);
    await expect(policy.settle(readings(terms, [9_000n, 9_000n]), SIGS.slice(0, 2)))
      .to.be.revertedWithCustomError(policy, 'InvalidStationCount');
    await time.increaseTo(terms.expiry + 1n);
    await expect(policy.refundAfterExpiry()).to.changeEtherBalance(sponsor, PAYOUT);
  });

  it('refuses readings that do not match the policy', async function () {
    const { policy, terms, oracle } = await loadFixture(fixture);
    await time.increaseTo(terms.unlock);
    const values = [3_000n, 3_000n, 3_000n];
    const cases = [
      [readings(terms, values, { sourceChainId: '888' }), 'WrongSourceChain'],
      [readings(terms, values, { measurementType: id('rain') }), 'WrongMeasurementType'],
      [readings(terms, values, { stationId: id('stranger') }), 'UnauthorizedStation'],
      [readings(terms, values, { stationId: STATIONS[0] }), 'DuplicateStationId'],
      [readings(terms, values, { obsUtc: terms.start - 1n }), 'OutsideCoverageWindow'],
      [readings(terms, values, { obsUtc: terms.end + 1n }), 'OutsideCoverageWindow'],
      [readings(terms, values, { obsUtc: terms.bucket + terms.span + 1n }), 'MismatchedObservationBucket'],
    ];
    for (const [rows, error] of cases) {
      await expect(policy.settle(rows, SIGS), error).to.be.revertedWithCustomError(policy, error);
    }
    await expect(policy.settle(readings(terms, values).slice(0, 2), SIGS.slice(0, 2)))
      .to.be.revertedWithCustomError(policy, 'InvalidStationCount');
    await oracle.setRejected(STATIONS[2], true);
    await expect(policy.settle(readings(terms, values), SIGS))
      .to.be.revertedWithCustomError(policy, 'InvalidOracleProof');
  });

  it('settles only between the unlock time and expiry, and refunds only after expiry', async function () {
    const { policy, terms, sponsor, relayer } = await loadFixture(fixture);
    const rows = readings(terms, [3_000n, 3_000n, 3_000n]);
    await expect(policy.settle(rows, SIGS)).to.be.revertedWithCustomError(policy, 'DisputeWindowOpen');
    await time.setNextBlockTimestamp(terms.expiry);
    await expect(policy.refundAfterExpiry()).to.be.revertedWithCustomError(policy, 'PolicyNotExpired');
    await time.increaseTo(terms.expiry + 1n);
    await expect(policy.settle(rows, SIGS)).to.be.revertedWithCustomError(policy, 'PolicyExpired');
    await expect(policy.connect(relayer).refundAfterExpiry()).to.changeEtherBalance(sponsor, PAYOUT);
    await expect(policy.refundAfterExpiry()).to.be.revertedWithCustomError(policy, 'AlreadyRefunded');
  });

  it('returns only the surplus to the sponsor, and only after settlement', async function () {
    const { terms, sponsor } = await loadFixture(base);
    const policy = await deploy(terms, PAYOUT + 5n);
    await expect(policy.withdrawSurplus()).to.be.revertedWithCustomError(policy, 'PolicyActive');
    await time.increaseTo(terms.unlock);
    await policy.settle(readings(terms, [3_000n, 3_000n, 3_000n]), SIGS);
    await expect(policy.withdrawSurplus()).to.changeEtherBalance(sponsor, 5n);
    await expect(policy.withdrawSurplus()).to.be.revertedWithCustomError(policy, 'NoSurplus');
    await expect(sponsor.sendTransaction({ to: await policy.getAddress(), value: 1n }))
      .to.be.revertedWithCustomError(policy, 'PolicyTerminal');
  });

  it('a beneficiary that refuses payment cannot lock the collateral', async function () {
    const { terms, sponsor } = await loadFixture(base);
    const refuser = await (await ethers.getContractFactory('RejectingBeneficiary')).deploy();
    const policy = await deploy({ ...terms, beneficiary: await refuser.getAddress() });
    await time.increaseTo(terms.unlock);
    await expect(policy.settle(readings(terms, [3_000n, 3_000n, 3_000n]), SIGS))
      .to.be.revertedWithCustomError(policy, 'TransferFailed');
    await time.increaseTo(terms.expiry + 1n);
    await expect(policy.refundAfterExpiry()).to.changeEtherBalance(sponsor, PAYOUT);
  });

  it('refuses unsafe terms at deployment', async function () {
    const { terms } = await loadFixture(base);
    const bad = [
      [{ stations: STATIONS.slice(0, 1) }, 'odd stations 3..15'],
      [{ stations: [...STATIONS, id('d')] }, 'odd stations 3..15'],
      [{ stations: [STATIONS[0], STATIONS[0], STATIONS[1]] }, 'duplicate eligible station'],
      [{ end: terms.start }, 'bad window'],
      [{ bucket: terms.end + 1n }, 'bad targetBucket'],
      [{ unlock: terms.end - 1n }, 'unlock<windowEnd'],
      [{ expiry: terms.unlock }, 'bad expiry'],
      [{ payout: PAYOUT + 1n }, 'escrow<payout'],
    ];
    for (const [over, message] of bad) {
      await expect(deploy({ ...terms, ...over }), message).to.be.revertedWith(message);
    }
  });
});
