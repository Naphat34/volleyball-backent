const test = require('node:test');
const assert = require('node:assert/strict');
const { scoreRules, summarizeSets } = require('../utils/scoreResultRules');

const set = (number, home, away) => ({ set_number: number, home_score: home, away_score: away });
const rules = scoreRules({ max_sets: 3 });

test('deciding sets use their own target and require a winning margin', () => {
    const firstTwo = [set(1, 25, 20), set(2, 24, 26)];
    assert.throws(() => summarizeSets([...firstTwo, set(3, 15, 14)], rules), /match rules/);
    assert.deepEqual(summarizeSets([...firstTwo, set(3, 17, 15)], rules), { home: 2, away: 1, winner: 'home' });
});

test('final results reject gaps, impossible scores and sets after a winner', () => {
    for (const sets of [
        [set(2, 25, 18)],
        [set(1, 25, -1)],
        [set(1, 25, null)],
        [set(1, 25, 19.5)],
        [set(1, 25, 0), set(2, 25, 0), set(3, 0, 15)]
    ]) {
        assert.throws(() => summarizeSets(sets, rules), /match rules/);
    }
});

test('manual match targets and competition scoring configuration are respected', () => {
    const manual = scoreRules({ manual_owner_id: 1, manual_config: '{"maxSets":1,"decidingSetPoints":11}' });
    const competition = scoreRules({}, { max_sets: 3, scoring_config: '{"regular_set_points":21,"win_by":3}' });
    assert.equal(summarizeSets([set(1, 11, 9)], manual).winner, 'home');
    assert.throws(() => summarizeSets([set(1, 21, 19)], competition), /match rules/);
    assert.equal(summarizeSets([set(1, 21, 18)], competition).home, 1);
});
