const { Roster, RosterSnapshot } = require('../models');
const config = require('../config/config');
const { logger } = require('../config/logger');
const playoffSeasonService = require('./playoffSeason.service');
const { planSnapshot, shouldBackfillClinchSnapshot } = require('../utils/playoffEnd');

// Pool scoring rules. Mirrors the frontend `src/utils/points.js` exactly so a
// snapshot's total matches what the leaderboard renders for the same point in
// time.
const calculateSkaterPoints = (goals = 0, assists = 0, otGoals = 0) =>
  (goals || 0) + (assists || 0) + (otGoals || 0);

const calculateGoaliePoints = (wins = 0, shutouts = 0, otl = 0) =>
  ((wins || 0) * 2) + ((shutouts || 0) * 2) + (otl || 0);

const POSITION_ARRAYS = ['center', 'left', 'right', 'defense', 'goalie'];

/**
 * Read the playoff sub-season slice off a populated Player document and
 * compute pool points using the same rules the frontend applies. Mirrors
 * `src/utils/normalizePlayer.js`.
 *
 * @param {Object} player - populated Player document with `stats` set.
 * @returns {number}
 */
const computePlayerPoints = (player) => {
  if (!player) return 0;
  const sub = player.stats?.featuredStats?.playoffs?.subSeason;
  if (!sub) return 0;
  if (player.position === 'G') {
    const otl = player.stats?.otl ?? sub.otLosses ?? 0;
    return calculateGoaliePoints(sub.wins, sub.shutouts, otl);
  }
  return calculateSkaterPoints(sub.goals, sub.assists, sub.otGoals);
};

/**
 * Sum points across every roster slot. The Roster argument must already be
 * populated (center/left/right/defense/goalie are arrays; utility is a single
 * Player ref).
 */
const computeRosterTotals = (roster) => {
  if (!roster) return { points: 0 };
  let points = 0;
  for (const pos of POSITION_ARRAYS) {
    const players = roster[pos];
    if (!Array.isArray(players)) continue;
    for (const player of players) {
      points += computePlayerPoints(player);
    }
  }
  if (roster.utility) {
    points += computePlayerPoints(roster.utility);
  }
  return { points };
};

/**
 * Determine the season string (year of the playoff finals) from config.
 * Falls back to current calendar year, biasing post-summer dates forward.
 */
const inferCurrentSeason = () => {
  const start = config.playoffs?.startDate;
  if (start && /^\d{4}-/.test(start)) {
    return start.slice(0, 4);
  }
  const now = new Date();
  const year = now.getUTCFullYear();
  // Aug-Dec belong to the next NHL season's "year".
  return now.getUTCMonth() >= 7 ? String(year + 1) : String(year);
};

/**
 * Compute "yesterday" in YYYY-MM-DD using UTC. Run at noon ET (16:00 UTC),
 * `now - 24h` is yesterday in both UTC and ET.
 */
