const { loadScoreRules, summarizeSets } = require('../utils/scoreResultRules');
const { denied } = require('../utils/accessScope');
const {attachScheduleSources} = require('../utils/workflowSchedule');
const { assertAdminRecordingPolicy } = require('../utils/adminRecordingPolicy');
const { sqlDialect } = require('../utils/sqlDialect');
const { normalizeMatchSchedule } = require('../utils/matchSchedule');
const db = require('../config/db');
const { writeAuditLog } = require('../utils/auditLogger');
const { roleHasPermission } = require('../config/permissions');
const { attachDashboardSummaries } = require('../utils/matchDashboard');
const { applyMatchSetup } = require('../utils/matchSetup');
const { stationWriteGuard, stationGuardParams } = require('./courtStationController');

const refereeRequestTypes = new Set(['TIMEOUT', 'SUBSTITUTION', 'CHALLENGE']);

function refereeRequestView(request) {
    const { id, request_type, team_name, team_name_th, team_name_en, details } = request;
    const view = { id, request_type, team_name, team_name_th, team_name_en, details: {} };
    if (request_type === 'SUBSTITUTION' && Array.isArray(details?.pairs)) {
        view.details.pairs = details.pairs.map(pair => ({
            outPlayer: { number: pair?.outPlayer?.number },
            inPlayer: { number: pair?.inPlayer?.number }
        }));
    }
    if (request_type === 'CHALLENGE') {
        view.details.reason = details?.reason;
        view.details.lastAction = details?.lastAction;
    }
    return view;
}

// Helper: สลับทีมสำหรับ Round Robin
const rotateTeams = (teams) => {
    if (teams.length <= 1) return teams;
    const newTeams = [...teams];
    const firstTeam = newTeams[0];
    const remainingTeams = newTeams.slice(1);
    const lastTeam = remainingTeams.pop();
    return [firstTeam, lastTeam, ...remainingTeams];
};

// Helper: แปลงค่าว่างให้เป็น NULL เพื่อไม่ให้ Database Error
const parseNullableInt = (val) => {
    if (val === '' || val === null || val === undefined) return null;
    return parseInt(val, 10);
};

const parseNullableString = (val) => {
    if (val === '' || val === null || val === undefined) return null;
    return val;
};

const parseNullableJson = (val) => {
    if (val === '' || val === null || val === undefined) return null;
    if (typeof val === 'object') return JSON.stringify(val);
    return val;
};

const normalizeSetScores = (setScores) => {
    if (setScores === '' || setScores === null || setScores === undefined) return [];
    const parsed = typeof setScores === 'string' ? JSON.parse(setScores) : setScores;
    if (!Array.isArray(parsed)) {
        const error = new Error('Set scores must be an array');
        error.statusCode = 400;
        throw error;
    }

    return parsed.map((setScore) => {
        if (typeof setScore !== 'string' || !/^\d+\s*-\s*\d+$/.test(setScore.trim())) {
            const error = new Error('Set scores must use home-away format');
            error.statusCode = 400;
            throw error;
        }

        const [homePoints, awayPoints] = String(setScore).split('-').map((point) => Number.parseInt(point.trim(), 10));
        if (homePoints === awayPoints) {
            const error = new Error('Set scores cannot be tied');
            error.statusCode = 400;
            throw error;
        }
        return { homePoints, awayPoints, label: `${homePoints}-${awayPoints}` };
    });
};

const parseRequestDetails = (details) => {
    if (!details) return null;
    if (typeof details === 'object') return details;
    try {
        return JSON.parse(details);
    } catch {
        return null;
    }
};

const parseNullableBool = (val) => {
    if (val === '' || val === null || val === undefined) return null;
    return val === true || val === 'true';
};

const normalizeTimeValue = (val) => {
    if (val === '' || val === null || val === undefined) return null;
    const text = String(val).trim();
    const timeMatch = text.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!timeMatch) return val;

    const hours = Number(timeMatch[1]);
    const minutes = Number(timeMatch[2]);
    const seconds = timeMatch[3] === undefined ? 0 : Number(timeMatch[3]);
    if (hours > 23 || minutes > 59 || seconds > 59) return val;

    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
};

const normalizeMatchDateAndTime = (body) => {
    const normalized = { ...body };
    const rawStartTime = normalized.start_time;

    if (rawStartTime !== '' && rawStartTime !== null && rawStartTime !== undefined) {
        const text = String(rawStartTime).trim();
        const dateTimeMatch = text.match(/^(\d{4}-\d{2}-\d{2})[T\s](\d{1,2}:\d{2}(?::\d{2})?)/);

        if (dateTimeMatch) {
            if (!normalized.match_date) {
                normalized.match_date = dateTimeMatch[1];
            }
            normalized.start_time = normalizeTimeValue(dateTimeMatch[2]);
        } else {
            normalized.start_time = normalizeTimeValue(rawStartTime);
        }
    }

    return normalized;
};

const parseFieldValue = (field, val) => {
    if (val === '' || val === null || val === undefined) return null;

    if (field === 'start_time') {
        return normalizeTimeValue(val);
    }

    // Integer fields
    if ([
        'home_team_id', 'away_team_id', 'competition_id', 'match_number',
        'winner_team_id', 'stadium_id', 'team_a_score', 'team_b_score',
        'referee_1_id', 'referee_2_id', 'scorer_id', 'assistant_scorer_id',
        'line_judge_1_id', 'line_judge_2_id', 'line_judge_3_id', 'line_judge_4_id',
        'category', 'age_group_id', 'first_serve_team_id', 'left_side_team_id'
    ].includes(field)) {
        return parseInt(val, 10);
    }

    // JSON / JSONB fields
    if (['set_scores', 'home_lineup', 'away_lineup', 'live_state', 'match_state'].includes(field)) {
        return parseNullableJson(val);
    }

    // Boolean fields
    if (field === 'has_challenge') {
        return parseNullableBool(val);
    }

    // Text / Character fields
    return val;
};

