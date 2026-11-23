const { denied } = require('./accessScope');

const parse = value => typeof value === 'string' ? JSON.parse(value) : value || {};

function scoreRules(match, competition) {
    const config = match.manual_owner_id ? parse(match.manual_config)
        : { ...parse(competition?.scoring_config), ...parse(match.match_setup) };
    const maxSets = Number(config.maxSets || competition?.max_sets || match.max_sets || 5);
    return {
        maxSets,
        regularPoints: Number(config.pointsPerSet || config.regular_set_points || 25),
        decidingPoints: Number(config.decidingSetPoints || config.deciding_set_points || 15),
        winBy: Number(config.win_by || 2)
    };
}

async function loadScoreRules(connection, match) {
    const competition = match.competition_id
        ? (await connection.query('SELECT max_sets,scoring_config FROM competitions WHERE id=?', [match.competition_id])).rows[0]
        : null;
    return scoreRules(match, competition);
}

function isWinningScore(score, set, rules) {
    const target = set === rules.maxSets ? rules.decidingPoints : rules.regularPoints;
    return Math.max(score.home, score.away) >= target && Math.abs(score.home - score.away) >= rules.winBy;
}

function isScoreValue(value) {
    return (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)))
        && Number.isSafeInteger(Number(value)) && Number(value) >= 0;
}

function summarizeSets(sets, rules, status = 409) {
    const wins = { home: 0, away: 0 };
    const needed = Math.ceil(rules.maxSets / 2);
    for (const [index, row] of sets.entries()) {
        const set = index + 1;
        const score = { home: Number(row.home_score), away: Number(row.away_score) };
        if (Number(row.set_number) !== set || set > rules.maxSets || wins.home >= needed || wins.away >= needed
            || ![row.home_score, row.away_score].every(isScoreValue)
            || !isWinningScore(score, set, rules)) {
            throw denied('Completed set scores do not satisfy the match rules', status);
        }
        wins[score.home > score.away ? 'home' : 'away']++;
    }
    return { ...wins, winner: wins.home === needed ? 'home' : wins.away === needed ? 'away' : null };
}

async function readCompletedSets(connection, matchId) {
    return (await connection.query(
        'SELECT set_number,home_score,away_score FROM match_sets WHERE match_id=? AND end_time IS NOT NULL ORDER BY set_number',
        [matchId]
    )).rows;
}

module.exports = { scoreRules, loadScoreRules, isScoreValue, isWinningScore, summarizeSets, readCompletedSets };
