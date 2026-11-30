const { loadScoreRules, isScoreValue, summarizeSets, readCompletedSets } = require('../utils/scoreResultRules');
const { sqlDialect } = require('../utils/sqlDialect');
const { getMatchTeamStaff } = require('../utils/matchTeamStaff');
const { refreshTeamEntries, restoreSnapshot } = require('../utils/automaticEntryRoster');
const { applyMatchSetup, setupPlayers, setupStaff, parseSetup, normalizeTeam } = require('../utils/matchSetup');
const db = require('../config/db');
const { randomUUID } = require('node:crypto');
const { isStationPaused } = require('./courtStationController');
const { normalizeNames, playerNameFields } = require('../utils/bilingualNames');
const { normalizeVisGrade, normalizeVisSkill } = require('../config/visCodes');

const hasTableColumn = async (tableName, columnName) => {
    const result = await db.query(
        sqlDialect(`SELECT COUNT(*) AS count
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = ?
           AND COLUMN_NAME = ?`, `SELECT COUNT(*) AS count
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = current_schema()
           AND TABLE_NAME = ?
           AND COLUMN_NAME = ?`),
        [tableName, columnName]
    );
    return Number(result.rows?.[0]?.count || 0) > 0;
};

const parseNullableInt = (value) => {
    if (value === undefined || value === null || value === '') return null;
    const parsed = Number.parseInt(value, 10);
    return Number.isNaN(parsed) ? null : parsed;
};

const parseNullableString = (value) => {
    if (value === undefined || value === null) return null;
    const text = String(value).trim();
    return text || null;
};

const normalizeGender = (value) => String(value || '').trim().toLowerCase();

const buildPlayerGenderFilter = (gender) => {
    const normalized = normalizeGender(gender);
    if (!normalized || ['mixed', 'mix', 'all'].includes(normalized)) {
        return { sql: '', params: [] };
    }

    if (['male', 'men', 'm'].includes(normalized)) {
        return {
            sql: sqlDialect(`AND LOWER(CONVERT(COALESCE(p.gender, '') USING utf8mb4) COLLATE utf8mb4_general_ci)
                      IN ('male', 'men', 'm')`, `AND LOWER(CAST(COALESCE(p.gender, '') AS text))
                      IN ('male', 'men', 'm')`),
            params: []
        };
    }

    if (['female', 'women', 'f'].includes(normalized)) {
        return {
            sql: sqlDialect(`AND LOWER(CONVERT(COALESCE(p.gender, '') USING utf8mb4) COLLATE utf8mb4_general_ci)
                      IN ('female', 'women', 'f')`, `AND LOWER(CAST(COALESCE(p.gender, '') AS text))
                      IN ('female', 'women', 'f')`),
            params: []
        };
    }

    return {
        sql: sqlDialect(`AND LOWER(CONVERT(COALESCE(p.gender, '') USING utf8mb4) COLLATE utf8mb4_general_ci)
                  = LOWER(CONVERT(? USING utf8mb4) COLLATE utf8mb4_general_ci)`, `AND LOWER(CAST(COALESCE(p.gender, '') AS text))
                  = LOWER(CAST(? AS text))`),
        params: [gender]
    };
};

const parseNullablePlayerName = (value) => {
    const text = parseNullableString(value);
    return text === '0' || text === '-0' || /^\d+$/.test(text || '') ? null : text;
};

const isTruthyFlag = (value) => (
    value === true
    || value === 1
    || value === '1'
    || String(value).toLowerCase() === 'true'
);

const getRosterRole = (player = {}) => {
    const rawRole = String(player.entry_role || player.role || player.position || '').trim().toUpperCase();
    const isCaptain = isTruthyFlag(player.entry_is_captain ?? player.is_captain ?? player.isCaptain)
        || rawRole === 'C'
        || rawRole === 'L1+C'
        || rawRole === 'L2+C';
    const isLibero1 = isTruthyFlag(player.entry_is_libero1 ?? player.is_libero1 ?? player.isLibero1)
        || rawRole === 'L'
        || rawRole === 'LIBERO'
        || rawRole === 'L1'
        || rawRole === 'L1+C';
    const isLibero2 = isTruthyFlag(player.entry_is_libero2 ?? player.is_libero2 ?? player.isLibero2)
        || rawRole === 'L2'
        || rawRole === 'L2+C';

    if (isLibero2 && isCaptain) return 'L2+C';
    if (isLibero1 && isCaptain) return 'L1+C';
    if (isLibero2) return 'L2';
    if (isLibero1) return 'L1';
    if (isCaptain) return 'C';
    return ['C', 'L1', 'L2', 'L1+C', 'L2+C'].includes(rawRole) ? rawRole : parseNullableString(player.role || player.entry_role || player.position);
};

const getRoleFlags = (role) => {
    const normalizedRole = String(role || '').trim().toUpperCase();
    return {
        isCaptain: normalizedRole === 'C' || normalizedRole === 'L1+C' || normalizedRole === 'L2+C',
        isLibero1: normalizedRole === 'L1' || normalizedRole === 'L1+C',
        isLibero2: normalizedRole === 'L2' || normalizedRole === 'L2+C',
    };
};

const normalizeRosterPlayer = (player = {}) => {
    const role = getRosterRole(player);
    const roleFlags = getRoleFlags(role);
    const selected = player.selected === true
        || player.selected === 1
        || player.selected === '1'
        || player.selected === 'true';

    return {
        id: parseNullableInt(player.id || player.player_id),
        number: parseNullableInt(player.number || player.entry_number),
        role,
        selected,
        isCaptain: roleFlags.isCaptain,
        isLibero1: roleFlags.isLibero1,
        isLibero2: roleFlags.isLibero2,
    };
};

const getRosterPlayersForMatchTeam = async (competitionId, teamId, entrySelectFields = 'p.*', fallbackSelectFields = 'p.*', options = {}) => {
    if (competitionId) await refreshTeamEntries(db, teamId);
    const entryPlayingWhere = options.entryHasIsPlaying
        ? 'AND (tep.is_playing = 1 OR tep.is_playing IS NULL)'
        : '';
    const playerPlayingWhere = options.playerHasIsPlaying
        ? 'AND (p.is_playing = 1 OR p.is_playing IS NULL)'
        : '';
    const displayablePlayerWhere = `
        AND NOT (
            COALESCE(NULLIF(TRIM(p.first_name), ''), '-') IN ('-', '0')
            AND COALESCE(NULLIF(TRIM(p.last_name), ''), '-') IN ('-', '0')
        )
    `;
    const ageGroupId = parseNullableInt(options.ageGroupId);
    const gender = parseNullableString(options.gender);
    const ageGroupWhere = ageGroupId
        ? 'AND COALESCE(te.age_group_id, c.age_group_id) = ?'
        : '';
    const genderWhere = gender
        ? sqlDialect(`AND LOWER(CONVERT(COALESCE(te.gender, c.gender, '') USING utf8mb4) COLLATE utf8mb4_general_ci)
              = LOWER(CONVERT(? USING utf8mb4) COLLATE utf8mb4_general_ci)`, `AND LOWER(CAST(COALESCE(te.gender, c.gender, '') AS text))
              = LOWER(CAST(? AS text))`)
        : '';
    const playerGenderFilter = buildPlayerGenderFilter(gender);
    const entryParams = [
        competitionId,
        teamId,
        ...(ageGroupId ? [ageGroupId] : []),
        ...(gender ? [gender] : []),
        ...playerGenderFilter.params
    ];

    const entryRoster = await db.query(sqlDialect(`
        SELECT ${entrySelectFields}, tep.athlete_snapshot
        FROM team_entry_players tep
        JOIN team_entries te ON te.id = tep.team_entry_id
        JOIN competitions c ON c.id = te.competition_id
        JOIN players p ON p.id = tep.player_id
        WHERE te.competition_id = ?
          AND te.team_id = ?
          ${ageGroupWhere}
          ${genderWhere}
          ${playerGenderFilter.sql.replaceAll('p.gender', "COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(tep.athlete_snapshot,'$.gender')),'null'),p.gender)")}
          ${entryPlayingWhere}
        ORDER BY COALESCE(tep.number, p.number) ASC, p.id ASC
    `, `
        SELECT ${entrySelectFields}, tep.athlete_snapshot
        FROM team_entry_players tep
        JOIN team_entries te ON te.id = tep.team_entry_id
        JOIN competitions c ON c.id = te.competition_id
        JOIN players p ON p.id = tep.player_id
        WHERE te.competition_id = ?
          AND te.team_id = ?
          ${ageGroupWhere}
          ${genderWhere}
          ${playerGenderFilter.sql.replaceAll('p.gender', "COALESCE(NULLIF(json_unquote(json_extract(tep.athlete_snapshot,'$.gender')),'null'),p.gender)")}
          ${entryPlayingWhere}
        ORDER BY COALESCE(tep.number, p.number) ASC, p.id ASC
    `), entryParams);

    entryRoster.rows = entryRoster.rows.map(restoreSnapshot);
    if (entryRoster.rows.length > 0 || competitionId) {
        return entryRoster;
    }

    if (options.allowRegisteredTeamGenderFallback && ageGroupId && gender) {
        const registeredEntry = await db.query(sqlDialect(`
            SELECT te.id
            FROM team_entries te
            JOIN competitions c ON c.id = te.competition_id
            WHERE te.competition_id = ?
              AND te.team_id = ?
              AND COALESCE(te.age_group_id, c.age_group_id) = ?
              AND LOWER(CONVERT(COALESCE(te.gender, c.gender, '') USING utf8mb4) COLLATE utf8mb4_general_ci)
                  = LOWER(CONVERT(? USING utf8mb4) COLLATE utf8mb4_general_ci)
            LIMIT 1
        `, `
            SELECT te.id
            FROM team_entries te
            JOIN competitions c ON c.id = te.competition_id
            WHERE te.competition_id = ?
              AND te.team_id = ?
              AND COALESCE(te.age_group_id, c.age_group_id) = ?
              AND LOWER(CAST(COALESCE(te.gender, c.gender, '') AS text))
                  = LOWER(CAST(? AS text))
            LIMIT 1
        `), [competitionId, teamId, ageGroupId, gender]);

        if (registeredEntry.rows.length > 0) {
            return db.query(sqlDialect(`
                SELECT ${fallbackSelectFields}
                FROM players p
                WHERE p.team_id = ?
                  AND LOWER(CONVERT(COALESCE(p.gender, '') USING utf8mb4) COLLATE utf8mb4_general_ci)
                      = LOWER(CONVERT(? USING utf8mb4) COLLATE utf8mb4_general_ci)
                  ${playerPlayingWhere}
                ORDER BY p.number ASC, p.id ASC
            `, `
                SELECT ${fallbackSelectFields}
                FROM players p
                WHERE p.team_id = ?
                  AND LOWER(CAST(COALESCE(p.gender, '') AS text))
                      = LOWER(CAST(? AS text))
                  ${playerPlayingWhere}
                ORDER BY p.number ASC, p.id ASC
            `), [teamId, gender]);
        }
    }

    if (options.requireEntryRoster && competitionId) {
        return entryRoster;
    }

    return db.query(`
        SELECT ${fallbackSelectFields}
        FROM players p
        WHERE p.team_id = ?
          ${playerPlayingWhere}
          ${displayablePlayerWhere}
        ORDER BY p.number ASC, p.id ASC
    `, [teamId]);
};

