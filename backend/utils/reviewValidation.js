const { readCompletedSets, summarizeSets, loadScoreRules } = require('./scoreResultRules');
const {denied}=require('./accessScope');
async function validateScore(c,match) {
    const sets = await readCompletedSets(c, match.id);
    const { home, away, winner: side } = summarizeSets(sets, await loadScoreRules(c, match));
    if (!side) throw denied('Match result is incomplete',409);
    if(Number(match.home_set_score)!==home||Number(match.away_set_score)!==away)throw denied('Match total and completed sets disagree',409);
    const winner = match[side + '_team_id'];
    if(!winner||String(match.winner_team_id)!==String(winner))throw denied('Winner does not match the completed sets',409);
    return {home,away,sets};
}
module.exports={validateScore};
