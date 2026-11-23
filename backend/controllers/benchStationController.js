const { createHash, createHmac, randomUUID, timingSafeEqual } = require('node:crypto');
const jwt = require('jsonwebtoken');
const db = require('../config/db');
const { getJwtSecret } = require('../config/security');
const { sqlDialect } = require('../utils/sqlDialect');
const scorer = require('./scorerController');
const requests = require('./matchController');
const { isStationPaused } = require('./courtStationController');

const secret = createHmac('sha256', getJwtSecret()).update('bench-station').digest();
const audience = 'bench-device';
const presenceTimeoutMs = 10_000;
const heartbeatIntervalMs = 1_500;
const noStore = res => res.set('Cache-Control', 'no-store');
const pinFor = (assignment, team) => String(createHmac('sha256', secret)
    .update(`pin:${assignment}:${team}`).digest().readUInt32BE(0) % 100000000).padStart(8, '0');
const safePlayer = player => Object.fromEntries([
    'id', 'number', 'first_name', 'last_name', 'first_name_th', 'last_name_th', 'first_name_en', 'last_name_en',
    'role', 'position', 'playing_position', 'is_captain', 'is_libero', 'is_libero1', 'is_libero2', 'is_playing'
].map(key => [key, player[key]]));
const parse = value => typeof value === 'string' ? JSON.parse(value) : value || {};
const closed = match => !match?.id || ['completed', 'cancelled', 'finished'].includes(match.status)
    || parse(match.live_state).workflowStep === 'MATCH_FINISHED';

function courtKey(match) {
    const venue = match.stadium_id ? `stadium:${match.stadium_id}` : match.location?.trim().toLowerCase();
    return venue && createHash('sha256').update(JSON.stringify([venue, match.court_number?.trim() || ''])).digest('hex');
}

exports.deskStatus = async (req, res, next) => {
    try {
        noStore(res);
        const now = Date.now();
        const match = (await db.query(`SELECT m.id,m.status,m.live_state,m.stadium_id,m.location,m.court_number,
            EXISTS (SELECT 1 FROM scorer_offline_sessions s WHERE s.match_id=m.id AND s.released=0 AND s.expires_at>?) AS offline
            FROM matches m WHERE m.id=?`, [now, req.params.matchId])).rows[0];
        if (!match) return res.sendStatus(404);
        const key = courtKey(match);
        const row = key && (await db.query(`SELECT match_id,home_verified,away_verified,a_last_seen_ms,b_last_seen_ms
            FROM bench_stations WHERE court_key=?`, [key])).rows[0];
        const live = parse(match.live_state);
        const assigned = Boolean(row && String(row.match_id) === String(match.id) && !closed(match));
        const stations = Object.fromEntries(['A', 'B'].map(side => {
            const lastSeen = Number(row?.[side.toLowerCase() + '_last_seen_ms']) || null;
            return [side, { online: lastSeen !== null && now - lastSeen < presenceTimeoutMs, lastSeen }];
        }));
        res.json({ assigned, stations, homeSide: assigned ? (live.isHomeLeft ? 'A' : 'B') : undefined,
            paused: assigned && (Boolean(Number(match.offline)) || isStationPaused(live)),
            homeVerified: assigned && Boolean(Number(row.home_verified)), awayVerified: assigned && Boolean(Number(row.away_verified)) });
    } catch (error) { next(error); }
};

