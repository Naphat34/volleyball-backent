const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers/postgresHarness');

process.env.DB_PROVIDER = 'postgres';

function response() {
    return {
        code: 200,
        set() { return this; },
        status(code) { this.code = code; return this; },
        sendStatus(code) { return this.status(code); },
        json(data) { this.data = data; return this; }
    };
}

test('fixed iPads follow verified teams through all side changes and reset for the next match', async () => {
    const { db, close } = await setup();
    try {
        const bench = require('../controllers/benchStationController');
        const matches = require('../controllers/matchController');
        const raise = error => { if (error) throw error; };
        await db.query("INSERT INTO teams(id,name,code) VALUES (11,'Home','HOME'),(22,'Away','AWAY')");
        for (const id of [101, 102]) {
            await db.query('INSERT INTO matches(id,location,court_number,home_team_id,away_team_id,match_number) VALUES (?, ?, ?, 11, 22, ?)',
                [id, 'Gym', '1', id]);
        }
        const roster = {
            home: { name: 'Home', players: [{ id: 61, number: 1, first_name: 'Home player', birth_date: '2009-01-01' }] },
            away: { name: 'Away', players: [{ id: 62, number: 2, first_name: 'Away player' }] }
        };
        await db.query('UPDATE matches SET match_setup=? WHERE id=101', [JSON.stringify(roster)]);
        async function live(id, revision, isHomeLeft, workflowStep = 'LINEUP') {
            await db.query('UPDATE matches SET first_serve_team_id=11,live_state=? WHERE id=?',
                [JSON.stringify({ isHomeLeft, courtStationRevision: revision, workflowStep, matchSignatures: { referee1: 'private' } }), id]);
        }
        async function desk(action, id = 101) {
            const res = response();
            await bench.desk({ body: { action }, params: { matchId: id } }, res, raise);
            return res;
        }
        async function device(token, method, station, body) {
            const headers = { 'X-Bench-Device': token, 'X-Bench-Assignment': station?.assignment, 'X-Court-Revision': station?.revision };
            const req = { body, params: {}, get: key => headers[key], app: { get: () => null } };
            const res = response();
            let allowed = false;
            await bench.device(req, res, error => { raise(error); allowed = true; });
            if (allowed) await bench[method](req, res, raise);
            return { req, res };
        }
        const status = async token => (await device(token, 'status')).res.data;
        const deskStatus = async () => {
            const res = response();
            await bench.deskStatus({ params: { matchId: 101 } }, res, raise);
            return res.data;
        };
        const { A, B } = (await desk('setup')).data.devices;
        assert.equal((await device('invalid', 'status')).res.code, 401);
        assert.equal((await status(A)).matchId, undefined);
        assert.equal((await deskStatus()).stations.A.online, true);
        assert.deepEqual((await deskStatus()).stations.B, { online: false, lastSeen: null });
        assert.equal((await desk('send')).code, 409);
        await live(101, 'initial', true);
        const pins = (await desk('send')).data;
        const a = await status(A);
        const b = await status(B);
        assert.equal(a.teamName, 'Home');
        assert.equal(b.teamName, 'Away');
        assert.equal(a.teamId, undefined);
        assert.equal((await device(A, 'access', a)).res.code, 409);
        assert.equal((await device(A, 'unlock', a, { pin: pins.awayPin })).res.code, 403);
        assert.equal((await device(A, 'unlock', a, { pin: pins.homePin })).res.code, 200);
        assert.equal((await device(B, 'unlock', b, { pin: pins.awayPin })).res.code, 200);
        assert.equal((await status(A)).teamId, 11);
        assert.equal((await status(B)).teamId, 22);
        assert.deepEqual((await desk('send')).data, pins);
        assert.equal((await status(A)).verified, true);
        const home = await device(A, 'access', await status(A));
        await bench.data(home.req, home.res, raise);
        assert.equal(home.res.data.roster.home.players[0].id, 61);
        assert.equal(home.res.data.roster.away, undefined);
        assert.equal(home.res.data.roster.home.players[0].birth_date, undefined);
        assert.equal(home.res.data.state.matchSignatures, undefined);

        await live(101, 'next-set', false);
        const swapped = await status(A);
        assert.equal(swapped.teamId, 22);
        assert.equal((await status(B)).teamId, 11);
        const lastSeen = Date.now() - 11_000;
        await db.query('UPDATE bench_stations SET a_last_seen_ms=? WHERE match_id=101', [lastSeen]);
        const presence = await deskStatus();
        assert.equal(presence.homeSide, 'B');
        assert.equal(presence.awayVerified, true);
        assert.deepEqual(presence.stations.A, { online: false, lastSeen });
        assert.equal(presence.stations.B.online, true);
        await status(A);
        assert.equal((await deskStatus()).stations.A.online, true);
        assert.equal((await device(A, 'access', a)).res.code, 409);
        const away = await device(A, 'access', swapped);
        await bench.data(away.req, away.res, raise);
        assert.equal(away.res.data.roster.away.players[0].id, 62);
        assert.equal(away.res.data.roster.home, undefined);
        const request = await device(A, 'access', swapped, { team_id: 11, request_type: 'TIMEOUT' });
        await matches.createRequest(request.req, request.res);
        assert.equal(request.res.code, 403);
        request.req.body.team_id = 22;
        const sent = response();
        await matches.createRequest(request.req, sent);
        assert.equal(sent.code, 200);
        assert.ok(sent.data.requestId);

        await live(101, 'mid-decider', true, 'SERVING');
        assert.equal((await status(A)).teamId, 11);
        assert.equal((await status(B)).teamId, 22);
        const stale = response();
        await matches.createRequest(request.req, stale);
        assert.equal(stale.code, 409);

        await live(102, 'next-match', false);
        assert.equal((await desk('send', 102)).code, 409);
        await db.query("UPDATE matches SET status='completed' WHERE id=101");
        assert.equal((await status(A)).matchId, undefined);
        assert.equal((await desk('send', 102)).code, 200);
        assert.equal((await status(A)).teamName, 'Away');
        assert.equal((await status(A)).verified, false);
        assert.equal((await device(A, 'unlock', swapped, { pin: pins.awayPin })).res.code, 409);
    } finally {
        await close();
    }
});