const ensureTeamsRegisteredForCompetition = async (competitionId, homeTeamId, awayTeamId) => {
    const compId = parseNullableInt(competitionId);
    const teamIds = [parseNullableInt(homeTeamId), parseNullableInt(awayTeamId)].filter(Boolean);

    if (!compId || teamIds.length < 2) return;
    if (teamIds[0] === teamIds[1]) {
        const error = new Error('Home team and away team must be different');
        error.statusCode = 400;
        throw error;
    }

    const uniqueTeamIds = [...new Set(teamIds)];
    const placeholders = uniqueTeamIds.map(() => '?').join(', ');
    const result = await db.query(
        `SELECT team_id FROM team_entries
         WHERE competition_id = ?
           AND team_id IN (${placeholders})
           AND status = 'approved'`,
        [compId, ...uniqueTeamIds]
    );

    const registeredIds = new Set((result.rows || []).map(row => Number(row.team_id)));
    const missingTeamIds = uniqueTeamIds.filter(id => !registeredIds.has(Number(id)));
    if (missingTeamIds.length > 0) {
        const error = new Error('Selected teams are not registered for this competition category');
        error.statusCode = 400;
        throw error;
    }
};

const ensureMatchCategoryMatchesCompetition = async (competitionId, gender, ageGroupId) => {
    const compId = parseNullableInt(competitionId);
    if (!compId) return;

    const result = await db.query(
        'SELECT gender, age_group_id FROM competitions WHERE id = ?',
        [compId]
    );
    const competition = result.rows[0];
    if (!competition) {
        const error = new Error('Competition not found');
        error.statusCode = 404;
        throw error;
    }

    if (gender && competition.gender && String(gender) !== String(competition.gender)) {
        const error = new Error('Match gender does not match the selected competition');
        error.statusCode = 400;
        throw error;
    }

    const matchAgeGroupId = parseNullableInt(ageGroupId);
    const competitionAgeGroupId = parseNullableInt(competition.age_group_id);
    if (matchAgeGroupId && competitionAgeGroupId && matchAgeGroupId !== competitionAgeGroupId) {
        const error = new Error('Match age group does not match the selected competition');
        error.statusCode = 400;
        throw error;
    }
};