exports.desk = async (req, res, next) => {
    let connection;
    try {
        noStore(res);
        connection = await db.connect();
        await connection.beginTransaction();
        const match = (await connection.query('SELECT * FROM matches WHERE id=? FOR UPDATE', [req.params.matchId])).rows[0];
        if (!match) return res.sendStatus(404);
        const key = courtKey(match);
        if (!key) return res.status(409).json({ error: 'Set the match venue before configuring bench iPads' });
        const action = req.body.action;
        if (!['setup', 'send'].includes(action)) return res.sendStatus(400);
        await connection.query(sqlDialect(
            'INSERT IGNORE INTO bench_stations (court_key,setup_key) VALUES (?,?)',
            'INSERT INTO bench_stations (court_key,setup_key) VALUES (?,?) ON CONFLICT (court_key) DO NOTHING'
        ), [key, randomUUID()]);
        const court = (await connection.query('SELECT * FROM bench_stations WHERE court_key=? FOR UPDATE', [key])).rows[0];
        const sameMatch = String(court.match_id) === String(match.id);
        if (action === 'send') {
            const live = parse(match.live_state);
            if (closed(match) || !match.home_team_id || !match.away_team_id || !match.first_serve_team_id
                || typeof live.isHomeLeft !== 'boolean' || !live.courtStationRevision || live.workflowStep === 'COIN_TOSS') {
                return res.status(409).json({ error: 'Save the coin toss and court sides before sending the match' });
            }
            if (!sameMatch && court.match_id) {
                const current = (await connection.query('SELECT id,status,live_state FROM matches WHERE id=?', [court.match_id])).rows[0];
                if (!closed(current)) return res.status(409).json({ error: 'Another active match is assigned to this court' });
            }
            if (!sameMatch) {
                court.assignment_id = randomUUID();
                await connection.query('UPDATE bench_stations SET match_id=?,assignment_id=?,home_verified=FALSE,away_verified=FALSE WHERE court_key=?',
                    [match.id, court.assignment_id, key]);
            }
        }
        await connection.commit();
        if (action === 'send') {
            return res.json({
                homePin: pinFor(court.assignment_id, 'home'),
                awayPin: pinFor(court.assignment_id, 'away'),
                homeSide: parse(match.live_state).isHomeLeft ? 'A' : 'B'
            });
        }
        return res.json({ devices: Object.fromEntries(['A', 'B'].map(side => [side, jwt.sign(
            { court: key, setup: court.setup_key, side }, secret, { audience }
        )])) });
    } catch (error) {
        next(error);
    } finally {
        if (connection) {
            await connection.rollback().catch(() => {});
            connection.release();
        }
    }
};

async function readDevice(req) {
    let device;
    try {
        device = jwt.verify(req.get('X-Bench-Device'), secret, { audience, algorithms: ['HS256'] });
    } catch {
        return null;
    }
    if (!['A', 'B'].includes(device?.side)) return null;
    const court = (await db.query('SELECT * FROM bench_stations WHERE court_key=? AND setup_key=?',
        [device.court, device.setup])).rows[0];
    if (!court) return null;
    const match = court.match_id && (await db.query(`SELECT m.*, h.name AS home_name, a.name AS away_name,
        EXISTS (SELECT 1 FROM scorer_offline_sessions s WHERE s.match_id=m.id AND s.released=0 AND s.expires_at>?) AS offline
        FROM matches m LEFT JOIN teams h ON h.id=m.home_team_id LEFT JOIN teams a ON a.id=m.away_team_id
        WHERE m.id=?`, [Date.now(), court.match_id])).rows[0];
    if (closed(match)) return { device, court };
    const live = parse(match.live_state);
    if (typeof live.isHomeLeft !== 'boolean' || !live.courtStationRevision) return { device, court };
    const team = live.isHomeLeft === (device.side === 'A') ? 'home' : 'away';
    return { device, court, match, live, team, revision: live.courtStationRevision,
        verified: Boolean(Number(court[team + '_verified'])), paused: Boolean(Number(match.offline)) || isStationPaused(live) };
}

exports.watchMatch = async token => {
    const station = await readDevice({ get: () => token });
    return station?.match?.id;
};

exports.device = async (req, res, next) => {
    try {
        noStore(res);
        const station = await readDevice(req);
        if (!station) return res.sendStatus(401);
        req.bench = station;
        next();
    } catch (error) { next(error); }
};

exports.status = async (req, res, next) => {
    try {
        const { device, court, match, team, revision, verified, paused } = req.bench;
        const column = device.side === 'A' ? 'a_last_seen_ms' : 'b_last_seen_ms';
        const now = Date.now();
        const cutoff = now - heartbeatIntervalMs;
        if (!court[column] || Number(court[column]) <= cutoff) {
            await db.query(`UPDATE bench_stations SET ${column}=? WHERE court_key=? AND setup_key=?
                AND (${column} IS NULL OR ${column}<=?)`, [now, device.court, device.setup, cutoff]);
        }
        res.json({ side: device.side, matchId: match?.public_id, matchNumber: match?.match_number,
            teamName: match?.[team + '_name'], verified, paused, revision, assignment: match ? court.assignment_id : undefined,
            teamId: verified && !paused ? match[team + '_team_id'] : undefined });
    } catch (error) { next(error); }
};