const computeYesterdayDate = (referenceDate = new Date()) => {
  const d = new Date(referenceDate.getTime() - 24 * 60 * 60 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

const isValidDateStr = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

const sumPointsOnDate = async (seasonStr, dateStr) => {
  const [row] = await RosterSnapshot.aggregate([
    { $match: { season: seasonStr, date: dateStr } },
    { $group: { _id: null, total: { $sum: '$points' } } },
  ]);
  return row ? row.total : null;
};

const latestSnapshotDateBefore = async (seasonStr, dateStr) => {
  const doc = await RosterSnapshot.findOne({ season: seasonStr, date: { $lt: dateStr } })
    .sort({ date: -1 })
    .select('date')
    .lean();
  return doc ? doc.date : null;
};

const hasSnapshot = async (seasonStr, dateStr) => {
  const doc = await RosterSnapshot.findOne({ season: seasonStr, date: dateStr }).select('_id').lean();
  return Boolean(doc);
};

/**
 * Take a snapshot row per current Roster for the given season+date.
 *
 * Reads totals from the *currently* stored `Player.stats`. Idempotent: running
 * the same season+date twice replaces existing rows. Pass `rejectIfTotalBelow`
 * to refuse the write when the live total has fallen under a prior snapshot
 * (the offseason stat wipe).
 *
 * @param {string} seasonStr
 * @param {string} dateStr
 * @param {{ rejectIfTotalBelow?: number|null }} [opts]
 */
const writeSnapshotForDate = async (seasonStr, dateStr, { rejectIfTotalBelow = null } = {}) => {
  const rosters = await Roster.find({})
    .populate('center')
    .populate('left')
    .populate('right')
    .populate('defense')
    .populate('goalie')
    .populate('utility')
    .populate('owner');

  // Compute totals first; we need them all before we can rank.
  const computed = [];
  for (const roster of rosters) {
    if (!roster.owner) {
      // Orphaned roster (User was deleted out from under it). Skip it
      // rather than write an unattributable snapshot.
      continue;
    }
    const { points } = computeRosterTotals(roster);
    computed.push({
      roster: roster._id,
      owner: roster.owner._id,
      ownerName: roster.owner.name || 'Unknown',
      points,
    });
  }

  const total = computed.reduce((sum, row) => sum + row.points, 0);
  if (!shouldBackfillClinchSnapshot(total, rejectIfTotalBelow)) {
    logger.warn(
      `Skipped snapshot season=${seasonStr} date=${dateStr}: live total ${total} is below prior total ${rejectIfTotalBelow}`
    );
    return { season: seasonStr, date: dateStr, rosters: 0, written: false, points: total };
  }

  // Dense competition rank (1, 2, 2, 4) by points desc.
  computed.sort((a, b) => b.points - a.points);
  let lastPoints = null;
  let lastRank = 0;
  computed.forEach((row, idx) => {
    if (row.points !== lastPoints) {
      lastRank = idx + 1;
      lastPoints = row.points;
    }
    row.rank = lastRank;
  });

  // Idempotent upsert.
  const ops = computed.map((row) => ({
    updateOne: {
      filter: { roster: row.roster, date: dateStr },
      update: {
        $set: {
          season: seasonStr,
          date: dateStr,
          owner: row.owner,
          ownerName: row.ownerName,
          points: row.points,
          rank: row.rank,
        },
      },
      upsert: true,
    },
  }));

  if (ops.length > 0) {
    await RosterSnapshot.bulkWrite(ops, { ordered: false });
  }

  logger.info(`Daily snapshot complete: season=${seasonStr} date=${dateStr} rosters=${computed.length} points=${total}`);

  return { season: seasonStr, date: dateStr, rosters: computed.length, written: true, points: total };
};

/**
 * Daily entry point used by the noon-ET player cache.
 *
 * Writes yesterday, then closes the season when that date is the clinching
 * Cup Final game. A later run that is first to notice the Cup stores the
 * clinch date from the schedule and does not snapshot "today." Once closed,
 * every later call no-ops so a re-run cannot overwrite the final.
 *
 * An explicit `date` still writes while the season is open (manual backfill)
 * and does not by itself close the season.
 *
 * @param {{ season?: string, date?: string }} [opts]
 */
const runDailySnapshot = async ({ season, date } = {}) => {
  const seasonStr = season || inferCurrentSeason();
  const explicitDate = Boolean(date);
  const dateStr = date || computeYesterdayDate();
  if (!isValidDateStr(dateStr)) {
    throw new Error(`Invalid snapshot date "${dateStr}" (expected YYYY-MM-DD)`);
  }

  const storedEnd = await playoffSeasonService.getEndDate(seasonStr);
  let cupDecided = false;
  let clinchDate = null;
  if (!storedEnd && !explicitDate) {
    try {
      const detected = await playoffSeasonService.findClinchDate(seasonStr);
      cupDecided = detected.cupDecided;
      clinchDate = detected.clinchDate;
    } catch (error) {
      logger.warn(`Cup clinch check failed; snapshot will still be written: ${error.message}`);
    }
  }

  const clinchSnapshotExists = clinchDate ? await hasSnapshot(seasonStr, clinchDate) : false;
  const decision = planSnapshot({
    date: dateStr,
    endDate: storedEnd,
    cupDecided,
    clinchDate,
    clinchSnapshotExists,
    explicitDate,
  });

  if (decision.action === 'skip') {
    logger.info(
      `Daily snapshot skipped: season=${seasonStr} date=${dateStr} reason=${decision.reason} endDate=${
        decision.endDate || 'unknown'
      }`
    );
    return {
      season: seasonStr,
      date: dateStr,
      rosters: 0,
      skipped: true,
      reason: decision.reason,
      endDate: decision.endDate || null,
    };
  }

  if (decision.action === 'close') {
    let backfill = null;
    if (decision.backfill) {
      const priorDate = await latestSnapshotDateBefore(seasonStr, decision.endDate);
      const priorTotal = priorDate ? await sumPointsOnDate(seasonStr, priorDate) : null;
      backfill = await writeSnapshotForDate(seasonStr, decision.endDate, { rejectIfTotalBelow: priorTotal });
    }
    const endDate = await playoffSeasonService.closeSeason(seasonStr, decision.endDate);
    logger.info(
      `Playoff snapshots closed: season=${seasonStr} endDate=${endDate} backfilled=${Boolean(backfill && backfill.written)}`
    );
    return {
      season: seasonStr,
      date: decision.endDate,
      rosters: backfill ? backfill.rosters : 0,
      skipped: !backfill || !backfill.written,
      closed: true,
      endDate,
    };
  }

  const written = await writeSnapshotForDate(seasonStr, decision.date);
  if (decision.action === 'write-and-close') {
    const endDate = await playoffSeasonService.closeSeason(seasonStr, decision.endDate);
    logger.info(`Playoff snapshots closed: season=${seasonStr} endDate=${endDate}`);
    return { ...written, closed: true, endDate };
  }
  return written;
};

/**
 * Slim time-series payload for the chart. Returns one row per roster with a
 * dense `points` array aligned to `dates`. Missing days for a given roster are
 * carried forward from the prior day so the line stays continuous.
 */
const getTimeseries = async ({ season, from, to } = {}) => {
  if (!season) {
    throw new Error('season is required');
  }

  const endDate = await playoffSeasonService.getEndDate(season);
  let cap = to || null;
  if (endDate && (!cap || endDate < cap)) {
    cap = endDate;
  }
  const filter = { season };
  if (from || cap) {
    filter.date = {};
    if (from) filter.date.$gte = from;
    if (cap) filter.date.$lte = cap;
  }

  const docs = await RosterSnapshot.find(filter).sort({ date: 1 }).lean();

  const dateSet = new Set();
  const rosterMap = new Map(); // rosterId -> { owner, ownerName, byDate: Map<date, points> }
  for (const doc of docs) {
    dateSet.add(doc.date);
    const key = String(doc.roster);
    if (!rosterMap.has(key)) {
      rosterMap.set(key, {
        rosterId: key,
        owner: String(doc.owner),
        ownerName: doc.ownerName,
        byDate: new Map(),
      });
    }
    rosterMap.get(key).byDate.set(doc.date, doc.points);
  }

  const dates = [...dateSet].sort();
  const series = [...rosterMap.values()].map(({ rosterId, owner, ownerName, byDate }) => {
    let last = 0;
    const points = dates.map((d) => {
      if (byDate.has(d)) {
        last = byDate.get(d);
      }
      return last;
    });
    return { rosterId, owner, ownerName, points };
  });

  return { season, dates, series, endDate };
};

const getStandingsAtDate = async ({ season, date } = {}) => {
  if (!season) throw new Error('season is required');
  if (!isValidDateStr(date)) throw new Error(`Invalid date "${date}"`);
  const endDate = await playoffSeasonService.getEndDate(season);
  if (endDate && date > endDate) return [];
  const docs = await RosterSnapshot.find({ season, date })
    .sort({ rank: 1, points: -1 })
    .lean();
  return docs.map((d) => ({
    rosterId: String(d.roster),
    owner: String(d.owner),
    ownerName: d.ownerName,
    points: d.points,
    rank: d.rank,
    playersRemaining: d.playersRemaining ?? null,
  }));
};

const listAvailableDates = async ({ season } = {}) => {
  if (!season) throw new Error('season is required');
  const endDate = await playoffSeasonService.getEndDate(season);
  const filter = { season };
  if (endDate) filter.date = { $lte: endDate };
  const dates = await RosterSnapshot.distinct('date', filter);
  return { dates: dates.sort(), endDate };
};

module.exports = {
  computePlayerPoints,
  computeRosterTotals,
  inferCurrentSeason,
  computeYesterdayDate,
  runDailySnapshot,
  getTimeseries,
  getStandingsAtDate,
  listAvailableDates,
};
