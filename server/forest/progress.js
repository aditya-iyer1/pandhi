const { getClient } = require('../db');

async function readProgress() {
  const result = await getClient().execute(
    `WITH play AS (
       SELECT level, SUM(elapsed_ms) AS elapsedMs, SUM(fireboy_deaths) AS kothiDeaths,
              SUM(watergirl_deaths) AS pandhiDeaths
       FROM forest_play_stats GROUP BY level
     ), levels AS (
       SELECT level FROM forest_progress UNION SELECT level FROM play
     )
     SELECT level, best.stars, best.seconds, best.diamonds, best.silver_diamond AS silverDiamond,
            COALESCE(play.elapsedMs, 0) AS elapsedMs,
            COALESCE(play.kothiDeaths, 0) AS kothiDeaths,
            COALESCE(play.pandhiDeaths, 0) AS pandhiDeaths
     FROM levels
     LEFT JOIN forest_progress AS best USING (level)
     LEFT JOIN play USING (level)
     ORDER BY level`
  );
  return result.rows;
}

async function saveResult(result) {
  const { level, stars, seconds, diamonds, silverDiamond } = result;
  await getClient().execute({
    sql: `INSERT INTO forest_progress (level, stars, seconds, diamonds, silver_diamond)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(level) DO UPDATE SET stars = excluded.stars, seconds = excluded.seconds,
            diamonds = excluded.diamonds, silver_diamond = excluded.silver_diamond
          WHERE (excluded.stars, excluded.diamonds, -excluded.seconds) >
                (forest_progress.stars, forest_progress.diamonds, -forest_progress.seconds)`,
    args: [level, stars, seconds, diamonds, silverDiamond],
  });
  return readProgress();
}

async function savePlayStats(roomTicket, snapshot, fireboyIsKothi) {
  const runId = `${roomTicket}/${snapshot.run}`;
  await getClient().batch(snapshot.levels.map((row) => ({
    sql: `INSERT INTO forest_play_stats (run_id, level, elapsed_ms, fireboy_deaths, watergirl_deaths)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(run_id, level) DO UPDATE SET
            elapsed_ms = MAX(forest_play_stats.elapsed_ms, excluded.elapsed_ms),
            fireboy_deaths = MAX(forest_play_stats.fireboy_deaths, excluded.fireboy_deaths),
            watergirl_deaths = MAX(forest_play_stats.watergirl_deaths, excluded.watergirl_deaths)`,
    // Older games always put Kothi in the fireboy column and Pandhi in the watergirl column.
    args: [runId, row.level, row.elapsedMs,
      fireboyIsKothi ? row.fireboyDeaths : row.watergirlDeaths,
      fireboyIsKothi ? row.watergirlDeaths : row.fireboyDeaths],
  })), 'write');
  return readProgress();
}

const inRange = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;
const validLevel = (level) => inRange(level, 32) && level > 0;

function validPlayStats(snapshot) {
  if (!snapshot || typeof snapshot.run !== 'string' || !/^[a-f0-9-]{36}$/.test(snapshot.run)
      || !Array.isArray(snapshot.levels) || snapshot.levels.length < 1 || snapshot.levels.length > 32
      || (snapshot.activeLevel !== null && !validLevel(snapshot.activeLevel))) return false;
  return snapshot.levels.every((row) => row && validLevel(row.level)
    && inRange(row.elapsedMs, 604_800_000) && inRange(row.fireboyDeaths, 100_000)
    && inRange(row.watergirlDeaths, 100_000));
}

function validResult(result) {
  if (!result) return false;
  const { level, stars, seconds, diamonds, silverDiamond } = result;
  return validLevel(level) &&
    Number.isInteger(stars) && stars >= 1 && stars <= 3 &&
    Number.isFinite(seconds) && seconds >= 0 && seconds <= 86_400 &&
    Number.isInteger(diamonds) && diamonds >= 0 && diamonds <= 329 &&
    Number.isInteger(silverDiamond) && silverDiamond >= 0 && silverDiamond <= 2;
}

module.exports = { readProgress, saveResult, validResult, savePlayStats, validPlayStats };
