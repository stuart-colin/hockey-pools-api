const {
  clinchDateFromGameWeek,
  isClinchedCupFinalGame,
  isCupDecided,
  nextWeekContinuesPlayoffs,
  planSnapshot,
  shouldBackfillClinchSnapshot,
} = require('../../../src/utils/playoffEnd');

const cupFinalSeries = (overrides) => ({
  playoffRound: 4,
  topSeedTeam: { abbrev: 'CAR' },
  bottomSeedTeam: { abbrev: 'VGK' },
  topSeedWins: 0,
  bottomSeedWins: 0,
  ...overrides,
});

describe('isCupDecided', () => {
  it('is decided when the Cup Final has a winning team', () => {
    const bracket = { series: [cupFinalSeries({ topSeedWins: 4, bottomSeedWins: 2, winningTeamId: 12 })] };
    expect(isCupDecided(bracket)).toBe(true);
  });

  it('is decided from win counts when winningTeamId is absent', () => {
    const bracket = { series: [cupFinalSeries({ topSeedWins: 4, bottomSeedWins: 3 })] };
    expect(isCupDecided(bracket)).toBe(true);
  });

  it('stays open through an unfinished final and through earlier rounds', () => {
    expect(isCupDecided({ series: [cupFinalSeries({ topSeedWins: 3, bottomSeedWins: 3 })] })).toBe(false);
    expect(isCupDecided({ series: [cupFinalSeries({ topSeedTeam: null, bottomSeedTeam: null })] })).toBe(false);
    expect(
      isCupDecided({
        series: [
          { playoffRound: 3, topSeedWins: 4, bottomSeedWins: 0, winningTeamId: 6, topSeedTeam: {}, bottomSeedTeam: {} },
        ],
      })
    ).toBe(false);
  });
});

describe('clinchDateFromGameWeek', () => {
  const clinchingGame = {
    gameType: 3,
    seriesStatus: { round: 4, neededToWin: 4, topSeedWins: 4, bottomSeedWins: 2, gameNumberOfSeries: 6 },
  };

  it('uses the schedule game date of the clinching Cup Final game', () => {
    const gameWeek = [
      { date: '2026-06-13', games: [] },
      { date: '2026-06-14', games: [clinchingGame] },
      { date: '2026-06-15', games: [] },
    ];
    expect(clinchDateFromGameWeek(gameWeek)).toBe('2026-06-14');
  });

  it('ignores games that have not clinched the Cup', () => {
    expect(
      isClinchedCupFinalGame({ gameType: 3, seriesStatus: { round: 4, neededToWin: 4, topSeedWins: 3, bottomSeedWins: 2 } })
    ).toBe(false);
    expect(isClinchedCupFinalGame({ gameType: 2, seriesStatus: { round: 4, topSeedWins: 4, bottomSeedWins: 0 } })).toBe(
      false
    );
    expect(
      clinchDateFromGameWeek([
        {
          date: '2026-05-20',
          games: [{ gameType: 3, seriesStatus: { round: 3, neededToWin: 4, topSeedWins: 4, bottomSeedWins: 1 } }],
        },
      ])
    ).toBeNull();
  });
});

describe('nextWeekContinuesPlayoffs', () => {
  it('follows the next playoff week and stops at the jump into next season', () => {
    expect(nextWeekContinuesPlayoffs('2026-06-07', '2026-06-14')).toBe(true);
    expect(nextWeekContinuesPlayoffs('2026-06-14', '2026-09-13')).toBe(false);
    expect(nextWeekContinuesPlayoffs('2026-06-14', null)).toBe(false);
  });
});

describe('planSnapshot', () => {
  const open = {
    endDate: null,
    cupDecided: false,
    clinchDate: null,
    clinchSnapshotExists: false,
    explicitDate: false,
  };

  it('writes yesterday while the Cup is undecided', () => {
    expect(planSnapshot({ ...open, date: '2026-05-12' })).toEqual({ action: 'write', date: '2026-05-12' });
  });

  it('writes the clinch date and then closes when that is the day just played', () => {
    expect(
      planSnapshot({
        ...open,
        date: '2026-06-14',
        cupDecided: true,
        clinchDate: '2026-06-14',
      })
    ).toEqual({ action: 'write-and-close', date: '2026-06-14', endDate: '2026-06-14' });
  });

  it('closes on the clinch date without writing when a later run is first to notice', () => {
    expect(
      planSnapshot({
        ...open,
        date: '2026-12-11',
        cupDecided: true,
        clinchDate: '2026-06-14',
        clinchSnapshotExists: true,
      })
    ).toEqual({ action: 'close', endDate: '2026-06-14', backfill: false });
  });

  it('backfills the clinch date when that snapshot was never written', () => {
    expect(
      planSnapshot({
        ...open,
        date: '2026-06-16',
        cupDecided: true,
        clinchDate: '2026-06-14',
        clinchSnapshotExists: false,
      })
    ).toEqual({ action: 'close', endDate: '2026-06-14', backfill: true });
  });

  it('does not close the day before the clinch', () => {
    expect(
      planSnapshot({
        ...open,
        date: '2026-06-13',
        cupDecided: true,
        clinchDate: '2026-06-14',
      })
    ).toEqual({ action: 'write', date: '2026-06-13' });
  });

  it('skips the write when the Cup is over but the clinch date could not be resolved', () => {
    expect(planSnapshot({ ...open, date: '2026-06-15', cupDecided: true, clinchDate: null })).toEqual({
      action: 'skip',
      reason: 'cup-decided-date-unknown',
    });
  });

  it('does not write again once an end date is stored', () => {
    expect(
      planSnapshot({
        ...open,
        date: '2026-06-14',
        endDate: '2026-06-14',
        explicitDate: true,
        cupDecided: true,
        clinchDate: '2026-06-14',
      })
    ).toEqual({ action: 'skip', reason: 'closed', endDate: '2026-06-14' });
  });
});

describe('shouldBackfillClinchSnapshot', () => {
  it('allows the first capture and refuses a total that has fallen', () => {
    expect(shouldBackfillClinchSnapshot(27854, null)).toBe(true);
    expect(shouldBackfillClinchSnapshot(27854, 27635)).toBe(true);
    expect(shouldBackfillClinchSnapshot(770, 27854)).toBe(false);
  });
});
