// Stanley Cup series are best-of-7. The bracket payload often omits neededToWin.
const WINS_TO_CLINCH = 4;

// A gap longer than this means the schedule has left the playoffs. Round breaks
// are a few days; the nextStartDate after the Cup jumps months into next season.
const MAX_PLAYOFF_WEEK_GAP_DAYS = 21;

const daysBetween = (fromDate, toDate) => {
  const from = Date.parse(`${fromDate}T00:00:00Z`);
  const to = Date.parse(`${toDate}T00:00:00Z`);
  return Math.round((to - from) / (24 * 60 * 60 * 1000));
};

/**
 * True when the Stanley Cup Final series in a playoff-bracket payload has a winner.
 * Later rounds exist before their teams are filled, so both clubs must be present.
 */
const isCupDecided = (bracket) => {
  const series = bracket && Array.isArray(bracket.series) ? bracket.series : [];
  const cupFinal = series.find((item) => Number(item.playoffRound) === 4);
  if (!cupFinal || !cupFinal.topSeedTeam || !cupFinal.bottomSeedTeam) return false;
  if (cupFinal.winningTeamId) return true;
  const needed = Number(cupFinal.neededToWin) || WINS_TO_CLINCH;
  return (cupFinal.topSeedWins || 0) >= needed || (cupFinal.bottomSeedWins || 0) >= needed;
};

const isClinchedCupFinalGame = (game) => {
  if (!game || Number(game.gameType) !== 3) return false;
  const series = game.seriesStatus;
  if (!series || Number(series.round) !== 4) return false;
  const needed = Number(series.neededToWin) || WINS_TO_CLINCH;
  return (series.topSeedWins || 0) >= needed || (series.bottomSeedWins || 0) >= needed;
};

/** Latest game date in one schedule week on which the Cup Final was clinched. */
const clinchDateFromGameWeek = (gameWeek) => {
  let clinchDate = null;
  (gameWeek || []).forEach((day) => {
    const games = day && Array.isArray(day.games) ? day.games : [];
    const clinched = games.some(isClinchedCupFinalGame);
    if (clinched && day.date && (!clinchDate || day.date > clinchDate)) {
      clinchDate = day.date;
    }
  });
  return clinchDate;
};

/**
 * NHL schedule weeks chain through nextStartDate. Follow it through the
 * playoffs, and stop when the next page jumps to the following season.
 */
const nextWeekContinuesPlayoffs = (weekStart, nextStartDate) => {
  if (!weekStart || !nextStartDate) return false;
  const gap = daysBetween(weekStart, nextStartDate);
  return gap > 0 && gap <= MAX_PLAYOFF_WEEK_GAP_DAYS;
};

/**
 * Decide what the daily snapshot job should do.
 *
 * `date` is the day about to be recorded (yesterday, for the cron). The Cup
 * clinch date comes from the schedule, not from "whenever this job notices."
 * Once `endDate` is stored, nothing is written again — a later re-run would
 * replace the final with whatever the player cache holds now.
 */
const planSnapshot = ({ date, endDate, cupDecided, clinchDate, clinchSnapshotExists, explicitDate }) => {
  if (endDate) {
    return { action: 'skip', reason: 'closed', endDate };
  }
  if (!explicitDate && cupDecided && !clinchDate) {
    return { action: 'skip', reason: 'cup-decided-date-unknown' };
  }
  if (!explicitDate && clinchDate && date > clinchDate) {
    return {
      action: 'close',
      endDate: clinchDate,
      backfill: !clinchSnapshotExists,
    };
  }
  if (!explicitDate && clinchDate && date === clinchDate) {
    return { action: 'write-and-close', date, endDate: clinchDate };
  }
  return { action: 'write', date };
};

/**
 * A catch-up write of the clinch date is safe only while pool points have not
 * fallen. After the NHL rolls playoff stats, the live total drops and writing
 * would replace the final with the wiped numbers.
 */
const shouldBackfillClinchSnapshot = (currentTotal, priorTotal) => {
  if (priorTotal == null) return true;
  return currentTotal >= priorTotal;
};

module.exports = {
  WINS_TO_CLINCH,
  MAX_PLAYOFF_WEEK_GAP_DAYS,
  daysBetween,
  isCupDecided,
  isClinchedCupFinalGame,
  clinchDateFromGameWeek,
  nextWeekContinuesPlayoffs,
  planSnapshot,
  shouldBackfillClinchSnapshot,
};
