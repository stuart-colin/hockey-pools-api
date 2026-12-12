const mongoose = require('mongoose');
const { toJSON } = require('../plugins');

// One document per pool season. `endDate` is the NHL date of the clinching
// Cup Final game, set by the daily snapshot job the first time it can see a
// winner. Reads and later snapshot runs stop at that date.
const playoffSeasonSchema = mongoose.Schema(
  {
    season: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    startDate: {
      type: String,
      trim: true,
      match: /^\d{4}-\d{2}-\d{2}$/,
    },
    endDate: {
      type: String,
      required: true,
      trim: true,
      match: /^\d{4}-\d{2}-\d{2}$/,
    },
    closedAt: {
      type: Date,
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

playoffSeasonSchema.plugin(toJSON);

/**
 * @typedef PlayoffSeason
 */
const PlayoffSeason = mongoose.model('PlayoffSeason', playoffSeasonSchema);

module.exports = PlayoffSeason;