module.exports = {
    async createMatchTeamPlayer(req, res) {
        try {
            const { matchId, teamId } = req.params;
            const names = normalizeNames(req.body);
            const firstName = parseNullablePlayerName(names.first_name);
            const lastName = parseNullablePlayerName(names.last_name);
            const number = parseNullableInt(req.body.number);

            if (!firstName || !lastName || !number || number < 1) {
                return res.status(400).json({ error: 'Player first name, last name, and a valid number are required' });
            }

            const matchRes = await db.query(
                'SELECT home_team_id, away_team_id, competition_id, gender FROM matches WHERE id = ?',
                [matchId]
            );
            const match = matchRes.rows[0];
            if (!match) return res.status(404).json({ error: 'Match not found' });
            if (![match.home_team_id, match.away_team_id].some((id) => String(id) === String(teamId))) {
                return res.status(400).json({ error: 'Team does not belong to this match' });
            }

            if (match.competition_id) {
                return res.status(409).json({ error: 'เพิ่มนักกีฬาที่ทะเบียนทีม รายชื่อรายการซิงก์อัตโนมัติก่อนปิดรับเท่านั้น / Add players through the team register before roster lock.' });
            }

            const duplicate = match.competition_id
                ? await db.query(
                    `SELECT tep.id
                     FROM team_entry_players tep
                     JOIN team_entries te ON te.id = tep.team_entry_id
                     JOIN players p ON p.id = tep.player_id
                     WHERE te.competition_id = ?
                       AND te.team_id = ?
                       AND COALESCE(tep.number, p.number) = ?
                     LIMIT 1`,
                    [match.competition_id, teamId, number]
                )
                : await db.query(
                    'SELECT id FROM players WHERE team_id = ? AND number = ? LIMIT 1',
                    [teamId, number]
                );
            if (duplicate.rows.length) {
                return res.status(400).json({ error: `Player number ${number} is already assigned to this team` });
            }

            const result = await db.query(
                sqlDialect(`INSERT INTO players (team_id, first_name, last_name, number, gender, ${playerNameFields.join(', ')})
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, `INSERT INTO players (team_id, first_name, last_name, number, gender, ${playerNameFields.join(', ')})
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`),
                [teamId, firstName, lastName, number, parseNullableString(req.body.gender) || match.gender || null, ...playerNameFields.map(field => names[field] ?? null)]
            );

            if (match.competition_id) {
                const entryRes = await db.query(
                    'SELECT id FROM team_entries WHERE competition_id = ? AND team_id = ? LIMIT 1',
                    [match.competition_id, teamId]
                );
                const entryId = entryRes.rows[0]?.id;
                if (entryId) {
                    await db.query(
                        sqlDialect(`INSERT INTO team_entry_players (team_entry_id, player_id, number, is_playing)
                         VALUES (?, ?, ?, 1)`, `INSERT INTO team_entry_players (team_entry_id, player_id, number, is_playing)
                         VALUES (?, ?, ?, 1) RETURNING id`),
                        [entryId, result.insertId, number]
                    );
                }
            }

            const player = await db.query('SELECT * FROM players WHERE id = ?', [result.insertId]);
            res.status(201).json(player.rows[0]);
        } catch (err) {
            console.error('Create Match Team Player Error', err);
            res.status(err.status || 500).json({ error: err.status ? err.message : 'Database error' });
        }
    },

    async updateMatchTeamPlayer(req, res) {
        try {
            const { matchId, teamId, playerId } = req.params;
            const names = normalizeNames(req.body);
            const firstName = parseNullablePlayerName(names.first_name);
            const lastName = parseNullablePlayerName(names.last_name);
            const number = parseNullableInt(req.body.number);

            if (!firstName || !lastName || !number || number < 1) {
                return res.status(400).json({ error: 'Player first name, last name, and a valid number are required' });
            }

            const matchRes = await db.query(
                'SELECT home_team_id, away_team_id, competition_id FROM matches WHERE id = ?',
                [matchId]
            );
            const match = matchRes.rows[0];
            if (!match) return res.status(404).json({ error: 'Match not found' });
            if (![match.home_team_id, match.away_team_id].some((id) => String(id) === String(teamId))) {
                return res.status(400).json({ error: 'Team does not belong to this match' });
            }

            if (match.competition_id) return res.status(409).json({ error: 'แก้ข้อมูลนักกีฬาที่ทะเบียนทีม รายชื่อที่ล็อกแล้วจะคงเดิม / Edit the team register; locked competition rosters are retained.' });

            const playerRes = await db.query(
                `SELECT p.id, p.team_id
                 FROM players p
                 WHERE p.id = ?
                   AND (
                     p.team_id = ?
                     OR EXISTS (
                       SELECT 1
                       FROM team_entry_players tep
                       JOIN team_entries te ON te.id = tep.team_entry_id
                       WHERE tep.player_id = p.id
                         AND te.competition_id = ?
                         AND te.team_id = ?
                     )
                   )`,
                [playerId, teamId, match.competition_id, teamId]
            );
            if (!playerRes.rows.length) return res.status(404).json({ error: 'Player not found in this team' });

            const duplicate = match.competition_id
                ? await db.query(
                    `SELECT p.id
                     FROM team_entry_players tep
                     JOIN team_entries te ON te.id = tep.team_entry_id
                     JOIN players p ON p.id = tep.player_id
                     WHERE te.competition_id = ?
                       AND te.team_id = ?
                       AND COALESCE(tep.number, p.number) = ?
                       AND p.id <> ?
                     LIMIT 1`,
                    [match.competition_id, teamId, number, playerId]
                )
                : await db.query(
                    'SELECT id FROM players WHERE team_id = ? AND number = ? AND id <> ? LIMIT 1',
                    [teamId, number, playerId]
                );
            if (duplicate.rows.length) {
                return res.status(400).json({ error: `Player number ${number} is already assigned to this team` });
            }

            const playerBelongsToBaseTeam = String(playerRes.rows[0].team_id) === String(teamId);
            await db.query(
                playerBelongsToBaseTeam
                    ? 'UPDATE players SET first_name = ?, last_name = ?, number = ? WHERE id = ?'
                    : 'UPDATE players SET first_name = ?, last_name = ? WHERE id = ?',
                playerBelongsToBaseTeam
                    ? [firstName, lastName, number, playerId]
                    : [firstName, lastName, playerId]
            );
            const translatedFields = playerNameFields.filter(field => names[field] !== undefined);
            if (translatedFields.length) await db.query(`UPDATE players SET ${translatedFields.map(field => field + '=?').join(', ')} WHERE id=?`, [...translatedFields.map(field => names[field]), playerId]);
            if (match.competition_id) {
                await db.query(
                    `UPDATE team_entry_players tep
                     JOIN team_entries te ON te.id = tep.team_entry_id
                     SET tep.number = ?
                     WHERE tep.player_id = ? AND te.competition_id = ? AND te.team_id = ?`,
                    [number, playerId, match.competition_id, teamId]
                );
            }

            const player = await db.query('SELECT * FROM players WHERE id = ?', [playerId]);
            res.json(player.rows[0]);
        } catch (err) {
            console.error('Update Match Team Player Error', err);
            res.status(err.status || 500).json({ error: err.status ? err.message : 'Database error' });
        }
    },

    // 1. ดึงเหตุการณ์ทั้งหมด (ปรับให้ตรงกับ match_events)
    async getMatchEvents(req, res) {
        try {
            const { matchId } = req.params;
            // ใช้ชื่อคอลัมน์ตามที่คุณแจ้งมา: match_id, set_id, player_id, skill, grade, ...
            const result = await db.query(sqlDialect(`
                SELECT id, match_id, set_id, set_id AS set_number, player_id, skill, skill AS event_type, grade,
                       score_home, score_away, server_player_id, start_zone, end_zone,
                       created_at
                FROM match_events
                WHERE match_id = ?
                  AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(details), details, '{}'), '$.vis')), 'false') <> 'true'
                ORDER BY id DESC
            `, `
                SELECT id, match_id, set_id, set_id AS set_number, player_id, skill, skill AS event_type, grade,
                       score_home, score_away, server_player_id, start_zone, end_zone,
                       created_at
                FROM match_events
                WHERE match_id = ?
                  AND COALESCE(json_unquote(json_extract(CASE WHEN valid_json(details) THEN details ELSE '{}' END, '$.vis')), 'false') <> 'true'
                ORDER BY id DESC
            `), [matchId]);
            res.json(result.rows);
        } catch (err) {
            console.error("Get Match Events Error", err);
            res.status(500).json({ error: "Database error" });
        }
    },

    // 1.5 ดึงรายละเอียดแมตช์ (สำหรับ Scorer Console)
    async getMatchDetails(req, res) {
        try {
            const { matchId } = req.params;
            const result = await db.query(`
                SELECT
                    m.*,
                    t1.name as home_team_name, t1.name_th as home_team_name_th, t1.name_en as home_team_name_en,
                    t2.name as away_team_name, t2.name_th as away_team_name_th, t2.name_en as away_team_name_en,
                    t1.code as home_team_code,
                    t2.code as away_team_code,
                    t1.logo_url as home_logo_url, t1.coach as home_coach,
                    t2.logo_url as away_logo_url, t2.coach as away_coach,
                    t1.main_color as home_main_color,
                    t1.second_color as home_second_color,
                    t1.third_color as home_third_color,
                    t1.libero_main_color as home_libero_main_color,
                    t1.libero_second_color as home_libero_second_color,
                    t1.libero_third_color as home_libero_third_color,
                    t1.home_color as home_legacy_home_color,
                    t1.away_color as home_legacy_away_color,
                    t2.main_color as away_main_color,
                    t2.second_color as away_second_color,
                    t2.third_color as away_third_color,
                    t2.libero_main_color as away_libero_main_color,
                    t2.libero_second_color as away_libero_second_color,
                    t2.libero_third_color as away_libero_third_color,
                    t2.home_color as away_legacy_home_color,
                    t2.away_color as away_legacy_away_color,
                    COALESCE(c.max_sets, m.max_sets, 5) as max_sets,
                    m.manual_title as competition_name,
                    -- ข้อมูล Referee 1
                    r1.firstname as r1_firstname, r1.lastname as r1_lastname, r1.country as r1_country,
                    -- ข้อมูล Referee 2
                    r2.firstname as r2_firstname, r2.lastname as r2_lastname, r2.country as r2_country,
                    -- ข้อมูล Scorer
                    s1.firstname as scorer_firstname, s1.lastname as scorer_lastname, COALESCE(s1.country, m.scorer_country) as scorer_country,
                    -- ข้อมูล Line Judges (ตัวอย่างดึงแค่ 2 คน)
                    l1.firstname as lj1_firstname, l1.lastname as lj1_lastname,
                    l2.firstname as lj2_firstname, l2.lastname as lj2_lastname,

                    -- New Columns
                    m.rr_name, m.rr_country, m.rr_code,
                    m.rc_name, m.rc_country, m.rc_code,
                    m.assistant_scorer_name, m.assistant_scorer_country, m.assistant_scorer_code,
                    m.td_name, m.td_country, m.td_code,
                    m.rd_name, m.rd_country, m.rd_code

                FROM matches m
                LEFT JOIN teams t1 ON m.home_team_id = t1.id
                LEFT JOIN teams t2 ON m.away_team_id = t2.id
                LEFT JOIN competitions c ON m.competition_id = c.id -- Join Competitions
                -- Join ตารางกรรมการ
                LEFT JOIN referees r1 ON m.referee_1_id = r1.id
                LEFT JOIN referees r2 ON m.referee_2_id = r2.id
                LEFT JOIN scorers s1 ON m.scorer_id = s1.id
                LEFT JOIN line_judges l1 ON m.line_judge_1_id = l1.id
                LEFT JOIN line_judges l2 ON m.line_judge_2_id = l2.id

                WHERE m.id = ?
            `, [matchId]);

            if (result.rows.length === 0) {
                return res.status(404).json({ error: "Match not found" });
            }

            res.json(applyMatchSetup(result.rows[0]));
        } catch (err) {
            console.error("Get Match Details Error", err);
            res.status(500).json({ error: "Database error" });
        }
    },

    // --- [เพิ่มใหม่] ฟังก์ชันสำหรับอัปเดตและดึง Live State ---
    async updateLiveState(req, res) {
        try {
            const { matchId } = req.params;
            const { state } = req.body; // รับ state ทั้งก้อนจาก frontend

            // ตรวจสอบว่า state เป็น object ที่ถูกต้อง
            if (typeof state !== 'object' || state === null || Array.isArray(state)
                || (state.score !== undefined && ![state.score?.home, state.score?.away].every(isScoreValue))) {
                return res.status(400).json({ error: 'Invalid state data provided.' });
            }

            // eScoreControl owns official state. Drop legacy VIS snapshots;
            // statistician retries/history live separately in matches.vis_state.
            const { vis: _legacyVis, visOperations: _legacyOperations, offlineAwaitingConfirmation: _offline, ...officialState } = state;
            officialState.scoringSource = 'escore';
            officialState.serverUpdatedAt = new Date().toISOString();
            const persisted = await db.query('SELECT live_state FROM matches WHERE id=?', [matchId]);
            let savedState = persisted.rows[0]?.live_state;
            try { if (typeof savedState === 'string') savedState = JSON.parse(savedState); } catch { savedState = null; }
            if (savedState?.offlineAwaitingConfirmation) officialState.offlineAwaitingConfirmation = true;
            delete officialState.courtStationRevision;
            if (typeof officialState.isHomeLeft === 'boolean') {
                const sameAssignment = savedState?.isHomeLeft === officialState.isHomeLeft
                    && isStationPaused(savedState) === isStationPaused(officialState)
                    && Number(savedState?.matchData?.currentSet || savedState?.matchData?.current_set || 1)
                        === Number(officialState.matchData?.currentSet || officialState.matchData?.current_set || 1);
                officialState.courtStationRevision = sameAssignment && savedState.courtStationRevision
                    ? savedState.courtStationRevision
                    : randomUUID();
            }
            if (state.workflowStep === 'MATCH_FINISHED') {
                const match = (await db.query('SELECT * FROM matches WHERE id=?', [matchId])).rows[0];
                if (!match) return res.status(404).json({ error: 'Match not found' });
                const sets = await readCompletedSets(db, matchId);
                const result = summarizeSets(sets, await loadScoreRules(db, match));
                const lastSet = sets.at(-1);
                if (!result.winner || Number(state.setsWon?.home) !== result.home
                    || Number(state.setsWon?.away) !== result.away
                    || Number(state.score?.home) !== Number(lastSet.home_score)
                    || Number(state.score?.away) !== Number(lastSet.away_score)) {
                    return res.status(409).json({ error: 'Final state disagrees with the completed sets' });
                }
                officialState.completedSets = sets.map(set => ({
                    set: Number(set.set_number),
                    home: Number(set.home_score),
                    away: Number(set.away_score),
                    winner: Number(set.home_score) > Number(set.away_score) ? 'home' : 'away'
                }));
            }
            const statePayload = JSON.stringify(officialState);
            await db.query(
                'UPDATE matches SET live_state = ? WHERE id = ?',
                [statePayload, matchId]
            );

            const io = req.app.get('io');
            if (io) {
                io.to(`match_${matchId}`).emit('live_state_updated', officialState);
            }

            res.json({ success: true, message: 'State updated.' });
        } catch (err) {
            console.error("Update Live State Error:", err);
            res.status(err.status || 500).json({ error: "Database error while updating live state." });
        }
    },

    // Save coin toss result: first server and left side team
    async saveCoinToss(req, res) {
        try {
            const { matchId } = req.params;
            const { first_serve_team_id, left_side_team_id } = req.body;

            const validId = value => /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
            if (![matchId, first_serve_team_id, left_side_team_id].every(validId)) {
                return res.status(400).json({ error: 'Match and both team IDs must be positive integers' });
            }
            const result = await db.query('SELECT home_team_id, away_team_id, status, first_serve_team_id, left_side_team_id FROM matches WHERE id = ?', [matchId]);
            const match = result.rows[0];
            if (!match) return res.status(404).json({ error: 'Match not found' });
            const teams = [match.home_team_id, match.away_team_id].map(String);
            if (![first_serve_team_id, left_side_team_id].every(id => teams.includes(String(id)))) {
                return res.status(400).json({ error: 'Selected teams must belong to this match' });
            }
            const unchanged = String(match.first_serve_team_id) === String(first_serve_team_id)
                && String(match.left_side_team_id) === String(left_side_team_id);
            if (unchanged) return res.json({ success: true });

            const update = await db.query(
                `UPDATE matches SET first_serve_team_id = ?, left_side_team_id = ? WHERE id = ?
                 AND (status IS NULL OR status NOT IN ('live', 'completed', 'cancelled', 'finished'))
                 AND home_team_id = ? AND away_team_id = ?`,
                [first_serve_team_id, left_side_team_id, matchId, match.home_team_id, match.away_team_id]
            );
            if (!update.affectedRows) return res.status(409).json({ error: 'Match has started or changed; refresh before saving the toss' });

            const io = req.app.get('io');
            if (io) {
                io.to(`match_${matchId}`).emit('match_updated', { id: matchId });
            }

            res.json({ success: true });
        } catch (err) {
            console.error('Save Coin Toss Error:', err);
            res.status(500).json({ error: 'Database error while saving coin toss' });
        }
    },

    async getLiveState(req, res) {
        try {
            const { matchId } = req.params;
            const result = await db.query('SELECT live_state FROM matches WHERE id = ?', [matchId]);
            if (!result.rows || result.rows.length === 0) {
                return res.status(404).json({ error: "Match not found." });
            }

            let state = result.rows[0].live_state;
            if (typeof state === 'string') {
                try {
                    state = JSON.parse(state);
                } catch (parseErr) {
                    console.warn('Unable to parse live_state JSON:', parseErr);
                }
            }

            res.json(state ?? {});
        } catch (err) {
            console.error("Get Live State Error:", err);
            res.status(500).json({ error: "Database error while fetching live state." });
        }
    },

    // 2. ดึง Lineup ล่าสุด (ปรับให้ตรงกับ match_lineups: p1-p6)
    async getMatchLineup(req, res) {
        try {
            const { matchId } = req.params;

            // ดึง Lineup ล่าสุดของแต่ละทีม
            const lineupResult = await db.query(`
                SELECT match_id, team_id, set_number,
                    player_id_p1, player_id_p2, player_id_p3,
                    player_id_p4, player_id_p5, player_id_p6,
                    libero_id, player_positions
                FROM match_lineups
                WHERE match_id = ?
                ORDER BY team_id, set_number DESC
            `, [matchId]);

            // ถ้าไม่มีข้อมูลเลย ให้ส่ง Array ว่างกลับไป
            if (lineupResult.rows.length === 0) {
                return res.json([]);
            }

            // รวบรวม Player IDs ทั้งหมดเพื่อไปดึงชื่อและเบอร์มาแสดง
            let allPlayerIds = [];
            lineupResult.rows.forEach(row => {
                allPlayerIds.push(
                    row.player_id_p1, row.player_id_p2, row.player_id_p3,
                    row.player_id_p4, row.player_id_p5, row.player_id_p6,
                    row.libero_id
                );
            });

            // กรอง ID ที่ซ้ำและไม่เป็น null
            allPlayerIds = [...new Set(allPlayerIds.filter(id => id))];

            // ดึงข้อมูลนักกีฬา (ชื่อ, เบอร์) จากตาราง players
            let playersMap = {};
            if (allPlayerIds.length > 0) {
                const playersRes = await db.query(`
                    SELECT p.id,p.team_id,p.first_name,p.last_name,p.first_name_th,p.last_name_th,p.first_name_en,p.last_name_en,
                        COALESCE(ep.number,p.number) AS number,COALESCE(ep.role,p.position) AS position,
                        ep.athlete_snapshot,m.match_setup
                    FROM players p JOIN matches m ON m.id=?
                    LEFT JOIN team_entries te ON te.competition_id=m.competition_id AND te.team_id=p.team_id
                    LEFT JOIN team_entry_players ep ON ep.team_entry_id=te.id AND ep.player_id=p.id
                    WHERE p.id IN (${allPlayerIds.map(() => '?').join(',')})
                `, [matchId,...allPlayerIds]);

                playersRes.rows.map(restoreSnapshot).forEach(saved => {
                    const setup = parseSetup(saved.match_setup);
                    const override = setup && [...(setup.home?.players || []),...(setup.away?.players || [])].find(p => Number(p.id) === Number(saved.id));
                    const p = { ...saved,...override };
                    playersMap[p.id] = {
                        ...p,
                        id: p.id,
                        number: p.number,
                        name: [parseNullablePlayerName(p.first_name), parseNullablePlayerName(p.last_name)].filter(Boolean).join(' '),
                        firstname: parseNullablePlayerName(p.first_name) || '',
                        lastname: parseNullablePlayerName(p.last_name) || '',
                        position: p.position
                    };
                });
            }

            // จัด Format ส่งกลับ Frontend ให้เป็น Array [p1, p2, ..., p6]
            const formattedLineups = lineupResult.rows.map(row => {
                let saved = row.player_positions;
                try { if (typeof saved === 'string') saved = JSON.parse(saved); } catch { saved = null; }
                const snapshots = saved?.version === 1 && Array.isArray(saved.players) ? saved.players : [];
                const getP = (id) => id == null ? null : snapshots.find(p => p && String(p.id) === String(id))
                    || playersMap[id] || { id: id, number: '?', name: 'Unknown' };
                return {
                    team_id: row.team_id,
                    lineup: [
                        getP(row.player_id_p1),
                        getP(row.player_id_p2),
                        getP(row.player_id_p3),
                        getP(row.player_id_p4),
                        getP(row.player_id_p5),
                        getP(row.player_id_p6)
                    ],
                    libero: playersMap[row.libero_id] || null
                };
            });

            res.json(formattedLineups);

        } catch (err) {
            console.error("Get Match Lineup Error", err);
            res.status(500).json({ error: "Database error: " + err.message });
        }
    },

    // 3. บันทึกเหตุการณ์ (Mapping ค่าให้ตรงกับ skill, grade, start_zone, end_zone)
    async saveMatchEvent(req, res) {
        try {
            const { matchId } = req.params;
            const {
                set_number, // Map ไป set_id
                event_type, // 'POINT', 'SUBSTITUTION', etc.
                team_id,
                player_id,  // Player involved (e.g. Scorer, Sub In, Sanctioned)
                score_home,
                score_away,
                server_player_id,
                start_zone,
                end_zone,
                details, // JSON or extra info
                skill: explicitSkill, // รับค่า skill โดยตรง
                grade: explicitGrade,  // รับค่า grade โดยตรง
                local_event_id
            } = req.body;

            if ((event_type === 'POINT' || score_home != null || score_away != null)
                && ![score_home, score_away].every(isScoreValue)) {
                return res.status(400).json({ error: 'Invalid event score' });
            }

            // บันทึกเหตุการณ์ลงตาราง `match_events` เพื่อเก็บประวัติแบบ point-by-point
            let eventDetails = details || null;
            if (typeof eventDetails === 'string') {
                try {
                    eventDetails = JSON.parse(eventDetails);
                } catch {
                    eventDetails = { note: eventDetails };
                }
            }
            const stableLocalEventId = local_event_id || eventDetails?.local_event_id || eventDetails?.localEventId || null;
            if (stableLocalEventId) {
                const duplicate = await db.query(sqlDialect(
                    `SELECT id FROM match_events WHERE match_id=? AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(CASE WHEN JSON_VALID(details) THEN details ELSE '{}' END,'$.local_event_id')),'')=? ORDER BY id LIMIT 1`,
                    `SELECT id FROM match_events WHERE match_id=? AND COALESCE(details::jsonb->>'local_event_id','')=? ORDER BY id LIMIT 1`
                ), [matchId, stableLocalEventId]);
                if (duplicate.rows.length) {
                    const existing = (await db.query('SELECT * FROM match_events WHERE id=?', [duplicate.rows[0].id])).rows[0];
                    existing.local_event_id = stableLocalEventId;
                    return res.json({ success: true, event: existing, deduplicated: true });
                }
            }
            // A retried local event must not roll the public score back to an
            // older snapshot; deduplicate before touching the match row.
            await db.query(`
                UPDATE matches
                SET team_a_score = ?, team_b_score = ?
                WHERE id = ? AND (status IS NULL OR status NOT IN ('completed', 'cancelled'))
            `, [score_home, score_away, matchId]);

            const io = req.app.get('io');
            if (io) io.to(`match_${matchId}`).emit('match_updated', { id: matchId });

            if (eventDetails && typeof eventDetails === 'object') {
                eventDetails = {
                    ...eventDetails,
                    vis: false,
                    scoringSource: 'escore',
                    event_type: event_type || explicitSkill || eventDetails.event_type || null,
                    local_event_id: stableLocalEventId
                };
            } else if (stableLocalEventId) {
                eventDetails = { local_event_id: stableLocalEventId, scoringSource: 'escore' };
            }

            const normalizedSkill = explicitSkill ? normalizeVisSkill(explicitSkill) : (event_type || null);
            const normalizedGrade = explicitGrade ? normalizeVisGrade(explicitGrade) : null;

            const insertParams = [
                matchId,
                set_number || null,
                team_id || null,
                player_id || null,
                normalizedSkill,
                normalizedGrade,
                score_home ?? null,
                score_away ?? null,
                server_player_id || null,
                start_zone || null,
                end_zone || null,
                eventDetails ? JSON.stringify(eventDetails) : null
            ];

            const insertSql = sqlDialect(`
                INSERT INTO match_events
                (match_id, set_id, team_id, player_id, skill, grade, score_home, score_away, server_player_id, start_zone, end_zone, details, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
            `, `
                INSERT INTO match_events
                (match_id, set_id, team_id, player_id, skill, grade, score_home, score_away, server_player_id, start_zone, end_zone, details, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW()) RETURNING id`);

            const insertResult = await db.query(insertSql, insertParams);
            const insertedId = insertResult.insertId || insertResult.rows?.[0]?.id;

            if (!insertedId) {
                console.error('Insert did not return insertId or row');
                return res.status(500).json({ error: 'Failed to persist match event' });
            }

            // Fetch the inserted row to ensure we emit the exact DB representation
            const fetched = await db.query('SELECT * FROM match_events WHERE id = ?', [insertedId]);
            const insertedRow = fetched.rows && fetched.rows.length > 0 ? fetched.rows[0] : null;

            if (!insertedRow) {
                console.error('Inserted match_event not found after insert, id=', insertedId);
                return res.status(500).json({ error: 'Failed to read back inserted match event' });
            }

            insertedRow.local_event_id = local_event_id || null;

            if (io) {
                io.to(`match_${matchId}`).emit('match_event', insertedRow);
            }

            res.json({ success: true, event: insertedRow });
        } catch (err) {
            console.error("Save Event Error", err);
            let validEnums = "";
            try {
                const enumRes = await db.query("SELECT 'A', 'B', 'S', 'D', 'R' AS enumlabel");
                validEnums = enumRes.rows.map(r => r.enumlabel).join(', ');
            } catch(e) {}
            const msg = err.message;
            res.status(500).json({ error: "Database error: " + msg });
        }
    },

    // 4. บันทึก Lineup (แตก Array ลง p1-p6)
    async saveLineup(req, res) {
        const client = await db.pool.connect();
        let matchId = null;
        let team_id = null;
        let set_number = null;
        let pIds = [];
        let libero_id = null;
        const maxRetries = 3;
        let attempt = 0;

        const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

        try {
            matchId = req.params.matchId;
            const { team_id: bodyTeamId, set_number: bodySetNumber, player_positions, libero_id: bodyLiberoId } = req.body;
            team_id = bodyTeamId;
            set_number = bodySetNumber;
            libero_id = bodyLiberoId;

            if (!team_id || !set_number) {
                return res.status(400).json({ error: "Missing required fields: team_id or set_number" });
            }

            if (!Array.isArray(player_positions)) {
                return res.status(400).json({ error: "Missing required field: player_positions" });
            }

            pIds = player_positions.map(p => (p && typeof p === 'object' && p.id) ? p.id : p);

            while (true) {
                try {
                    await client.query('BEGIN');

                    const ids = [...new Set(pIds.filter(Boolean))];
                    let lineupSnapshot = [];
                    if (ids.length) {
                        const registered = await client.query(`SELECT p.id,p.team_id,p.first_name,p.last_name,
                            p.first_name_th,p.last_name_th,p.first_name_en,p.last_name_en,
                            COALESCE(ep.number,p.number) AS number,COALESCE(ep.role,p.position) AS role,
                            COALESCE(ep.role,p.position) AS position,ep.athlete_snapshot
                            FROM players p JOIN matches m ON m.id=?
                            LEFT JOIN team_entries te ON te.competition_id=m.competition_id AND te.team_id=p.team_id
                            LEFT JOIN team_entry_players ep ON ep.team_entry_id=te.id AND ep.player_id=p.id
                            WHERE p.id IN (${ids.map(() => '?').join(',')})`, [matchId,...ids]);
                        const match = (await client.query('SELECT match_setup FROM matches WHERE id=?', [matchId])).rows[0];
                        const setup = parseSetup(match?.match_setup);
                        const players = registered.rows.map(restoreSnapshot).map(player => {
                            const override = [...(setup?.home?.players || []),...(setup?.away?.players || [])]
                                .find(p => String(p.id) === String(player.id));
                            return { ...player, ...override };
                        });
                        lineupSnapshot = pIds.map(id => players.find(p => String(p.id) === String(id)) || null);
                    }

                    await client.query(`
                        DELETE FROM match_lineups
                        WHERE match_id = ? AND team_id = ? AND set_number = ?
                    `, [matchId, team_id, set_number]);

                    await client.query(sqlDialect(`
                        INSERT INTO match_lineups
                        (match_id, team_id, set_number, player_id_p1, player_id_p2, player_id_p3, player_id_p4, player_id_p5, player_id_p6, libero_id, player_positions)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `, `
                        INSERT INTO match_lineups
                        (match_id, team_id, set_number, player_id_p1, player_id_p2, player_id_p3, player_id_p4, player_id_p5, player_id_p6, libero_id, player_positions)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`), [
                        matchId,
                        team_id,
                        set_number,
                        pIds[0] || null,
                        pIds[1] || null,
                        pIds[2] || null,
                        pIds[3] || null,
                        pIds[4] || null,
                        pIds[5] || null,
                        libero_id,
                        JSON.stringify({ version: 1, players: lineupSnapshot })
                    ]);

                    await client.query('COMMIT');
                    break;
                } catch (innerErr) {
                    await client.query('ROLLBACK');
                    // PostgreSQL aborts the outer transaction on deadlock. A nested
                    // controller cannot retry until that owner has rolled it back.
                    if (!client.managedTransaction && innerErr && innerErr.code === 'ER_LOCK_DEADLOCK' && attempt < maxRetries) {
                        attempt += 1;
                        console.warn(`Deadlock detected in saveLineup, retrying attempt ${attempt}/${maxRetries}`);
                        await sleep(100 * attempt);
                        continue;
                    }
                    throw innerErr;
                }
            }

            const io = req.app.get('io');
            if (io) {
                io.to(`match_${matchId}`).emit('match_updated', { id: matchId });
            }

            res.json({ success: true });
        } catch (err) {
            await client.query('ROLLBACK');
            console.error("Save Lineup Error", err);
            console.error("Payload:", { matchId, team_id, set_number, pIds, libero_id });
            res.status(500).json({ error: "Database error", details: err.message });
        } finally {
            client.release();
        }
    },

    // --- [เพิ่มใหม่] Master Data สำหรับเจ้าหน้าที่ ---
    async getAllReferees(req, res) {
        try {
            const result = await db.query('SELECT * FROM referees ORDER BY firstname ASC');
            res.json(result.rows);
        } catch (err) {
            console.error("Get Referees Error", err);
            res.status(500).json({ error: "Database error" });
        }
    },

    async getAllScorers(req, res) {
        try {
            const result = await db.query('SELECT * FROM scorers ORDER BY firstname ASC');
            res.json(result.rows);
        } catch (err) {
            console.error("Get Scorers Error", err);
            res.status(500).json({ error: "Database error" });
        }
    },

    async getAllLineJudges(req, res) {
        try {
            const result = await db.query('SELECT * FROM line_judges ORDER BY firstname ASC');
            res.json(result.rows);
        } catch (err) {
            console.error("Get Line Judges Error", err);
            res.status(500).json({ error: "Database error" });
        }
    },

    // --- [เพิ่มใหม่] อัปเดตรายชื่อเจ้าหน้าที่ในแมตช์ ---
    async updateMatchOfficials(req, res) {
        try {
            const { matchId } = req.params;
            const {
                referee_1_id, referee_2_id, scorer_id,
                line_judge_1_id, line_judge_2_id, line_judge_3_id, line_judge_4_id,

                // New Fields
                rr_name, rr_country, rr_code,
                rc_name, rc_country, rc_code,
                assistant_scorer_name, assistant_scorer_country, assistant_scorer_code,
                td_name, td_country, td_code,
                rd_name, rd_country, rd_code,
                scorer_name, scorer_country, scorer_code,

                // Match settings from Confirm Setup
                has_challenge, match_number, age_group_id, category, pool_name, round_name, city, location, country
            } = req.body;

            await db.query(`
                UPDATE matches
                SET referee_1_id = ?,
                    referee_2_id = ?,
                    scorer_id = ?,
                    line_judge_1_id = ?,
                    line_judge_2_id = ?,
                    line_judge_3_id = ?,
                    line_judge_4_id = ?,

                    rr_name = ?, rr_country = ?, rr_code = ?,
                    rc_name = ?, rc_country = ?, rc_code = ?,
                    assistant_scorer_name = ?, assistant_scorer_country = ?, assistant_scorer_code = ?,
                    td_name = ?, td_country = ?, td_code = ?,
                    rd_name = ?, rd_country = ?, rd_code = ?,
                    scorer_name = ?, scorer_country = ?, scorer_code = ?,

                    has_challenge = ?,
                    match_number = ?,
                    age_group_id = COALESCE(?, age_group_id),
                    category = COALESCE(?, category),
                    pool_name = ?,
                    round_name = ?,
                    city = ?,
                    location = ?,
                    country = ?
                WHERE id = ?
            `, [
                referee_1_id || null,
                referee_2_id || null,
                scorer_id || null,
                line_judge_1_id || null,
                line_judge_2_id || null,
                line_judge_3_id || null,
                line_judge_4_id || null,

                rr_name || null, rr_country || null, rr_code || null,
                rc_name || null, rc_country || null, rc_code || null,
                assistant_scorer_name || null, assistant_scorer_country || null, assistant_scorer_code || null,
                td_name || null, td_country || null, td_code || null,
                rd_name || null, rd_country || null, rd_code || null,
                scorer_name || null, scorer_country || null, scorer_code || null,

                has_challenge !== undefined ? has_challenge : null,
                match_number !== undefined ? match_number : null,
                age_group_id || null,
                category || null,
                pool_name || null,
                round_name || null,
                city || null,
                location || null,
                country || null,
                matchId
            ]);

            const io = req.app.get('io');
            if (io) {
                io.to(`match_${matchId}`).emit('match_updated', { id: matchId });
            }

            res.json({ success: true, message: "Match officials and setup updated" });
        } catch (err) {
            console.error("Update Officials Error", err);
            res.status(500).json({ error: "Database error: " + err.message });
        }
    },

    // ✅ ฟังก์ชันจบเซต
    async updateMatchRoster(req, res) {
        const client = await db.pool.connect();
        try {
            const { matchId } = req.params;
            const { homePlayers = [], awayPlayers = [] } = req.body;

            const matchRes = await client.query(`
                SELECT m.id,m.competition_id,m.home_team_id,m.away_team_id,m.match_setup,m.status,
                    COALESCE(m.age_group_id,c.age_group_id) AS age_group_id,c.gender AS competition_gender
                FROM matches m LEFT JOIN competitions c ON c.id=m.competition_id
                WHERE m.id = ?
            `, [matchId]);

            if (matchRes.rows.length === 0) {
                return res.status(404).json({ error: 'Match not found' });
            }

            const match = matchRes.rows[0];
            if (match.status && match.status !== 'scheduled') {
                return res.status(409).json({ error: 'แมตช์เริ่ม Live แล้ว ไม่สามารถเปลี่ยนรายชื่อนักกีฬา / Match roster is locked after Live' });
            }
            // Keep match selections in the match snapshot, never overwrite the competition roster.
            if (!match.match_setup && match.competition_id) {
                const competition = (await db.query('SELECT * FROM competitions WHERE id=?', [match.competition_id])).rows[0];
                const scoring = typeof competition.scoring_config === 'string' ? JSON.parse(competition.scoring_config) : competition.scoring_config || {};
                const setup = {
                    title: competition.title, gender: competition.gender, maxSets: competition.max_sets || 3,
                    pointsPerSet: scoring.regular_set_points || 25, decidingSetPoints: scoring.deciding_set_points || 15,
                };
                for (const side of ['home','away']) {
                    const teamId = match[`${side}_team_id`];
                    const team = (await db.query('SELECT * FROM teams WHERE id=?', [teamId])).rows[0];
                    const roster = await getRosterPlayersForMatchTeam(match.competition_id, teamId,
                        'p.*,tep.number AS number,tep.role AS position,tep.is_captain AS is_captain,tep.is_libero1 AS is_libero1,tep.is_libero2 AS is_libero2',
                        'p.*', { requireEntryRoster: true });
                    const players = roster.rows.map(player => ({ ...player, role: Number(player.is_libero1) ? 'L1' : Number(player.is_libero2) ? 'L2' : '',
                        is_captain: Number(player.is_captain) }));
                    for (const player of players) if (player.is_captain) player.role += player.role ? '+C' : 'C';
                    setup[side] = { name: team.name, name_th: team.name_th, name_en: team.name_en, code: team.code || '', players,
                        staff: await getMatchTeamStaff(db,match,side) };
                }
                match.match_setup = setup;
            }
            if (match.match_setup) {
                const setup = parseSetup(match.match_setup);
                for (const [side, submitted] of [['home', homePlayers], ['away', awayPlayers]]) {
                    if (!Array.isArray(submitted)) return res.status(400).json({ error: 'Invalid roster' });
                    const current = setup[side];
                    const registered = match.competition_id ? await getRosterPlayersForMatchTeam(match.competition_id, match[`${side}_team_id`],
                        'p.*,tep.number AS number,tep.role AS role,tep.athlete_snapshot', 'p.*',
                        { requireEntryRoster: true, ageGroupId: match.age_group_id, gender: match.competition_gender }) : null;
                    const eligible = registered ? registered.rows.map(restoreSnapshot) : current.players;
                    const ids = new Set(eligible.map(p => Number(p.id)));
                    const selected = submitted.map(normalizeRosterPlayer).filter(p => p.selected);
                    const players = selected.map(p => ({ ...eligible.find(row => Number(row.id) === p.id), id: p.id, number: p.number, role: ['C','L1','L2','L1+C','L2+C'].includes(p.role) ? p.role : '' }));
                    setup[side] = normalizeTeam({ ...current, players }, ids);
                }
                await client.query('UPDATE matches SET match_setup=?, match_setup_revision=match_setup_revision+1 WHERE id=?', [JSON.stringify(setup), matchId]);
                req.app.get('io')?.to(`match_${matchId}`).emit('roster_updated', { id: matchId });
                return res.json({ success: true, message: 'Match roster updated' });
            }
            const rosterByTeam = [
                { teamId: match.home_team_id, players: Array.isArray(homePlayers) ? homePlayers : [] },
                { teamId: match.away_team_id, players: Array.isArray(awayPlayers) ? awayPlayers : [] },
            ];

            await client.query('BEGIN');

            for (const teamRoster of rosterByTeam) {
                if (!teamRoster.teamId || teamRoster.players.length === 0) continue;

                const normalizedPlayersById = new Map();
                teamRoster.players
                    .map(normalizeRosterPlayer)
                    .filter((player) => player.id)
                    .forEach((player) => normalizedPlayersById.set(player.id, player));
                const normalizedPlayers = [...normalizedPlayersById.values()];

                if (normalizedPlayers.length === 0) continue;

                const selectedNumberCounts = new Map();
                normalizedPlayers
                    .filter((player) => player.selected && player.number)
                    .forEach((player) => selectedNumberCounts.set(
                        player.number,
                        (selectedNumberCounts.get(player.number) || 0) + 1
                    ));
                const duplicateSelectedNumbers = [...selectedNumberCounts.entries()]
                    .filter(([, count]) => count > 1)
                    .map(([number]) => number);
                if (duplicateSelectedNumbers.length > 0) {
                    await client.query('ROLLBACK');
                    return res.status(400).json({
                        error: `Duplicate selected player number: ${duplicateSelectedNumbers.join(', ')}`
                    });
                }

                const playerIds = normalizedPlayers.map((player) => player.id);
                const placeholders = playerIds.map(() => '?').join(',');
                const existingPlayers = await client.query(
                    `SELECT p.id
                     FROM players p
                     WHERE p.id IN (${placeholders})
                       AND (
                         p.team_id = ?
                         OR EXISTS (
                           SELECT 1
                           FROM team_entry_players tep
                           JOIN team_entries te ON te.id = tep.team_entry_id
                           WHERE tep.player_id = p.id
                             AND te.competition_id = ?
                             AND te.team_id = ?
                         )
                       )`,
                    [...playerIds, teamRoster.teamId, match.competition_id, teamRoster.teamId]
                );
                const validPlayerIds = new Set(existingPlayers.rows.map((player) => Number(player.id)));

                if (validPlayerIds.size !== playerIds.length) {
                    await client.query('ROLLBACK');
                    return res.status(400).json({ error: 'One or more players do not belong to this match team' });
                }

                const entryRes = match.competition_id
                    ? await client.query(
                        'SELECT id FROM team_entries WHERE competition_id = ? AND team_id = ? LIMIT 1',
                        [match.competition_id, teamRoster.teamId]
                    )
                    : { rows: [] };
                const entryId = entryRes.rows[0]?.id || null;

                if (entryId) {
                    await client.query('DELETE FROM team_entry_players WHERE team_entry_id = ?', [entryId]);
                }

                for (const player of normalizedPlayers) {
                    if (entryId) {
                        await client.query(sqlDialect(`
                            INSERT INTO team_entry_players
                                (team_entry_id, player_id, number, role, is_captain, is_libero1, is_libero2, is_playing)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        `, `
                            INSERT INTO team_entry_players
                                (team_entry_id, player_id, number, role, is_captain, is_libero1, is_libero2, is_playing)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`), [
                            entryId,
                            player.id,
                            player.selected ? player.number : null,
                            player.role,
                            player.isCaptain ? 1 : 0,
                            player.isLibero1 ? 1 : 0,
                            player.isLibero2 ? 1 : 0,
                            player.selected ? 1 : 0,
                        ]);
                    } else {
                        await client.query(
                            `UPDATE players
                             SET is_captain = ?,
                                 is_libero1 = ?,
                                 is_libero2 = ?,
                                 is_playing = ?
                             WHERE id = ? AND team_id = ?`,
                            [
                                player.isCaptain ? 1 : 0,
                                player.isLibero1 ? 1 : 0,
                                player.isLibero2 ? 1 : 0,
                                player.selected ? 1 : 0,
                                player.id,
                                teamRoster.teamId,
                            ]
                        );
                    }
                }
            }

            await client.query('COMMIT');

            const io = req.app.get('io');
            if (io) {
                io.to(`match_${matchId}`).emit('roster_updated', { id: matchId });
            }

            res.json({ success: true, message: 'Roster updated' });
        } catch (err) {
            await client.query('ROLLBACK');
            console.error("Update Match Roster Error", err);
            res.status(err.status || 500).json({ error: err.status ? err.message : "Database error: " + err.message });
        } finally {
            client.release();
        }
    },

    async startSet(req, res) {
        try {
            const { matchId } = req.params;
            const { setNumber } = req.body;
            const normalizedSetNumber = Number(setNumber);

            if (!Number.isInteger(normalizedSetNumber) || normalizedSetNumber < 1) {
                return res.status(400).json({ error: "Valid set number is required" });
            }
            await require('../utils/manualTeamRoster').assertManualRostersReady(db,matchId);

            const hasStartTime = await hasTableColumn('match_sets', 'start_time');
            if (hasStartTime) {
                const existingSet = await db.query(
                    'SELECT id, start_time FROM match_sets WHERE match_id = ? AND set_number = ? LIMIT 1',
                    [matchId, normalizedSetNumber]
                );

                if (existingSet.rows.length > 0) {
                    await db.query(
                        'UPDATE match_sets SET start_time = COALESCE(start_time, NOW()) WHERE id = ?',
                        [existingSet.rows[0].id]
                    );
                } else {
                    try {
                        await db.query(
                            sqlDialect('INSERT INTO match_sets (match_id, set_number, start_time) VALUES (?, ?, NOW())', "INSERT INTO match_sets (match_id, set_number, start_time) VALUES (?, ?, NOW()) RETURNING id"),
                            [matchId, normalizedSetNumber]
                        );
                    } catch (insertErr) {
                        console.warn('Unable to persist set start row; continuing without start_time:', insertErr.message);
                    }
                }
            }

            const hasCurrentSetColumn = await hasTableColumn('matches', 'current_set');
            const currentSetSql = hasCurrentSetColumn ? ', current_set = ?' : '';
            const currentSetParams = hasCurrentSetColumn
                ? [normalizedSetNumber, matchId]
                : [matchId];
            const rosterTeams = (await db.query('SELECT home_team_id,away_team_id,competition_id,age_group_id,status,match_setup,manual_owner_id FROM matches WHERE id=?', [matchId])).rows[0];
            const rosterTeamIds = [...new Set([rosterTeams?.home_team_id, rosterTeams?.away_team_id].filter(Boolean))].sort((a,b) => Number(a)-Number(b));
            // Capture the latest eligible roster before switching to Live, then freeze it.
            for (const teamId of rosterTeamIds) await refreshTeamEntries(db, teamId);
            if (rosterTeams?.status === 'scheduled' && rosterTeams.competition_id && !rosterTeams.manual_owner_id && rosterTeams.match_setup) {
                const setup = parseSetup(rosterTeams.match_setup);
                for (const side of ['home','away']) {
                    const result = await db.query(`SELECT p.*,ep.number AS number,ep.role AS role,
                        ep.is_captain AS is_captain,ep.is_libero1 AS is_libero1,ep.is_libero2 AS is_libero2,
                        ep.is_playing AS is_playing,ep.athlete_snapshot
                        FROM team_entry_players ep JOIN team_entries te ON te.id=ep.team_entry_id
                        JOIN competitions c ON c.id=te.competition_id JOIN players p ON p.id=ep.player_id
                        WHERE te.competition_id=? AND te.team_id=?
                        AND (COALESCE(te.age_group_id,c.age_group_id)=COALESCE(?,c.age_group_id)
                            OR (COALESCE(te.age_group_id,c.age_group_id) IS NULL AND COALESCE(?,c.age_group_id) IS NULL))
                        ORDER BY ep.number,p.id`,[rosterTeams.competition_id,rosterTeams[`${side}_team_id`],rosterTeams.age_group_id,rosterTeams.age_group_id]);
                    const players = result.rows.map(restoreSnapshot).map(player => ({
                        ...Object.fromEntries(['id','number','role','first_name','last_name',...playerNameFields,'position','is_captain','is_libero1','is_libero2','is_playing'].map(field => [field,player[field] ?? null])),
                        is_libero: Number(player.is_libero1) === 1 || Number(player.is_libero2) === 1 || ['L','L1','L2','L1+C','L2+C'].includes(player.role) ? 1 : 0,
                    }));
                    setup[side] = { ...setup[side], players:setupPlayers(rosterTeams,side,players,{syncBeforeLive:true}) };
                }
                await db.query('UPDATE matches SET match_setup=? WHERE id=?',[JSON.stringify(setup),matchId]);
            }
            await db.query(
                `UPDATE matches
                 SET status = 'live'${currentSetSql}
                 WHERE id = ? AND (status IS NULL OR status IN ('scheduled', 'live'))`,
                currentSetParams
            );
            for (const teamId of rosterTeamIds) await refreshTeamEntries(db, teamId);

            const io = req.app.get('io');
            if (io) {
                io.to(`match_${matchId}`).emit('match_updated', { id: matchId });
            }

            res.json({ success: true });
        } catch (err) {
            console.error("StartSet Error:", err);
            res.status(err.status||500).json({ error: err.message });
        }
    },

    async endSet(req, res) {
        const client = await db.pool.connect();

        try {
            await client.query("BEGIN");

            const { matchId } = req.params;
            const { setNumber, homeScore, awayScore, duration } = req.body;

            if (!setNumber || homeScore == null || awayScore == null) {
                await client.query("ROLLBACK");
                return res.status(400).json({ error: "Missing set data" });
            }

            const match = (await client.query('SELECT * FROM matches WHERE id=? FOR UPDATE', [matchId])).rows[0];
            if (!match) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Match not found' });
            }
            const rules = await loadScoreRules(client, match);
            const sets = await readCompletedSets(client, matchId);
            const existing = sets.find(set => Number(set.set_number) === Number(setNumber));
            if (existing && (Number(existing.home_score) !== Number(homeScore) || Number(existing.away_score) !== Number(awayScore))) {
                await client.query('ROLLBACK');
                return res.status(409).json({ error: 'A completed set cannot be overwritten from the scorer console' });
            }
            const completed = existing ? sets : [...sets, { set_number: setNumber, home_score: homeScore, away_score: awayScore }];
            const result = summarizeSets(completed, rules, 400);
            const { home: homeSets, away: awaySets } = result;
            const setScores = JSON.stringify(completed.map(set => `${set.home_score}-${set.away_score}`));
            const isMatchFinished = Boolean(result.winner);
            const winnerId = result.winner ? match[result.winner + '_team_id'] : null;
            if (existing) {
                await client.query('COMMIT');
                return res.json({ success: true, currentSets: { home: homeSets, away: awaySets },
                    nextSet: Number(setNumber) + 1, matchFinished: isMatchFinished, winner: winnerId });
            }
            if (['completed', 'cancelled'].includes(match.status)) {
                await client.query('ROLLBACK');
                return res.status(409).json({ error: 'Match is locked' });
            }

            // 1️ ตรวจสอบว่ามีเซตนี้แล้วหรือยัง (กันกดซ้ำ)
            const existingSet = await client.query(
                `SELECT id, home_score, away_score FROM match_sets WHERE match_id=? AND set_number=?`,
                [matchId, setNumber]
            );

            if (existingSet.rows.length > 0) {
                const existingRow = existingSet.rows[0];
                const hasStartTime = await hasTableColumn('match_sets', 'start_time');
                await client.query(
                    `UPDATE match_sets
                     SET home_score = ?, away_score = ?, duration_minutes = ?, end_time = NOW()
                     ${hasStartTime ? ', start_time = COALESCE(start_time, NOW())' : ''}
                     WHERE id = ?`,
                    [homeScore, awayScore, duration || 0, existingRow.id]
                );
            } else {
                await client.query(
                    sqlDialect(`INSERT INTO match_sets
        (match_id, set_number, home_score, away_score, duration_minutes, end_time)
        VALUES (?, ?, ?, ?, ?, NOW())`, `INSERT INTO match_sets
        (match_id, set_number, home_score, away_score, duration_minutes, end_time)
        VALUES (?, ?, ?, ?, ?, NOW()) RETURNING id`),
                    [matchId, setNumber, homeScore, awayScore, duration || 0]
                );
            }

            // 5️ อัปเดต matches
            await client.query(
                `
        UPDATE matches
        SET
            home_set_score = ?,
            away_set_score = ?,
            set_scores = ?,
            team_a_score = 0,
            team_b_score = 0
        WHERE id = ?
        `,
                [homeSets, awaySets, setScores, matchId]
            );

            // 7️ ถ้าแมตช์จบ
            if (isMatchFinished) {
                await client.query(
                    `
            UPDATE matches
            SET
            status = 'completed',
            winner_team_id = ?
            WHERE id = ?
        `,
                    [winnerId, matchId]
                );
            }

            await client.query("COMMIT");

            const io = req.app.get('io');
            if (io) {
                io.to(`match_${matchId}`).emit('match_updated', { id: matchId });
            }

            res.json({
                success: true,
                message: isMatchFinished ? "Match Finished" : "Set Finished",
                currentSets: {
                    home: homeSets,
                    away: awaySets,
                },
                nextSet: Number(setNumber) + 1,
                matchFinished: isMatchFinished,
                winner: winnerId,
            });
        } catch (err) {
            await client.query("ROLLBACK");
            console.error("EndSet Error:", err);
            res.status(err.status || 500).json({ error: err.message });
        } finally {
            client.release();
        }
    },

    // เพิ่มฟังก์ชันดึงข้อมูลสำหรับ Match Roster PDF
    async getMatchRosterData(req, res) {
        try {
            const { matchId } = req.params;

            // 1. ดึงรายละเอียดแมตช์ และ Competition (Category, Age Group)
            const matchResult = await db.query(`
                SELECT
                    m.*,
                    t1.name as home_team_name, t1.name_th as home_team_name_th, t1.name_en as home_team_name_en, t1.code as home_team_code, t1.logo_url as home_logo_url, t1.coach as home_coach,
                    t2.name as away_team_name, t2.name_th as away_team_name_th, t2.name_en as away_team_name_en, t2.code as away_team_code, t2.logo_url as away_logo_url, t2.coach as away_coach,
                    COALESCE(m.manual_title, c.title) as competition_name, COALESCE(m.manual_title, c.title) as competition_title, CASE WHEN m.manual_title IS NULL THEN c.title_th END as competition_name_th, CASE WHEN m.manual_title IS NULL THEN c.title_en END as competition_name_en,
                    c.gender as competition_gender, c.sport as competition_sport,
                    c.start_date as start_date, c.end_date as end_date,
                    COALESCE(c.max_sets, m.max_sets, 5) as max_sets,
                    COALESCE(c.max_players, 14) as competition_max_players,
                    COALESCE(m.age_group_id, c.age_group_id) as match_age_group_id,
                    ag.name as age_group_name
                FROM matches m
                LEFT JOIN teams t1 ON m.home_team_id = t1.id
                LEFT JOIN teams t2 ON m.away_team_id = t2.id
                LEFT JOIN competitions c ON m.competition_id = c.id
                LEFT JOIN age_groups ag ON ag.id = COALESCE(m.age_group_id, c.age_group_id)
                WHERE m.id = ?
            `, [matchId]);

            if (matchResult.rows.length === 0) {
                return res.status(404).json({ error: "Match not found" });
            }

            const rosterGender = matchResult.rows[0].competition_gender;
            const match = applyMatchSetup(matchResult.rows[0]);

            let stadiumName = null;
            let stadiumCity = null;
            if (match.location !== null && match.location !== undefined && match.location !== '') {
                const stadiumResult = await db.query(sqlDialect(`
                    SELECT name, address
                    FROM stadiums
                    WHERE CAST(id AS CHAR) = ? OR name = ?
                    ORDER BY CASE WHEN CAST(id AS CHAR) = ? THEN 0 ELSE 1 END
                    LIMIT 1
                `, `
                    SELECT name, address
                    FROM stadiums
                    WHERE CAST(id AS text) = ? OR name = ?
                    ORDER BY CASE WHEN CAST(id AS text) = ? THEN 0 ELSE 1 END
                    LIMIT 1
                `), [String(match.location), String(match.location), String(match.location)]);

                if (stadiumResult.rows[0]) {
                    stadiumName = stadiumResult.rows[0].name;
                    stadiumCity = stadiumResult.rows[0].address;
                }
            }

            match.stadium_name = stadiumName;
            match.stadium_city = stadiumCity;

            // 2. ดึงนักกีฬา และระบุ Captain/Libero
            const playerColumnsResult = await db.query(sqlDialect('SHOW COLUMNS FROM players', "SELECT column_name AS \"Field\", data_type AS \"Type\" FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='players'"));
            const playerColumnNames = new Set((playerColumnsResult.rows || []).map((col) => col.Field));
            const entryColumnsResult = await db.query(sqlDialect('SHOW COLUMNS FROM team_entry_players', "SELECT column_name AS \"Field\", data_type AS \"Type\" FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='team_entry_players'"));
            const entryColumnNames = new Set((entryColumnsResult.rows || []).map((col) => col.Field));
            const entryRoleExpr = entryColumnNames.has('role') ? 'tep.role' : 'NULL';
            const entryNumberExpr = entryColumnNames.has('number') ? 'tep.number' : 'NULL';
            const entryCaptainExpr = entryColumnNames.has('is_captain') ? 'tep.is_captain' : 'NULL';
            const entryLibero1Expr = entryColumnNames.has('is_libero1') ? 'tep.is_libero1' : 'NULL';
            const entryLibero2Expr = entryColumnNames.has('is_libero2') ? 'tep.is_libero2' : 'NULL';
            const playerCaptainExpr = playerColumnNames.has('is_captain') ? 'p.is_captain' : '0';
            const playerLibero1Expr = playerColumnNames.has('is_libero1') ? 'p.is_libero1' : '0';
            const playerLibero2Expr = playerColumnNames.has('is_libero2') ? 'p.is_libero2' : '0';
            const playerSelectFields = [
                'p.id',
                'p.team_id',
                'p.first_name',
                'p.last_name',                `COALESCE(${entryNumberExpr}, p.number) as number`,
                'p.gender',
                'te.age_group_id as entry_age_group_id',
                'te.gender as entry_gender',
                `COALESCE(${entryRoleExpr}, p.position) as position`,
                `COALESCE(${entryRoleExpr}, p.position) as role`,
                `COALESCE(${entryCaptainExpr}, ${playerCaptainExpr}, 0) as is_captain`,
                `COALESCE(${entryLibero1Expr}, ${playerLibero1Expr}, 0) as is_libero1`,
                `COALESCE(${entryLibero2Expr}, ${playerLibero2Expr}, 0) as is_libero2`
            ];
            const fallbackSelectFields = [
                'p.id',
                'p.team_id',
                'p.first_name',
                'p.last_name',                'p.number',
                'p.gender',
                'NULL as entry_age_group_id',
                'p.gender as entry_gender',
                'p.position',
                'p.position as role',
                `${playerCaptainExpr} as is_captain`,
                `${playerLibero1Expr} as is_libero1`,
                `${playerLibero2Expr} as is_libero2`
            ];

            // Report identity fields must come from the registered athlete record.
            for (const field of playerNameFields) {
                if (playerColumnNames.has(field)) {
                    playerSelectFields.push(`p.${field}`);
                    fallbackSelectFields.push(`p.${field}`);
                }
            }
            for (const [alias, candidates] of Object.entries({ nationality: ['nationality', 'country'], birth_date: ['birth_date', 'birthdate', 'date_of_birth', 'dob'] })) {
                const field = candidates.find(candidate => playerColumnNames.has(candidate));
                if (field) {
                    const expression = alias === 'birth_date' ? sqlDialect(`DATE_FORMAT(p.${field}, '%Y-%m-%d')`, `to_char(p.${field}, 'YYYY-MM-DD')`) : `p.${field}`;
                    playerSelectFields.push(`${expression} AS ${alias}`);
                    fallbackSelectFields.push(`${expression} AS ${alias}`);
                }
            }
            playerSelectFields.push('p.position AS playing_position'); fallbackSelectFields.push('p.position AS playing_position');
            for (const field of ['first_name_th','last_name_th','first_name_en','last_name_en']) if (playerColumnNames.has(field)) {
                playerSelectFields.push('p.' + field); fallbackSelectFields.push('p.' + field);
            }
            if (playerColumnNames.has('photo')) {
                playerSelectFields.push('p.photo');
                fallbackSelectFields.push('p.photo');
            }
            if (playerColumnNames.has('is_playing')) {
                const entryPlayingExpr = entryColumnNames.has('is_playing') ? 'tep.is_playing' : 'NULL';
                playerSelectFields.push(`COALESCE(${entryPlayingExpr}, p.is_playing) as is_playing`);
                fallbackSelectFields.push('p.is_playing');
            }

            const rosterQueryOptions = {
                entryHasIsPlaying: entryColumnNames.has('is_playing'),
                playerHasIsPlaying: playerColumnNames.has('is_playing'),
                ageGroupId: match.match_age_group_id,
                gender: rosterGender,
                requireEntryRoster: true,
                allowRegisteredTeamGenderFallback: true
            };

            const buildPlayersPayload = (rows = []) =>
                rows.map((player) => {
                    const derivedRole = getRosterRole(player);
                    const role = String(derivedRole || '').trim().toUpperCase();
                    const isLibero = Number(player.is_libero1 || 0) === 1
                        || Number(player.is_libero2 || 0) === 1
                        || ['L', 'LIBERO', 'L1', 'L2'].includes(role);
                    return {
                        ...player,
                        role: ['C', 'L1', 'L2', 'L1+C', 'L2+C'].includes(role) ? role : player.role,
                        is_libero: isLibero ? 1 : 0,
                        is_playing: player.is_playing !== undefined && player.is_playing !== null ? player.is_playing : true,
                    };
                });

            const homePlayersQuery = await getRosterPlayersForMatchTeam(
                match.competition_id,
                match.home_team_id,
                playerSelectFields.join(', '),
                fallbackSelectFields.join(', '),
                rosterQueryOptions
            );

            const awayPlayersQuery = await getRosterPlayersForMatchTeam(
                match.competition_id,
                match.away_team_id,
                playerSelectFields.join(', '),
                fallbackSelectFields.join(', '),
                rosterQueryOptions
            );

            const homePlayers = {
                rows: buildPlayersPayload(homePlayersQuery.rows || [])
            };

            const awayPlayers = {
                rows: buildPlayersPayload(awayPlayersQuery.rows || [])
            };

            // Staff records belong to the team. Return the complete team list instead of
            // requiring a team_entry_staff assignment for this competition/category.
            const homeStaff = {rows:await getMatchTeamStaff(db,match,'home')};
            const awayStaff = {rows:await getMatchTeamStaff(db,match,'away')};

            res.json({
                match,
                home: {
                    players: setupPlayers(match, 'home', homePlayers.rows, { fillEmpty: true, syncBeforeLive: true }),
                    availablePlayers: homePlayers.rows,
                    staff: setupStaff(match, 'home', homeStaff.rows)
                },
                away: {
                    players: setupPlayers(match, 'away', awayPlayers.rows, { fillEmpty: true, syncBeforeLive: true }),
                    availablePlayers: awayPlayers.rows,
                    staff: setupStaff(match, 'away', awayStaff.rows)
                }
            });

        } catch (err) {
            console.error("Get Match Roster Data Error:", err);
            res.status(500).json({ error: "Database error: " + err.message });
        }
    },

    // เพิ่มฟังก์ชันดึงข้อมูลจัดทำ Scoresheet PDF
    async getMatchScoresheetData(req, res) {
        try {
            const { matchId } = req.params;

            // 1. ดึงรายละเอียดแมตช์ (Official, Teams, Competition)
            const matchResult = await db.query(`
                SELECT
                    m.*,
                    t1.name as home_team_name, t1.name_th as home_team_name_th, t1.name_en as home_team_name_en, t1.code as home_team_code,
                    t2.name as away_team_name, t2.name_th as away_team_name_th, t2.name_en as away_team_name_en, t2.code as away_team_code,
                    COALESCE(m.manual_title, c.title) as competition_name, COALESCE(m.manual_title, c.title) as competition_title, CASE WHEN m.manual_title IS NULL THEN c.title_th END as competition_name_th, CASE WHEN m.manual_title IS NULL THEN c.title_en END as competition_name_en, c.gender as competition_gender, c.gender as competition_category,
                    COALESCE(m.age_group_id, c.age_group_id) as match_age_group_id,
                    ag.name as age_group_name,
                    COALESCE(c.max_sets, m.max_sets, 5) as max_sets,

                    -- Officials
                    r1.firstname as r1_firstname, r1.lastname as r1_lastname, r1.country as r1_country,
                    r2.firstname as r2_firstname, r2.lastname as r2_lastname, r2.country as r2_country,
                    s1.firstname as scorer_firstname, s1.lastname as scorer_lastname, COALESCE(s1.country, m.scorer_country) as scorer_country,
                    l1.firstname as lj1_firstname, l1.lastname as lj1_lastname, NULL as lj1_country,
                    l2.firstname as lj2_firstname, l2.lastname as lj2_lastname, NULL as lj2_country,
                    l3.firstname as lj3_firstname, l3.lastname as lj3_lastname, NULL as lj3_country,
                    l4.firstname as lj4_firstname, l4.lastname as lj4_lastname, NULL as lj4_country
                FROM matches m
                LEFT JOIN teams t1 ON m.home_team_id = t1.id
                LEFT JOIN teams t2 ON m.away_team_id = t2.id
                LEFT JOIN competitions c ON m.competition_id = c.id
                LEFT JOIN referees r1 ON m.referee_1_id = r1.id
                LEFT JOIN referees r2 ON m.referee_2_id = r2.id
                LEFT JOIN scorers s1 ON m.scorer_id = s1.id
                LEFT JOIN line_judges l1 ON m.line_judge_1_id = l1.id
                LEFT JOIN line_judges l2 ON m.line_judge_2_id = l2.id
                LEFT JOIN line_judges l3 ON m.line_judge_3_id = l3.id
                LEFT JOIN line_judges l4 ON m.line_judge_4_id = l4.id
                LEFT JOIN age_groups ag ON ag.id = COALESCE(m.age_group_id, c.age_group_id)
                WHERE m.id = ?
            `, [matchId]);

            if (matchResult.rows.length === 0) {
                return res.status(404).json({ error: "Match not found" });
            }

            const rosterGender = matchResult.rows[0].competition_gender;
            const match = applyMatchSetup(matchResult.rows[0]);

            // 2. ดึงข้อมูลเซต (Score & Duration)
            const setsResult = await db.query(`
                SELECT * FROM match_sets WHERE match_id = ? ORDER BY set_number ASC
            `, [matchId]);

            // 3. ดึง Lineup (Starting positions)
            const lineupsResult = await db.query(`
                SELECT * FROM match_lineups WHERE match_id = ? ORDER BY set_number ASC, team_id ASC
            `, [matchId]);

            // 4. ดึงรายชื่อนักกีฬาทั้งสองทีม (เฉพาะผู้เล่นที่ลงสนาม)
            const homePlayers = await getRosterPlayersForMatchTeam(
                match.competition_id,
                match.home_team_id,
                'p.id, p.first_name, p.last_name, p.first_name_th, p.last_name_th, p.first_name_en, p.last_name_en, COALESCE(tep.number, p.number) as number, COALESCE(tep.role, p.position) as position',
                'p.id, p.first_name, p.last_name, p.first_name_th, p.last_name_th, p.first_name_en, p.last_name_en, p.number, p.position',
                {
                    ageGroupId: match.match_age_group_id,
                    gender: rosterGender,
                    requireEntryRoster: true
                }
            );
            const awayPlayers = await getRosterPlayersForMatchTeam(
                match.competition_id,
                match.away_team_id,
                'p.id, p.first_name, p.last_name, p.first_name_th, p.last_name_th, p.first_name_en, p.last_name_en, COALESCE(tep.number, p.number) as number, COALESCE(tep.role, p.position) as position',
                'p.id, p.first_name, p.last_name, p.first_name_th, p.last_name_th, p.first_name_en, p.last_name_en, p.number, p.position',
                {
                    ageGroupId: match.match_age_group_id,
                    gender: rosterGender,
                    requireEntryRoster: true
                }
            );

            // 5. ดึงเหตุการณ์ (Point by Point)
            const eventsResult = await db.query(`
                SELECT me.*, me.skill AS event_type, me.set_id AS set_number
                FROM match_events me
                WHERE me.match_id = ?
                ORDER BY me.id ASC
            `, [matchId]);
            const visActionsResult = await db.query(`
                SELECT ma.*, ma.skill AS event_type, ma.set_number,
                    ma.details
                FROM match_actions ma
                WHERE ma.match_id = ? AND ma.action_type = 'VIS_STAT'
                ORDER BY ma.id ASC
            `, [matchId]);

            res.json({
                match,
                sets: setsResult.rows,
                lineups: lineupsResult.rows,
                homePlayers: setupPlayers(match, 'home', homePlayers.rows),
                awayPlayers: setupPlayers(match, 'away', awayPlayers.rows),
                events: eventsResult.rows,
                visActions: visActionsResult.rows
            });

        } catch (err) {
            console.error("Get Scoresheet Data Error:", err);
            res.status(500).json({ error: "Database error: " + err.message });
        }
    }

};

