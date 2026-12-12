const config = require('../config/config');
const { logger } = require('../config/logger');
const { PlayoffSeason } = require('../models');
const nhlService = require('./nhl.service');
const { clinchDateFromGameWeek, isCupDecided, nextWeekContinuesPlayoffs } = require('../utils/playoffEnd');

const MAX_SCHEDULE_WEEKS = 40;

/**
 * Stored clinch date for a season, or null while the playoffs are still open.
 * @param {string} season
 * @returns {Promise<string|null>}
 */
const getEndDate = async (season) => {
  const doc = await PlayoffSeason.findOne({ season }).select('endDate').lean();
  return doc && doc.endDate ? doc.endDate : null;
};

/**
 * Record the clinch date. The first close wins; a later run cannot move it.
 * @param {string} season
 * @param {string} endDate - YYYY-MM-DD
 * @returns {Promise<string|null>}
 */
const closeSeason = async (season, endDate) => {
  const insert = {
    season,
    endDate,
    closedAt: new Date(),
  };
  const { startDate } = config.playoffs;
  if (startDate) {
    insert.startDate = startDate;
  }

  await PlayoffSeason.updateOne({ season }, { $setOnInsert: insert }, { upsert: true });
  return getEndDate(season);
};

/**
 * Ask the NHL whether this season's Cup Final has a winner and, if so, the
 * game date it was clinched. The schedule field `playoffEndDate` is not that
 * date: after the 2026 cup it read 2026-06-15, and in December it is the
 * projected end of the following playoffs.
 *
 * @param {string} season - pool season year, e.g. "2026"
 * @returns {Promise<{ cupDecided: boolean, clinchDate: string|null }>}
 */
const findClinchDate = async (season) => {
  const bracket = await nhlService.getWebApi(`playoff-bracket/${season}`);
  if (!isCupDecided(bracket)) {
    return { cupDecided: false, clinchDate: null };
  }

  const { startDate } = config.playoffs;
  if (!startDate) {
    logger.warn(`Cup is decided for ${season}, but PLAYOFFS_START_DATE is not configured; clinch date was not resolved.`);
    return { cupDecided: true, clinchDate: null };
  }

  let cursor = startDate;
  let clinchDate = null;
  const seen = new Set();

  while (cursor && !seen.has(cursor) && seen.size < MAX_SCHEDULE_WEEKS) {
    seen.add(cursor);
    // Weeks are paged. Each response's nextStartDate is only known after the fetch.
    // eslint-disable-next-line no-await-in-loop
    const schedule = await nhlService.getWebApi(`schedule/${cursor}`);
    const { gameWeek, nextStartDate } = schedule || {};
    const weekClinch = clinchDateFromGameWeek(gameWeek);
    if (weekClinch && (!clinchDate || weekClinch > clinchDate)) {
      clinchDate = weekClinch;
    }
    if (!nextWeekContinuesPlayoffs(cursor, nextStartDate)) {
      break;
    }
    cursor = nextStartDate;
  }

  if (!clinchDate) {
    logger.warn(`Cup is decided for ${season}, but no clinching Cup Final game was found on the schedule.`);
  }

  return { cupDecided: true, clinchDate };
};

module.exports = {
  getEndDate,
  closeSeason,
  findClinchDate,
};