module.exports = {

    async getAllMatches(req, res) {
        try {
            const result = await db.query(sqlDialect(`
                SELECT
                    m.id, m.public_id, m.match_setup, m.competition_id, c.title as competition_name, c.title_th as competition_name_th, c.title_en as competition_name_en, m.round_name,
                    m.start_time as raw_start_time, wm.phase AS workflow_phase, m.result_type, m.forfeit_reason, m.location, venue.name_th AS location_th, venue.name_en AS location_en, m.status, m.vis_state, m.live_state,
                    m.match_number, m.pool_name, m.gender,
                    COALESCE(ms.home_set_score, m.home_set_score) AS home_set_score,
                    COALESCE(ms.away_set_score, m.away_set_score) AS away_set_score,
                    COALESCE(ms.set_scores, m.set_scores) AS set_scores,
                    m.city, m.category, m.age_group_id, ag.name as age_group_name, m.match_date, COALESCE(c.max_sets, m.max_sets, 5) as max_sets,

                    m.home_team_id,
                    t1.name as home_team, t1.name_th AS home_team_name_th, t1.name_en AS home_team_name_en, t1.code as home_team_code,
                    t1.logo_url as home_team_logo_url,

                    m.away_team_id,
                    t2.name as away_team, t2.name_th AS away_team_name_th, t2.name_en AS away_team_name_en, t2.code as away_team_code,
                    t2.logo_url as away_team_logo_url
                FROM matches m
                LEFT JOIN teams t1 ON m.home_team_id = t1.id
                LEFT JOIN teams t2 ON m.away_team_id = t2.id
                LEFT JOIN competitions c ON m.competition_id = c.id
                LEFT JOIN competition_workflow_matches wm ON wm.match_id=m.id
                LEFT JOIN stadiums venue ON venue.id = COALESCE(m.stadium_id, c.stadium_id)
                    AND (NULLIF(TRIM(m.location), '') IS NULL OR TRIM(m.location) IN (venue.name, venue.name_th, venue.name_en))
                LEFT JOIN age_groups ag ON ag.id = COALESCE(m.age_group_id, c.age_group_id)
                LEFT JOIN (
                    SELECT
                        match_id,
                        SUM(CASE WHEN home_score > away_score THEN 1 ELSE 0 END) AS home_set_score,
                        SUM(CASE WHEN away_score > home_score THEN 1 ELSE 0 END) AS away_set_score,
                        CONCAT(
                            '[',
                            GROUP_CONCAT(CONCAT('"', home_score, '-', away_score, '"') ORDER BY set_number ASC SEPARATOR ','),
                            ']'
                        ) AS set_scores
                    FROM match_sets WHERE end_time IS NOT NULL
                    GROUP BY match_id
                ) ms ON ms.match_id = m.id
                WHERE m.manual_owner_id IS NULL
                ORDER BY
                    m.start_time DESC,
                    m.id DESC
            `, `
                SELECT
                    m.id, m.public_id, m.match_setup, m.competition_id, c.title as competition_name, c.title_th as competition_name_th, c.title_en as competition_name_en, m.round_name,
                    m.start_time as raw_start_time, wm.phase AS workflow_phase, m.result_type, m.forfeit_reason, m.location, venue.name_th AS location_th, venue.name_en AS location_en, m.status, m.vis_state, m.live_state,
                    m.match_number, m.pool_name, m.gender,
                    COALESCE(ms.home_set_score, m.home_set_score) AS home_set_score,
                    COALESCE(ms.away_set_score, m.away_set_score) AS away_set_score,
                    COALESCE(ms.set_scores, m.set_scores) AS set_scores,
                    m.city, m.category, m.age_group_id, ag.name as age_group_name, m.match_date, COALESCE(c.max_sets, m.max_sets, 5) as max_sets,

                    m.home_team_id,
                    t1.name as home_team, t1.name_th AS home_team_name_th, t1.name_en AS home_team_name_en, t1.code as home_team_code,
                    t1.logo_url as home_team_logo_url,

                    m.away_team_id,
                    t2.name as away_team, t2.name_th AS away_team_name_th, t2.name_en AS away_team_name_en, t2.code as away_team_code,
                    t2.logo_url as away_team_logo_url
                FROM matches m
                LEFT JOIN teams t1 ON m.home_team_id = t1.id
                LEFT JOIN teams t2 ON m.away_team_id = t2.id
                LEFT JOIN competitions c ON m.competition_id = c.id
                LEFT JOIN competition_workflow_matches wm ON wm.match_id=m.id
                LEFT JOIN stadiums venue ON venue.id = COALESCE(m.stadium_id, c.stadium_id)
                    AND (NULLIF(TRIM(m.location), '') IS NULL OR TRIM(m.location) IN (venue.name, venue.name_th, venue.name_en))
                LEFT JOIN age_groups ag ON ag.id = COALESCE(m.age_group_id, c.age_group_id)
                LEFT JOIN (
                    SELECT
                        match_id,
                        SUM(CASE WHEN home_score > away_score THEN 1 ELSE 0 END) AS home_set_score,
                        SUM(CASE WHEN away_score > home_score THEN 1 ELSE 0 END) AS away_set_score,
                        CONCAT(
                            '[',
                            string_agg(CONCAT('"', home_score, '-', away_score, '"'), ',' ORDER BY set_number ASC),
                            ']'
                        ) AS set_scores
                    FROM match_sets WHERE end_time IS NOT NULL
                    GROUP BY match_id
                ) ms ON ms.match_id = m.id
                WHERE m.manual_owner_id IS NULL
                ORDER BY
                    m.start_time DESC,
                    m.id DESC
            `));

            const normalizedRows = result.rows.map(row => ({ ...normalizeMatchSchedule(row), status: row.status ? row.status.toLowerCase() : row.status }));
            res.json(await attachScheduleSources(db, await attachDashboardSummaries(db, normalizedRows)));
        } catch (err) {
            console.error("Get All Matches Error:", err);
            res.status(500).json({ error: err.message });
        }
    },

    // ==========================================
    // 1. READ: ดึงข้อมูลแมตช์
    // ==========================================
    async getMatchesByCompetition(req, res) {
        const { competitionId } = req.params;
        try {
            const result = await db.query(sqlDialect(`
                SELECT
                    m.id, m.public_id, m.match_setup, m.competition_id, m.round_name,
                    m.start_time as raw_start_time, wm.phase AS workflow_phase, m.result_type, m.forfeit_reason, m.location, venue.name_th AS location_th, venue.name_en AS location_en, m.status,
                    m.match_number, m.pool_name, m.gender,
                    m.home_set_score, m.away_set_score, m.set_scores,
                    m.city, m.category, m.age_group_id, ag.name as age_group_name, m.match_date, COALESCE(c.max_sets, m.max_sets, 5) as max_sets,

                    m.home_team_id,
                    t1.name as home_team, t1.name_th AS home_team_name_th, t1.name_en AS home_team_name_en, t1.code as home_team_code,
                    t1.name as team_a_name, t1.code as team_a_code,
                    t1.logo_url as home_team_logo_url,

                    m.away_team_id,
                    t2.name as away_team, t2.name_th AS away_team_name_th, t2.name_en AS away_team_name_en, t2.code as away_team_code,
                    t2.name as team_b_name, t2.code as team_b_code,
                    t2.logo_url as away_team_logo_url
                FROM matches m
                LEFT JOIN teams t1 ON m.home_team_id = t1.id
                LEFT JOIN teams t2 ON m.away_team_id = t2.id
                LEFT JOIN competitions c ON m.competition_id = c.id
                LEFT JOIN competition_workflow_matches wm ON wm.match_id=m.id
                LEFT JOIN stadiums venue ON venue.id = COALESCE(m.stadium_id, c.stadium_id)
                    AND (NULLIF(TRIM(m.location), '') IS NULL OR TRIM(m.location) IN (venue.name, venue.name_th, venue.name_en))
                LEFT JOIN age_groups ag ON ag.id = COALESCE(m.age_group_id, c.age_group_id)
                LEFT JOIN (
                    SELECT
                        match_id,
                        SUM(CASE WHEN home_score > away_score THEN 1 ELSE 0 END) AS home_set_score,
                        SUM(CASE WHEN away_score > home_score THEN 1 ELSE 0 END) AS away_set_score,
                        CONCAT(
                            '[',
                            GROUP_CONCAT(CONCAT('"', home_score, '-', away_score, '"') ORDER BY set_number ASC SEPARATOR ','),
                            ']'
                        ) AS set_scores
                    FROM match_sets
                    GROUP BY match_id
                ) ms ON ms.match_id = m.id
                WHERE m.competition_id = ?
                ORDER BY
                    CASE
                        WHEN m.match_number REGEXP '^[0-9]+$' THEN CAST(m.match_number AS SIGNED)
                        ELSE 9999
                    END ASC,
                    m.id ASC
            `, `
                SELECT
                    m.id, m.public_id, m.match_setup, m.competition_id, m.round_name,
                    m.start_time as raw_start_time, wm.phase AS workflow_phase, m.result_type, m.forfeit_reason, m.location, venue.name_th AS location_th, venue.name_en AS location_en, m.status,
                    m.match_number, m.pool_name, m.gender,
                    m.home_set_score, m.away_set_score, m.set_scores,
                    m.city, m.category, m.age_group_id, ag.name as age_group_name, m.match_date, COALESCE(c.max_sets, m.max_sets, 5) as max_sets,

                    m.home_team_id,
                    t1.name as home_team, t1.name_th AS home_team_name_th, t1.name_en AS home_team_name_en, t1.code as home_team_code,
                    t1.name as team_a_name, t1.code as team_a_code,
                    t1.logo_url as home_team_logo_url,

                    m.away_team_id,
                    t2.name as away_team, t2.name_th AS away_team_name_th, t2.name_en AS away_team_name_en, t2.code as away_team_code,
                    t2.name as team_b_name, t2.code as team_b_code,
                    t2.logo_url as away_team_logo_url
                FROM matches m
                LEFT JOIN teams t1 ON m.home_team_id = t1.id
                LEFT JOIN teams t2 ON m.away_team_id = t2.id
                LEFT JOIN competitions c ON m.competition_id = c.id
                LEFT JOIN competition_workflow_matches wm ON wm.match_id=m.id
                LEFT JOIN stadiums venue ON venue.id = COALESCE(m.stadium_id, c.stadium_id)
                    AND (NULLIF(TRIM(m.location), '') IS NULL OR TRIM(m.location) IN (venue.name, venue.name_th, venue.name_en))
                LEFT JOIN age_groups ag ON ag.id = COALESCE(m.age_group_id, c.age_group_id)
                LEFT JOIN (
                    SELECT
                        match_id,
                        SUM(CASE WHEN home_score > away_score THEN 1 ELSE 0 END) AS home_set_score,
                        SUM(CASE WHEN away_score > home_score THEN 1 ELSE 0 END) AS away_set_score,
                        CONCAT(
                            '[',
                            string_agg(CONCAT('"', home_score, '-', away_score, '"'), ',' ORDER BY set_number ASC),
                            ']'
                        ) AS set_scores
                    FROM match_sets
                    GROUP BY match_id
                ) ms ON ms.match_id = m.id
                WHERE m.competition_id = ?
                ORDER BY
                    CASE
                        WHEN CAST(m.match_number AS text) ~ '^[0-9]+$' THEN CAST(m.match_number AS bigint)
                        ELSE 9999
                    END ASC,
                    m.id ASC
            `), [competitionId]);

            const normalizedRows = result.rows.map(row => {
                let match_date = row.match_date;
                let start_time_str = null;
                const rawStart = row.raw_start_time;

                if (rawStart) {
                    const dateObj = new Date(rawStart);
                    if (!isNaN(dateObj.getTime())) {
                        try {
                            if (typeof rawStart === 'string' && rawStart.includes('T')) {
                                const parts = rawStart.split('T');
                                match_date = parts[0];
                                start_time_str = parts[1].substring(0, 5);
                            } else {
                                const year = dateObj.getFullYear();
                                const month = String(dateObj.getMonth() + 1).padStart(2, '0');
                                const day = String(dateObj.getDate()).padStart(2, '0');
                                match_date = `${year}-${month}-${day}`;

                                const hours = String(dateObj.getHours()).padStart(2, '0');
                                const minutes = String(dateObj.getMinutes()).padStart(2, '0');
                                start_time_str = `${hours}:${minutes}`;
                            }
                        } catch (e) {
                            start_time_str = String(rawStart);
                        }
                    } else {
                        start_time_str = String(rawStart);
                    }
                }

                // Delete temporary raw field to keep payload clean
                delete row.raw_start_time;

                return {
                    ...row,
                    match_date,
                    start_time: start_time_str,
                    status: row.status ? row.status.toLowerCase() : row.status
                };
            });
            res.json(await attachScheduleSources(db, normalizedRows.map(row => applyMatchSetup(row))));
        } catch (err) {
            console.error("Get Matches Error:", err);
            res.status(500).json({ error: err.message });
        }
    },

    // ==========================================
    // 2. CREATE: สร้างแมตช์ใหม่ (Manual)
    // ==========================================
    async createMatch(req, res) {
        try { assertAdminRecordingPolicy(req.user, req.body); }
        catch (error) { return res.status(error.statusCode).json({ error: error.message }); }
        // Validation
        if (!req.body.competition_id) {
            return res.status(400).json({ error: "Competition ID is required" });
        }

        try {
            const workflow=await require('../utils/competitionWorkflowStore').read(db,req.body.competition_id);
            if(workflow&&workflow.state.status!=='draft')return res.status(409).json({error:'รายการนี้จัดคู่ผ่าน workflow แล้ว กรุณาใช้หน้ารอบและสาย'});
            const fields = [
                'home_team_id', 'away_team_id', 'start_time', 'location', 'status',
                'home_set_score', 'away_set_score', 'competition_id', 'match_number',
                'pool_name', 'round_name', 'winner_team_id', 'gender', 'set_scores',
                'home_lineup', 'away_lineup', 'home_libero', 'away_libero', 'stadium_id',
                'court_number', 'team_a_score', 'team_b_score', 'referee_1_id', 'referee_2_id',
                'scorer_id', 'assistant_scorer_id', 'line_judge_1_id', 'line_judge_2_id',
                'line_judge_3_id', 'line_judge_4_id', 'rr_name', 'rr_country', 'rr_code',
                'rc_name', 'rc_country', 'rc_code', 'assistant_scorer_name',
                'assistant_scorer_country', 'assistant_scorer_code', 'td_name',
                'td_country', 'td_code', 'rd_name', 'rd_country', 'rd_code',
                'live_state', 'city', 'match_date', 'category', 'age_group_id', 'match_state',
                'first_serve_team_id', 'left_side_team_id', 'country',
                'scorer_name', 'scorer_country', 'scorer_code', 'has_challenge'
            ];

            const columns = [];
            const placeholders = [];
            const params = [];
            let index = 1;

            const bodyWithDefaults = normalizeMatchDateAndTime(req.body);
            if (bodyWithDefaults.status === undefined || bodyWithDefaults.status === '') bodyWithDefaults.status = 'scheduled';
            if (bodyWithDefaults.home_set_score === undefined || bodyWithDefaults.home_set_score === '') bodyWithDefaults.home_set_score = 0;
            if (bodyWithDefaults.away_set_score === undefined || bodyWithDefaults.away_set_score === '') bodyWithDefaults.away_set_score = 0;
            if (bodyWithDefaults.set_scores === undefined || bodyWithDefaults.set_scores === '') bodyWithDefaults.set_scores = [];
            if (bodyWithDefaults.round_name === undefined || bodyWithDefaults.round_name === '') {
                return res.status(400).json({ error: "Round name is required" });
            }
            bodyWithDefaults.age_group_id = bodyWithDefaults.age_group_id || bodyWithDefaults.category;
            bodyWithDefaults.category = bodyWithDefaults.category || bodyWithDefaults.age_group_id;

            await ensureTeamsRegisteredForCompetition(
                bodyWithDefaults.competition_id,
                bodyWithDefaults.home_team_id,
                bodyWithDefaults.away_team_id
            );
            await ensureMatchCategoryMatchesCompetition(
                bodyWithDefaults.competition_id,
                bodyWithDefaults.gender,
                bodyWithDefaults.age_group_id
            );

            for (const field of fields) {
                if (bodyWithDefaults[field] !== undefined) {
                    params.push(parseFieldValue(field, bodyWithDefaults[field]));
                    columns.push(field);
                    placeholders.push(`$${index}`);
                    index++;
                }
            }

            const query = sqlDialect(`INSERT INTO matches (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`, `INSERT INTO matches (${columns.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING id`);
            const result = await db.query(query, params);
            const insertedId = result.insertId || result.rows?.[0]?.id;
            if (insertedId) {
                const insertedMatch = await db.query('SELECT * FROM matches WHERE id = ?', [insertedId]);
                return res.json(insertedMatch.rows[0]);
            }
            res.json(result.rows[0]);
        } catch (err) {
            console.error("Create Match Error:", err);
            res.status(err.status || err.statusCode || 500).json({ error: err.statusCode ? err.message : "Database Error: " + err.message });
        }
    },

    // ==========================================
    // 3. UPDATE: แก้ไขข้อมูลแมตช์
    // ==========================================
    async updateMatch(req, res) {
        const { id } = req.params;

        try {
            await require('../utils/competitionWorkflowStore').assertMetadata(db,id,req.body);
            const beforeResult = await db.query('SELECT * FROM matches WHERE id = ?', [id]);
            if (beforeResult.rows.length === 0) {
                return res.status(404).json({ error: "Match not found" });
            }

            const fields = [
                'home_team_id', 'away_team_id', 'start_time', 'location', 'status',
                'home_set_score', 'away_set_score', 'competition_id', 'match_number',
                'pool_name', 'round_name', 'winner_team_id', 'gender', 'set_scores',
                'home_lineup', 'away_lineup', 'home_libero', 'away_libero', 'stadium_id',
                'court_number', 'team_a_score', 'team_b_score', 'referee_1_id', 'referee_2_id',
                'scorer_id', 'assistant_scorer_id', 'line_judge_1_id', 'line_judge_2_id',
                'line_judge_3_id', 'line_judge_4_id', 'rr_name', 'rr_country', 'rr_code',
                'rc_name', 'rc_country', 'rc_code', 'assistant_scorer_name',
                'assistant_scorer_country', 'assistant_scorer_code', 'td_name',
                'td_country', 'td_code', 'rd_name', 'rd_country', 'rd_code',
                'live_state', 'city', 'match_date', 'category', 'age_group_id', 'match_state',
                'first_serve_team_id', 'left_side_team_id', 'country',
                'scorer_name', 'scorer_country', 'scorer_code', 'has_challenge'
            ];

            assertAdminRecordingPolicy(req.user, req.body, beforeResult.rows[0]);
            if(req.body.competition_id!==undefined&&String(req.body.competition_id)!==String(beforeResult.rows[0].competition_id)){
                const reviewed=await db.query('SELECT id FROM match_reviews WHERE match_id=? LIMIT 1',[id]);
                if(reviewed.rows.length)return res.status(409).json({error:'Competition cannot change after a review submission'});
            }
            const updates = [];
            const params = [];
            let index = 1;

            if (req.body.round_name !== undefined && req.body.round_name === '') {
                return res.status(400).json({ error: "Round name cannot be empty" });
            }

            const bodyWithAgeGroup = {
                ...normalizeMatchDateAndTime(req.body),
                age_group_id: req.body.age_group_id || req.body.category,
                category: req.body.category || req.body.age_group_id
            };

            await ensureTeamsRegisteredForCompetition(
                bodyWithAgeGroup.competition_id,
                bodyWithAgeGroup.home_team_id,
                bodyWithAgeGroup.away_team_id
            );
            await ensureMatchCategoryMatchesCompetition(
                bodyWithAgeGroup.competition_id,
                bodyWithAgeGroup.gender,
                bodyWithAgeGroup.age_group_id
            );

            for (const field of fields) {
                if (bodyWithAgeGroup[field] !== undefined) {
                    params.push(parseFieldValue(field, bodyWithAgeGroup[field]));
                    updates.push(`${field} = $${index}`);
                    index++;
                }
            }

            if (updates.length > 0) {
                params.push(id);
                const query = `UPDATE matches SET ${updates.join(', ')} WHERE id = $${index}`;
                await db.query(query, params);

                const afterResult = await db.query('SELECT * FROM matches WHERE id = ?', [id]);
                await writeAuditLog(req, 'match.update', 'match', id, {
                    before: beforeResult.rows[0],
                    after: afterResult.rows[0],
                    changes: bodyWithAgeGroup
                });

                // ส่งเหตุการณ์ผ่าน Socket.io
                const io = req.app.get('io');
                if (io) {
                    io.to(`match_${id}`).emit('match_updated', { id });
                }
            }

            res.json({ message: "Match details updated" });
        } catch (err) {
            console.error("Update Match Error:", err);
            res.status(err.status || err.statusCode || 500).json({ error: err.message });
        }
    },

    // ==========================================
    // 4. DELETE & GENERATE & RESULT
    // ==========================================
    async deleteMatch(req, res) {
        try {
            const { id } = req.params;
            await require('../utils/competitionWorkflowStore').assertMetadata(db,id,{},true);
            const beforeResult = await db.query('SELECT * FROM matches WHERE id = ?', [id]);
            if (beforeResult.rows.length === 0) {
                return res.status(404).json({ error: "Match not found" });
            }

            await db.query('DELETE FROM matches WHERE id = ?', [id]);
            await writeAuditLog(req, 'match.delete', 'match', id, {
                deleted: beforeResult.rows[0]
            });
            res.json({ message: "Match deleted" });
        } catch (err) {
            res.status(err.status || 500).json({ error: err.message });
        }
    },

    async generateFixtures(req, res) {
        const { competitionId } = req.params;
        try {
            if(await require('../utils/competitionWorkflowStore').read(db,competitionId))return res.status(409).json({error:'รายการนี้ตั้งค่า workflow แล้ว กรุณาสร้างตารางจากหน้ารอบและสาย'});
            const check = await db.query("SELECT COUNT(*) as count FROM matches WHERE competition_id = ?", [competitionId]);
            if (parseInt(check.rows[0].count) > 0) return res.status(400).json({ error: "Matches already generated" });

            const competitionRes = await db.query('SELECT age_group_id, gender FROM competitions WHERE id = ?', [competitionId]);
            const competition = competitionRes.rows[0];
            if (!competition) return res.status(404).json({ error: "Competition not found" });

            const teamsRes = await db.query(
                "SELECT team_id as id FROM team_entries WHERE competition_id = ? AND status = 'approved' ORDER BY registered_at ASC, id ASC",
                [competitionId]
            );
            let teams = teamsRes.rows;
            if (teams.length < 2) return res.status(400).json({ error: "Need at least 2 teams" });
            if (teams.length % 2 !== 0) teams.push({ id: null });

            const totalRounds = teams.length - 1;
            const matchesPerRound = teams.length / 2;
            let fixtures = [];
            let currentTeams = [...teams];

            for (let round = 0; round < totalRounds; round++) {
                for (let i = 0; i < matchesPerRound; i++) {
                    const home = currentTeams[i];
                    const away = currentTeams[teams.length - 1 - i];
                    if (home.id && away.id) {
                        fixtures.push({ round: `Round ${round + 1}`, home_team_id: home.id, away_team_id: away.id });
                    }
                }
                currentTeams = rotateTeams(currentTeams);
            }

            let matchNum = 1;
            for (const match of fixtures) {
                // แก้ไข: ใช้ set_scores (มี s) ให้ตรงกับฟังก์ชันอื่น
                await db.query(
                    sqlDialect(`INSERT INTO matches (competition_id, home_team_id, away_team_id, round_name, match_number, status, home_set_score, away_set_score, set_scores, age_group_id, category, gender)
                     VALUES (?, ?, ?, ?, ?, 'scheduled', 0, 0, '[]', ?, ?, ?)`, `INSERT INTO matches (competition_id, home_team_id, away_team_id, round_name, match_number, status, home_set_score, away_set_score, set_scores, age_group_id, category, gender)
                     VALUES (?, ?, ?, ?, ?, 'scheduled', 0, 0, '[]', ?, ?, ?) RETURNING id`),
                    [
                        competitionId,
                        match.home_team_id,
                        match.away_team_id,
                        match.round,
                        matchNum++,
                        competition.age_group_id,
                        competition.age_group_id,
                        competition.gender
                    ]
                );
            }
            res.json({ message: `Generated ${fixtures.length} matches` });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    },

    async updateMatchResult(req, res) {
        const client = await db.pool.connect(); // ใช้ Transaction เพื่อความปลอดภัย
        try {
            await client.query('BEGIN'); // เริ่ม Transaction

            const { id } = req.params; // matchId
            const {
                home_set_score,
                away_set_score,
                status,
                set_scores          // JSON string ของคะแนนเซต: '["25-20", "25-22"]'
            } = req.body;

            const beforeResult = await client.query(`
                SELECT * FROM matches WHERE id = ? FOR UPDATE
            `, [id]);
            if (beforeResult.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: "Match not found" });
            }

            // 1. อัปเดตข้อมูลหลักในตาราง matches
            const normalizedSets = normalizeSetScores(set_scores);
            const sets = normalizedSets.map(({ homePoints, awayPoints }, index) => ({
                set_number: index + 1, home_score: homePoints, away_score: awayPoints
            }));
            const match = beforeResult.rows[0];
            const result = summarizeSets(sets, await loadScoreRules(client, match), 400);
            const {home: homeSetScore, away: awaySetScore} = result;
            const isCompleted = String(status).toLowerCase() === 'completed';
            if (Number(home_set_score) !== homeSetScore || Number(away_set_score) !== awaySetScore
                || isCompleted !== Boolean(result.winner)) {
                throw denied('Match status or set totals disagree with the completed sets', 400);
            }
            const storedSetScores = JSON.stringify(normalizedSets.map(set => set.label));
            const winnerTeamId = result.winner ? match[result.winner + '_team_id'] : null;

            await client.query(`
                UPDATE matches
                SET home_set_score = ?, away_set_score = ?, set_scores = ?, status = ?, winner_team_id = ?
                WHERE id = ?
            `, [homeSetScore, awaySetScore, storedSetScores, status, winnerTeamId, id]);

            // 2. จัดการคะแนนรายเซต (match_sets)
            await client.query('DELETE FROM match_sets WHERE match_id = ?', [id]);

            for (let i = 0; i < normalizedSets.length; i++) {
                const setScore = normalizedSets[i];
                await client.query(sqlDialect(`
                    INSERT INTO match_sets (match_id, set_number, home_score, away_score, end_time)
                    VALUES (?, ?, ?, ?, NOW())
                `, `
                    INSERT INTO match_sets (match_id, set_number, home_score, away_score, end_time)
                    VALUES (?, ?, ?, ?, NOW()) RETURNING id`), [id, i + 1, setScore.homePoints, setScore.awayPoints]);
            }
            const afterResult = await client.query('SELECT * FROM matches WHERE id = ?', [id]);
            await writeAuditLog(req, 'match.result_update', 'match', id, {
                before: beforeResult.rows[0],
                after: afterResult.rows[0],
                changes: { home_set_score: homeSetScore, away_set_score: awaySetScore, status, set_scores: storedSetScores, winner_team_id: winnerTeamId }
            }, client);

            await client.query('COMMIT'); // ยืนยันข้อมูล

            // ส่งเหตุการณ์ผ่าน Socket.io
            const io = req.app.get('io');
            if (io) {
                io.to(`match_${id}`).emit('match_updated', { id });
            }

            res.json({ message: "Match result and sets updated successfully" });

        } catch (err) {
            await client.query('ROLLBACK'); // ย้อนกลับถ้ามี Error
            console.error("Update Match Result Error:", err);
            res.status(err.status || err.statusCode || 500).json({ error: (err.status || err.statusCode) ? err.message : "Database error" });
        } finally {
            client.release();
        }
    },

    // ==========================================
    // 5. บันทึก Action (แต้ม/สถิติ) จาก Live Scorer
    // ==========================================
    async saveMatchAction(req, res) {
        try {
            const { match_id, set_number, team_id, player_id, skill, grade, score_home, score_away, description } = req.body;

            await db.query(
                sqlDialect(`INSERT INTO match_actions (match_id, set_number, team_id, player_id, skill, grade, score_home, score_away, description, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`, `INSERT INTO match_actions (match_id, set_number, team_id, player_id, skill, grade, score_home, score_away, description, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW()) RETURNING id`),
                [match_id, set_number, team_id, player_id, skill, grade, score_home, score_away, description]
            );
            res.json({ message: "Action saved" });
        } catch (err) {
            console.error("Save Action Error:", err);
            // ไม่ return 500 เพื่อให้เกมดำเนินต่อได้แม้ log พลาด (แต่ควรแก้ DB ให้รองรับ)
            res.status(200).json({ error: "Log failed but ignored" });
        }
    },

    // ==========================================
    // บันทึก Lineup (ผู้เล่น 6 คนแรก + Libero)
    // ==========================================
    async saveLineup(req, res) {
        try {
            // 1. แก้ไขการรับค่าให้ตรงกับที่ Frontend ส่งมา (snake_case)
            // { match_id, team_id, starters, libero_id }
            const { match_id, team_id, starters, libero_id } = req.body;

            // 2. ใช้ match_id ในการค้นหา
            const matchRes = await db.query('SELECT home_team_id, away_team_id FROM matches WHERE id = ?', [match_id]);

            if (matchRes.rows.length === 0) {
                return res.status(404).json({ message: 'Match not found' });
            }

            const match = matchRes.rows[0];
            const lineupJson = JSON.stringify(starters); // ใช้ starters แทน lineup

            // 3. เปรียบเทียบ ID (แปลงเป็น String เพื่อความชัวร์)
            if (String(match.home_team_id) === String(team_id)) {
                await db.query(
                    'UPDATE matches SET home_lineup = ?, home_libero = ? WHERE id = ?',
                    [lineupJson, libero_id, match_id]
                );
            } else if (String(match.away_team_id) === String(team_id)) {
                await db.query(
                    'UPDATE matches SET away_lineup = ?, away_libero = ? WHERE id = ?',
                    [lineupJson, libero_id, match_id]
                );
            } else {
                return res.status(400).json({ message: 'Team ID does not match participants in this match' });
            }

            // ส่งเหตุการณ์ผ่าน Socket.io
            const io = req.app.get('io');
            if (io) {
                io.to(`match_${match_id}`).emit('match_updated', { id: match_id });
            }

            res.json({ message: 'Lineup saved successfully' });
        } catch (error) {
            console.error('Error saving lineup:', error);
            res.status(500).json({ message: 'Internal server error', error: error.message });
        }
    },

    // --- [เพิ่มใหม่] ดึงข้อมูลคำขอสตาฟฟ์ที่ค้างอยู่ (Pending Requests) ---
    async getPendingRequests(req, res) {
        try {
            const { matchId } = req.params;
            const isScorer = roleHasPermission(req.user?.role, 'match.score');
            const userTeamId = req.stationTeamId ?? req.user?.team_id;

            if (!isScorer) {
                if (!userTeamId) {
                    return res.status(403).json({ error: 'Your account is not linked to a team' });
                }

                const matchRes = await db.query(
                    'SELECT home_team_id, away_team_id FROM matches WHERE id = ?',
                    [matchId]
                );
                const match = matchRes.rows[0];
                if (!match) return res.status(404).json({ error: 'Match not found' });
                if (String(match.home_team_id) !== String(userTeamId) && String(match.away_team_id) !== String(userTeamId)) {
                    return res.status(403).json({ error: 'Your team is not part of this match' });
                }
            }

            const params = [matchId];
            const teamScope = isScorer ? '' : ' AND mr.team_id = ?';
            if (!isScorer) params.push(userTeamId);
            const result = await db.query(
                `SELECT mr.*, t.name AS team_name, t.name_th AS team_name_th, t.name_en AS team_name_en
                 FROM match_requests mr
                 LEFT JOIN teams t ON mr.team_id = t.id
                 WHERE mr.match_id = ? AND mr.status = 'PENDING'${teamScope}
                 ORDER BY mr.id ASC`,
                params
            );
            res.json(result.rows.map(row => ({
                ...row,
                details: parseRequestDetails(row.details)
            })));
        } catch (err) {
            console.error("Get Pending Requests Error:", err);
            res.status(500).json({ error: err.message });
        }
    },

    // --- [เพิ่มใหม่] สร้างคำขอสตาฟฟ์ (Timeout, Substitution, Challenge, Lineup) ---
    async createRequest(req, res) {
        try {
            const { matchId } = req.params;
            const { team_id, request_type, details } = req.body;
            if (req.stationTeamId && String(req.stationTeamId) !== String(team_id)) {
                return res.status(403).json({ error: 'The court station is assigned to a different team' });
            }

            if (!team_id || !request_type) {
                return res.status(400).json({ error: 'team_id and request_type are required' });
            }

            const matchRes = await db.query(
                'SELECT home_team_id, away_team_id FROM matches WHERE id = ?',
                [matchId]
            );
            const match = matchRes.rows[0];
            if (!match) {
                return res.status(404).json({ error: 'Match not found' });
            }
            if (String(match.home_team_id) !== String(team_id) && String(match.away_team_id) !== String(team_id)) {
                return res.status(403).json({ error: 'Team is not part of this match' });
            }

            const params = [matchId, team_id, request_type, details ? JSON.stringify(details) : null];
            const values = req.stationRevision
                ? `SELECT ?, ?, ?, 'PENDING', ?, NOW() WHERE ${stationWriteGuard(req.stationPairing)}`
                : "VALUES (?, ?, ?, 'PENDING', ?, NOW())";
            if (req.stationRevision) {
                params.push(...stationGuardParams(req));
            }
            const result = await db.query(
                `INSERT INTO match_requests (match_id, team_id, request_type, status, details, created_at)
                 ${values}${sqlDialect('', ' RETURNING id')}`,
                params
            );
            const requestId = result.insertId || result.rows?.[0]?.id;

            if (!requestId) {
                if (req.stationRevision) return res.status(409).json({ error: 'The court assignment or pairing changed. Refresh the station.' });
                throw new Error('Failed to create staff request: missing inserted request id');
            }

            // ดึงข้อมูลคำขอตัวเต็มที่รวมชื่อทีม (team_name) ด้วย
            const newRequestRes = await db.query(
                `SELECT mr.*, t.name AS team_name, t.name_th AS team_name_th, t.name_en AS team_name_en
                 FROM match_requests mr
                 LEFT JOIN teams t ON mr.team_id = t.id
                 WHERE mr.id = ?`,
                [requestId]
            );
            const requestData = newRequestRes.rows[0]
                ? { ...newRequestRes.rows[0], details: parseRequestDetails(newRequestRes.rows[0].details) }
                : null;

            // ส่งเหตุการณ์ผ่าน Socket.io ไปยังโต๊ะบันทึกคะแนนในแบบเรียลไทม์
            const io = req.app.get('io');
            if (io) {
                io.to(`match_${matchId}:score`).emit('new_staff_request', requestData);
                if (refereeRequestTypes.has(requestData?.request_type)) {
                    io.to(`match_${matchId}:referee`).emit('new_staff_request', refereeRequestView(requestData));
                }
            }

            res.json({ success: true, requestId });
        } catch (err) {
            console.error("Create Request Error:", err);
            res.status(500).json({ error: err.message });
        }
    },

    // --- [เพิ่มใหม่] อัปเดตคำขอสตาฟฟ์ (Approve / Reject / Update Details) ---
    async updateRequest(req, res) {
        try {
            const { matchId, requestId } = req.params;
            const { status, details } = req.body;
            const isScorer = roleHasPermission(req.user?.role, 'match.score');
            const userTeamId = req.stationTeamId ?? req.user?.team_id;
            const benchChallengeDetails = req.stationPairing?.benchCourt && status === undefined
                && details && [true, false, null].includes(details.lastAction)
                && (details.reason === null || (typeof details.reason === 'string' && details.reason.length <= 200))
                && Object.keys(details).every(key => ['lastAction', 'reason', 'submittedAt'].includes(key));

            if (!isScorer) {
                if ((!benchChallengeDetails && (status !== 'REJECTED' || details !== undefined)) || !userTeamId) {
                    return res.status(403).json({ error: 'Team staff can only cancel their own pending requests' });
                }

                const requestRes = await db.query(
                    'SELECT team_id, status, request_type FROM match_requests WHERE id = ? AND match_id = ?',
                    [requestId, matchId]
                );
                const pendingRequest = requestRes.rows[0];
                if (!pendingRequest) return res.status(404).json({ error: 'Request not found' });
                if (String(pendingRequest.team_id) !== String(userTeamId)) {
                    return res.status(403).json({ error: 'You can only cancel your own team requests' });
                }
                if (benchChallengeDetails && pendingRequest.request_type !== 'CHALLENGE') return res.sendStatus(403);
                if (String(pendingRequest.status).toUpperCase() !== 'PENDING') {
                    return res.status(409).json({ error: 'Only pending requests can be cancelled' });
                }
            }

            if (isScorer && status === 'APPROVED') {
                const request = (await db.query('SELECT request_type FROM match_requests WHERE id=? AND match_id=?', [requestId,matchId])).rows[0];
                if (!request) return res.status(404).json({ error: 'Request not found' });
                if (request.request_type === 'LINEUP') {
                    const approved = await require('../utils/approveLineupRequest').approveLineupRequest(db,req);
                    const io = req.app.get('io');
                    if (io) {
                        io.to(`match_${matchId}:operations`).emit('request_processed',{id:Number(requestId),status:'APPROVED'});
                        io.to(`match_${matchId}`).emit('match_updated',{id:matchId});
                    }
                    return res.json(approved);
                }
            }

            let query = 'UPDATE match_requests SET ';
            const updates = [];
            const params = [];

            if (status !== undefined) {
                params.push(status);
                updates.push('status = ?');
            }

            if (details !== undefined) {
                params.push(details ? JSON.stringify(details) : null);
                updates.push('details = ?');
            }

            if (updates.length === 0) {
                return res.json({ success: true, message: "No updates provided" });
            }

            params.push(requestId, matchId);
            query += updates.join(', ') + ` WHERE id = ? AND match_id = ?`;
            if (req.stationRevision) {
                query += ` AND team_id = ? AND status = 'PENDING' AND ${stationWriteGuard(req.stationPairing)}`;
                params.push(req.stationTeamId, ...stationGuardParams(req));
            }

            const result = await db.query(query, params);
            const affectedRows = result.affectedRows ?? result.rowCount ?? 0;
            if (affectedRows === 0) {
                if (req.stationRevision) return res.status(409).json({ error: 'The court assignment or request changed.' });
                return res.status(404).json({ error: "Request not found" });
            }

            // ดึงข้อมูลคำขอตัวเต็มพร้อมชื่อทีม
            const updatedRequestRes = await db.query(
                `SELECT mr.*, t.name AS team_name, t.name_th AS team_name_th, t.name_en AS team_name_en
                 FROM match_requests mr
                 LEFT JOIN teams t ON mr.team_id = t.id
                 WHERE mr.id = ?`,
                [requestId]
            );
            const requestData = updatedRequestRes.rows[0]
                ? { ...updatedRequestRes.rows[0], details: parseRequestDetails(updatedRequestRes.rows[0].details) }
                : null;

            // ส่งข้อมูลอัปเดตผ่าน Socket.io
            const io = req.app.get('io');
            if (io) {
                if (status === 'APPROVED' || status === 'REJECTED') {
                    const result = { id: Number(requestId), status };
                    io.to(`match_${matchId}:operations`).emit('request_processed', result);
                    if (refereeRequestTypes.has(requestData?.request_type)) {
                        io.to(`match_${matchId}:referee`).emit('request_processed', { ...result, cancelled: !isScorer && status === 'REJECTED' });
                    }
                } else {
                    io.to(`match_${matchId}:operations`).emit('request_updated', requestData);
                    if (refereeRequestTypes.has(requestData?.request_type)) {
                        io.to(`match_${matchId}:referee`).emit('request_updated', refereeRequestView(requestData));
                    }
                }
            }

            res.json(requestData);
        } catch (err) {
            console.error("Update Request Error:", err);
            res.status(err.status || 500).json({ error: err.message });
        }
    },

    // --- [เพิ่มใหม่] ดึงข้อมูล Lineup รายทีมและเซต ---
    async getTeamLineup(req, res) {
        try {
            const { matchId, teamId } = req.params;
            const setNum = req.query.set ? parseInt(req.query.set, 10) : 1;
            const result = await db.query(
                `SELECT player_id_p1, player_id_p2, player_id_p3, player_id_p4, player_id_p5, player_id_p6
                 FROM match_lineups
                 WHERE match_id = ? AND team_id = ? AND set_number = ?`,
                [matchId, teamId, setNum]
            );
            if (result.rows.length === 0) {
                return res.json([]);
            }
            const row = result.rows[0];
            res.json([
                row.player_id_p1,
                row.player_id_p2,
                row.player_id_p3,
                row.player_id_p4,
                row.player_id_p5,
                row.player_id_p6
            ]);
        } catch (err) {
            console.error("Get Team Lineup Error:", err);
            res.status(500).json({ error: err.message });
        }
    },

    // --- [เพิ่มใหม่] ลบ Lineup รายทีมและเซต ---
    async deleteTeamLineup(req, res) {
        try {
            const { matchId, teamId } = req.params;
            const setNum = req.query.set ? parseInt(req.query.set, 10) : 1;
            await db.query(
                `DELETE FROM match_lineups
                 WHERE match_id = ? AND team_id = ? AND set_number = ?`,
                [matchId, teamId, setNum]
            );
            res.json({ success: true, message: "Lineup deleted successfully" });
        } catch (err) {
            console.error("Delete Team Lineup Error:", err);
            res.status(500).json({ error: err.message });
        }
    }
};