const currentAssignment = (req, station) => station.match && !station.paused
    && req.get('X-Bench-Assignment') === station.court.assignment_id && req.get('X-Court-Revision') === station.revision;

exports.unlock = async (req, res, next) => {
    try {
        const station = req.bench;
        if (!currentAssignment(req, station)) return res.sendStatus(409);
        const { pin } = req.body;
        if (typeof pin !== 'string' || !/^\d{8}$/.test(pin)) return res.sendStatus(400);
        const { court, team, match, revision } = station;
        if (!timingSafeEqual(Buffer.from(pin), Buffer.from(pinFor(court.assignment_id, team)))) return res.sendStatus(403);
        const liveRevision = sqlDialect("JSON_UNQUOTE(JSON_EXTRACT(live_state, '$.courtStationRevision'))",
            "(live_state::jsonb ->> 'courtStationRevision')");
        const update = await db.query(`UPDATE bench_stations SET ${team}_verified=TRUE WHERE court_key=? AND assignment_id=?
            AND EXISTS (SELECT 1 FROM matches WHERE id=? AND ${liveRevision}=? AND status NOT IN ('completed','cancelled','finished'))`,
        [court.court_key, court.assignment_id, match.id, revision]);
        return (update.affectedRows ?? update.rowCount) ? res.json({ verified: true }) : res.sendStatus(409);
    } catch (error) { next(error); }
};

exports.access = (req, res, next) => {
    const station = req.bench;
    if (!currentAssignment(req, station) || !station.verified) return res.sendStatus(409);
    const { match, team, revision, court } = station;
    req.params.matchId = match.id;
    req.stationTeamId = match[team + '_team_id'];
    req.stationRevision = revision;
    req.stationPairing = { benchCourt: court.court_key, assignment: court.assignment_id };
    next();
};

function capture(handler, req) {
    let status = 200;
    return new Promise((resolve, reject) => {
        const response = { status(code) { status = code; return this; }, json(data) {
            if (status >= 400) reject(Object.assign(new Error('Unable to load bench data'), { status }));
            else resolve(data);
        } };
        Promise.resolve(handler(req, response)).catch(reject);
    });
}

exports.data = async (req, res, next) => {
    try {
        const { match, team, revision, court, live } = req.bench;
        const [roster, lineups, pending] = await Promise.all([
            capture(scorer.getMatchRosterData, req), capture(scorer.getMatchLineup, req), capture(requests.getPendingRequests, req)
        ]);
        const latest = await readDevice(req);
        if (!latest?.verified || !currentAssignment(req, latest)) return res.sendStatus(409);
        const state = Object.fromEntries(['score', 'workflowStep', 'timeouts', 'challenges', 'substitutions', 'subTracker',
            'serverUpdatedAt', 'updatedAt', 'isHomeLeft', 'servingTeam'].map(key => [key, live[key]]));
        state.matchData = { currentSet: live.matchData?.currentSet };
        state[team + 'Lineup'] = Array.isArray(live[team + 'Lineup'])
            ? live[team + 'Lineup'].map(player => player && typeof player === 'object' ? safePlayer(player) : player) : undefined;
        state[team + 'LiberoSwaps'] = live[team + 'LiberoSwaps'];
        res.json({
            match: { id: match.id, public_id: match.public_id, status: match.status, current_set: match.current_set, gender: match.gender,
                has_challenge: match.has_challenge, first_serve_team_id: match.first_serve_team_id,
                home_team_id: match.home_team_id, away_team_id: match.away_team_id,
                home_team_name: match.home_name, away_team_name: match.away_name },
            state, roster: { [team]: { players: (roster[team]?.players || roster[team + 'Roster'] || []).map(safePlayer) } },
            lineup: lineups.filter(lineup => String(lineup.team_id) === String(req.stationTeamId)).map(lineup => ({
                team_id: lineup.team_id, lineup: lineup.lineup.map(player => player ? safePlayer(player) : null)
            })),
            pending, revision, assignment: court.assignment_id
        });
    } catch (error) { next(error); }
};

exports.cancel = async (req, res, next) => {
    try {
        const key = req.params.requestId;
        if (!/^\d+$/.test(key)) return res.sendStatus(404);
        return requests.updateRequest(req, res);
    } catch (error) { next(error); }
};
