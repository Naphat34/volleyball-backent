import TeamCourtStation from './TeamCourtStation';
import { GuardedButton } from '../../components/ui/GuardedAction';
import JerseyToken from '../../components/scorer/JerseyToken';
import { Clock, Flag, Users, ChevronLeft, RefreshCcw, Loader2, Check, X, ArrowRight as UiArrowRight } from 'lucide-react';
import useDisplayNames from '../../hooks/useDisplayNames';
import useUiTranslation from '../../hooks/useUiTranslation';
import { useOptionalLanguage } from '../../context/LanguageContext';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { io } from 'socket.io-client';

import client, { api, getSocketServerUrl } from '../../api';
import Swal from 'sweetalert2';
import { isPlayerLibero, filterActivePlayers, getPlayerId, getPlayerNumber as readPlayerNumber } from '../../utils/scorer/playerFilters';
import { getAuthToken, getStoredUser } from '../../auth/authStorage';
import { hydrateStaffPlayer } from '../../utils/scorer/staffRoster';
import { createStaffLiveStateGate } from '../../utils/scorer/staffLiveStateGate';

const preMatchSteps = [
    ['COIN_TOSS', 'เสี่ยงเหรียญ', 'Coin toss'],
    ['LINEUP', 'จัดผู้เล่นตัวจริง', 'Starting lineup'],
    ['START', 'เริ่มแข่งขัน', 'Start play'],
];

const waitingCopy = {
    COIN_TOSS: ['รอผลเสี่ยงเหรียญ', 'Waiting for the coin toss result', 'เมื่อผู้บันทึกคะแนนบันทึกผลแล้ว ระบบจะแสดงขั้นตอนถัดไปที่นี่', 'The next step will appear here once the scorer records the result.'],
    LINEUP: ['รอเริ่มการแข่งขัน', 'Waiting for play to start', 'ติดตามการเริ่มแข่งขันจากโต๊ะบันทึกคะแนน', 'Follow the scorer for the start of play.'],
    SET_ENDING: ['กำลังสรุปผลเซต', 'Set result pending'],
    SET_FINISHED: ['จบเซต', 'Set complete'],
    MATCH_FINISHED: ['จบการแข่งขัน', 'Match complete'],
};

function ConnectionStatus({ label, status, connected }) {
    return (
        <div className="flex items-center gap-x-2 gap-y-1 text-sm font-semibold">
            <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${connected ? 'bg-emerald-600' : 'bg-amber-600'}`} />
            <span className="text-slate-600">{label}</span>
            <span className={connected ? 'text-emerald-800' : 'text-amber-900'}>{status}</span>
        </div>
    );
}

// Normalize and compare gender values for roster filtering
const normalizeGender = (g) => String(g || '').trim().toLowerCase();
const isMaleGender = (g) => ['male', 'm', 'men', 'ชาย'].includes(normalizeGender(g));
const isFemaleGender = (g) => ['female', 'f', 'women', 'หญิง'].includes(normalizeGender(g));
const matchesMatchGender = (player, matchGender) => {
    if (!matchGender) return true; // no restriction
    const mg = normalizeGender(matchGender);
    if (mg === 'all' || mg === 'mix' || mg === '') return true;
    const pg = normalizeGender(player?.gender || '');
    if (!pg) return true; // unknown player gender — keep visible
    if (isMaleGender(mg)) return isMaleGender(pg);
    if (isFemaleGender(mg)) return isFemaleGender(pg);
    return true;
};
const filterByMatchGender = (roster, matchGender) => Array.isArray(roster) ? roster.filter(p => matchesMatchGender(p, matchGender)) : [];

const getLiberoTag = (p) => {
    if (!p) return 'L';
    const role = String(p.role || '').toUpperCase();
    const pos = String(p.position || '').toUpperCase();
    if (pos === 'L1' || role === 'L1' || role === 'L1+C') return 'L1';
    if (pos === 'L2' || role === 'L2' || role === 'L2+C') return 'L2';
    return 'L';
};

const getPlayerNumber = (player) => readPlayerNumber(player, {
    fields: ['number', 'entry_number', 'shirt_number', 'jersey_number'],
    fallback: '',
    preserveEmpty: true
});

const samePlayer = (a, b) => {
    const aId = getPlayerId(a);
    const bId = getPlayerId(b);
    return aId !== null && bId !== null && String(aId) === String(bId);
};

const normalizePlayerForDisplay = hydrateStaffPlayer;

const hydrateLineupPlayers = (lineupList = [], rosterList = []) => (
    Array.isArray(lineupList)
        ? lineupList.map((player) => player ? normalizePlayerForDisplay(player, rosterList) : player)
        : []
);

const hydratePlayerMap = (playerMap = {}, rosterList = []) => (
    Object.fromEntries(
        Object.entries(playerMap || {}).map(([key, player]) => [
            key,
            player ? normalizePlayerForDisplay(player, rosterList) : player
        ])
    )
);

export default function TeamStaffConsole() {
    const { matchId } = useParams();
    const { language } = useOptionalLanguage();
    return (
        <TeamCourtStation key={matchId} matchId={matchId} thai={language === 'THA'}>
            {station => <TeamStaffMatch
                key={JSON.stringify([station.side, station.teamId, station.revision, Boolean(station.token)])}
                station={station} />}
        </TeamCourtStation>
    );
}

export function TeamStaffMatch({ station }) {
    const displayNames = useDisplayNames();
    const ui = useUiTranslation();
    const { language } = useOptionalLanguage();
    const thai = language === 'THA';
    const { matchId: routeMatchId } = useParams();
    const { benchDevice, assignment, revision: benchRevision } = station;
    const matchId = benchDevice ? station.matchId : routeMatchId;
    const navigate = useNavigate();
    const { side: stationSide, teamId: stationTeamId, token: stationToken, revision: stationRevision } = station;
    const stationLocked = Boolean(stationSide && !stationToken);
    const requestRoot = `/match/${matchId}${stationSide ? '/court-station' : ''}`;
    const requestConfig = useMemo(() => stationToken
        ? { headers: { 'X-Court-Station': stationToken, 'X-Court-Revision': stationRevision } }
        : undefined, [stationToken, stationRevision]);
    const benchRequest = useCallback((method, path, data) => api.bench(method, path, benchDevice,
        { assignment, revision: benchRevision }, data), [benchDevice, assignment, benchRevision]);
    const submitRequest = data => benchDevice ? benchRequest('post', 'request', data)
        : client.post(`${requestRoot}/request`, data, requestConfig);
    const updateRequest = useCallback((requestId, data) => benchDevice ? benchRequest('put', `requests/${requestId}`, data)
        : client.put(`${requestRoot}/requests/${requestId}`, data, requestConfig), [benchDevice, benchRequest, requestRoot, requestConfig]);

    const [matchData, setMatchData] = useState(null);
    const [teamInfo, setTeamInfo] = useState(null);
    const [lineup, setLineup] = useState([]);
    const [liberoSwaps, setLiberoSwaps] = useState({});
    const [stats, setStats] = useState({ timeouts: 0, challenges: 2, substitutions: 0 });
    const [isLoading, setIsLoading] = useState(true);
    const activeRequestIdRef = useRef(null);

    // Lineup edit states
    const [roster, setRoster] = useState([]);
    const [rosterError, setRosterError] = useState(false);
    const [isSettingLineup, setIsSettingLineup] = useState(false);
    const [tempLineup, setTempLineup] = useState(Array(6).fill(null));
    const [selectedPlayerForLineup, setSelectedPlayerForLineup] = useState(null);
    const [isSubmittingLineup, setIsSubmittingLineup] = useState(false);
    const [hasPendingLineup, setHasPendingLineup] = useState(false);

    // Substitution states
    const [isSubstitutionMode, setIsSubstitutionMode] = useState(false);
    const [pendingSubstitutions, setPendingSubstitutions] = useState([]);
    const [selectedOutPlayer, setSelectedOutPlayer] = useState(null);
    const [hasPendingSubstitution, setHasPendingSubstitution] = useState(false);
    const [workflowStep, setWorkflowStep] = useState(null);
    const liveStateGateRef = useRef(null);
    useEffect(() => {
        liveStateGateRef.current = { matchId, gate: createStaffLiveStateGate() };
        return () => { liveStateGateRef.current = null; };
    }, [matchId]);
    const [subTracker, setSubTracker] = useState({ count: 0, positions: {}, usedPlayers: [] });
    const [isConnected, setIsConnected] = useState(false);
    const [isScorerConnected, setIsScorerConnected] = useState(false);

    // Video Challenge states
    const [showChallengeModal, setShowChallengeModal] = useState(false);
    const [isLastActionChallenge, setIsLastActionChallenge] = useState(null);
    const [selectedChallengeReason, setSelectedChallengeReason] = useState(null);
    const [challengeTimer, setChallengeTimer] = useState(7);
    const [hasPendingChallenge, setHasPendingChallenge] = useState(false);
    const [activeChallengeRequestId, setActiveChallengeRequestId] = useState(null);

    const teamId = teamInfo?.id;
    const teamSide = teamInfo?.side;

    const teamInfoRef = useRef(null);
    const matchDataRef = useRef(null);
    const rosterRef = useRef([]);
    const substitutionDraftRef = useRef({ isEditing: false, pendingCount: 0 });
    const lastPromptedSetRef = useRef(0);

    const getCompletedSubstitutions = useCallback(() => {
        const list = [];
        if (subTracker && subTracker.positions) {
            Object.keys(subTracker.positions).forEach(pos => {
                const posData = subTracker.positions[pos];
                if (posData) {
                    // 1. First sub (Starter -> Sub)
                    list.push({
                        outPlayer: { number: posData.starterNumber || '?', id: posData.starterId },
                        inPlayer: { number: posData.subNumber || '?', id: posData.subId },
                        score: posData.subScore || '0-0',
                        order: 1
                    });
                    // 2. Second sub (Sub -> Starter)
                    if (posData.returned) {
                        list.push({
                            outPlayer: { number: posData.subNumber || '?', id: posData.subId },
                            inPlayer: { number: posData.starterNumber || '?', id: posData.starterId },
                            score: posData.returnScore || '0-0',
                            order: 2
                        });
                    }
                }
            });
        }
        return list;
    }, [subTracker]);

    useEffect(() => {
        teamInfoRef.current = teamInfo;
    }, [teamInfo]);

    const checkAndPromptLineup = useCallback((live) => {
        if (!live) return;
        const step = live.workflowStep;
        const currentTeamInfo = teamInfoRef.current;
        if (!currentTeamInfo) return;
        const side = currentTeamInfo.side;
        
        const currentSetNum = live.matchData?.currentSet || live.matchData?.current_set || 1;
        const myLineup = side === 'home' ? live.homeLineup : live.awayLineup;
        const isLineupSet = myLineup && myLineup.length === 6 && myLineup.every(p => p !== null);

        if (step === 'LINEUP' && !isLineupSet && lastPromptedSetRef.current < currentSetNum) {
            lastPromptedSetRef.current = currentSetNum;
            setTempLineup(Array(6).fill(null));
            setSelectedPlayerForLineup(null);
        }
    }, []);

    useEffect(() => {
        matchDataRef.current = matchData;
    }, [matchData]);

    useEffect(() => {
        rosterRef.current = roster;
    }, [roster]);

    useEffect(() => {
        substitutionDraftRef.current = {
            isEditing: isSubstitutionMode,
            pendingCount: pendingSubstitutions.length
        };
    }, [isSubstitutionMode, pendingSubstitutions.length]);

    const fetchData = useCallback(async () => {
        const source = liveStateGateRef.current;
        // Slow roster queries can exceed the five-second polling interval.
        // Do not invalidate an in-flight request by starting another poll.
        if (!source) return;
        const token = source.gate.beginPoll();
        if (!token) return;
        const isCurrent = () => liveStateGateRef.current === source && source.gate.current(token);
        try {
            // 1. Fetch both Match and Live state in parallel to avoid multiple renders & stale data flash
            const benchData = benchDevice ? (await benchRequest('get', 'data')).data : null;
            if (benchData) setIsConnected(true);
            const [matchRes, liveRes] = benchData ? [{ data: benchData.match }, { data: benchData.state }] : await Promise.all([
                api.getMatchById(matchId),
                api.getLiveState(matchId)
            ]);
            const m = matchRes.data;
            const live = liveRes.data;
            if (liveStateGateRef.current !== source || !source.gate.currentRequest(token)) return;
            const acceptLive = isCurrent() && source.gate.accept(live, token);
            // Apply the workflow with the match snapshot, before slower roster requests.
            if (acceptLive) setWorkflowStep(live?.workflowStep || (m.first_serve_team_id ? 'LINEUP' : 'COIN_TOSS'));

            const user = getStoredUser();
            const isHome = String(m.home_team_id) === String(stationTeamId ?? user?.team_id);
            const isAway = String(m.away_team_id) === String(stationTeamId ?? user?.team_id);

            const isParticipant = benchDevice || [m.home_team_id, m.away_team_id].some(id => String(id) === String(user?.team_id));
            if (!isParticipant || (!isHome && !isAway)) {
                Swal.fire({uiTextLocalized:true,title:ui('ไม่อนุญาตให้เข้าถึง'),text:ui('ทีมของคุณไม่มีส่วนเกี่ยวข้องกับการแข่งขันนี้'),icon:'error'});
                navigate('/team-dashboard');
                return;
            }

            if (String(m.status || '').toLowerCase() === 'finished' || String(m.status || '').toLowerCase() === 'completed') {
                Swal.fire({uiTextLocalized:true,title:ui('การแข่งขันจบลงแล้ว'),text:ui('ไม่สามารถใช้งาน Staff Console สำหรับแมตช์ที่จบแล้วได้'),icon:'info'});
                navigate('/team-dashboard');
                return;
            }

            // 2. Construct merged match data with live scores/sets to prevent visual flashing/stuttering
            const mergedMatchData = {
                ...m,
                current_set: live?.matchData?.currentSet || live?.matchData?.current_set || m.current_set,
                currentSet: live?.matchData?.currentSet || live?.matchData?.current_set || m.currentSet || m.current_set || 1,
                score_home: live?.score ? live.score.home : (live?.matchData?.score_home !== undefined ? live.matchData.score_home : m.score_home),
                score_away: live?.score ? live.score.away : (live?.matchData?.score_away !== undefined ? live.matchData.score_away : m.score_away),
                status: live?.matchData?.status || m.status
            };
            setMatchData(previous => !acceptLive && previous ? previous : mergedMatchData);

            setTeamInfo({
                id: stationTeamId ?? user.team_id,
                name: isHome ? m.home_team_name : m.away_team_name,
                name_th: isHome ? m.home_team_name_th : m.away_team_name_th,
                name_en: isHome ? m.home_team_name_en : m.away_team_name_en,
                side: isHome ? 'home' : 'away'
            });

            // Only the match registration defines eligible players; never fall back to all team athletes.
            const rosterRes = benchData ? { data: benchData.roster } : await api.getMatchRosterData(matchId).catch(error => {
                if (liveStateGateRef.current === source && source.gate.currentRequest(token)) setRosterError(true);
                throw error;
            });
            const rosterData = rosterRes.data;
            const registered = isHome ? (rosterData?.home?.players ?? rosterData?.homeRoster) : (rosterData?.away?.players ?? rosterData?.awayRoster);
            if (!Array.isArray(registered)) {
                if (liveStateGateRef.current === source && source.gate.currentRequest(token)) setRosterError(true);
                throw new Error('Invalid match roster response');
            }
            const currentRoster = filterByMatchGender(filterActivePlayers(registered), rosterData.match?.competition_gender || mergedMatchData?.gender || m?.gender);
            if (liveStateGateRef.current !== source || !source.gate.currentRequest(token)) return;
            // Roster data remains valid when a socket event supersedes the live snapshot.
            rosterRef.current = currentRoster;
            setRosterError(false);
            setRoster(currentRoster);
            setLineup(previous => hydrateLineupPlayers(previous, currentRoster));
            setLiberoSwaps(previous => hydratePlayerMap(previous, currentRoster));
            const refreshDraftPlayer = player => player && currentRoster.some(row => samePlayer(row, player))
                ? normalizePlayerForDisplay(player, currentRoster) : null;
            setTempLineup(previous => previous.map(refreshDraftPlayer));
            setSelectedPlayerForLineup(refreshDraftPlayer);
            if (!acceptLive || !isCurrent()) return;

            const side = isHome ? 'home' : 'away';

            if (live) {
                const mySwaps = side === 'home' ? live.homeLiberoSwaps : live.awayLiberoSwaps;
                setLiberoSwaps(hydratePlayerMap(mySwaps || {}, currentRoster));
                checkAndPromptLineup(live);
            }

            // Sync rotated live lineup, fallback to DB starting lineup if not initialized yet
            const myLineup = side === 'home' ? live?.homeLineup : live?.awayLineup;
            if (myLineup && myLineup.length > 0) {
                setLineup(hydrateLineupPlayers(myLineup, currentRoster));
            } else {
                try {
                    const lineupRes = benchData ? { data: benchData.lineup } : await client.get(`/scorer/match/${matchId}/lineup`);
                    if (!isCurrent()) return;
                    const allLineups = lineupRes.data || [];
                    const teamLineupObj = allLineups.find(l => String(l.team_id) === String(stationTeamId ?? user.team_id));
                    setLineup(teamLineupObj ? hydrateLineupPlayers(teamLineupObj.lineup, currentRoster) : []);
                } catch (err) {
                    console.error("Failed to load starting lineup fallback:", err);
                }
            }

            try {
                const reqRes = benchData ? { data: benchData.pending } : stationLocked
                    ? { data: [] }
                    : await client.get(`${requestRoot}/requests/pending`, requestConfig);
                if (!isCurrent()) return;
                const myPendingLineup = reqRes.data.find(r => String(r.team_id) === String(stationTeamId ?? user.team_id) && r.request_type === 'LINEUP');
                setHasPendingLineup(!!myPendingLineup);
                if (myPendingLineup) {
                    let pendingLineupDetails = myPendingLineup.details || {};
                    if (typeof pendingLineupDetails === 'string') {
                        try {
                            pendingLineupDetails = JSON.parse(pendingLineupDetails || '{}');
                        } catch {
                            pendingLineupDetails = {};
                        }
                    }
                    const pendingPlayers = Array.isArray(pendingLineupDetails.lineup)
                        ? [...pendingLineupDetails.lineup]
                            .sort((a, b) => Number(a.position || 0) - Number(b.position || 0))
                            .map(player => ({ id: player.player_id ?? player.id, ...player }))
                        : [];
                    if (pendingPlayers.length > 0) {
                        setLineup(hydrateLineupPlayers(pendingPlayers, currentRoster));
                    }
                }

                const myPendingSub = reqRes.data.find(r => String(r.team_id) === String(stationTeamId ?? user.team_id) && r.request_type === 'SUBSTITUTION');
                setHasPendingSubstitution(!!myPendingSub);

                const myPendingChallenge = reqRes.data.find(r => String(r.team_id) === String(stationTeamId ?? user.team_id) && r.request_type === 'CHALLENGE');
                setHasPendingChallenge(!!myPendingChallenge);

                if (myPendingLineup) {
                    activeRequestIdRef.current = myPendingLineup.id;
                } else if (myPendingSub) {
                    activeRequestIdRef.current = myPendingSub.id;
                    let pendingSubDetails = myPendingSub.details || {};
                    if (typeof pendingSubDetails === 'string') {
                        try {
                            pendingSubDetails = JSON.parse(pendingSubDetails || '{}');
                        } catch {
                            pendingSubDetails = {};
                        }
                    }
                    setPendingSubstitutions(pendingSubDetails.pairs || []);
                } else if (myPendingChallenge) {
                    activeRequestIdRef.current = myPendingChallenge.id;
                    setActiveChallengeRequestId(myPendingChallenge.id);
                } else {
                    activeRequestIdRef.current = null;
                    const hasLocalSubstitutionDraft = substitutionDraftRef.current.isEditing
                        || substitutionDraftRef.current.pendingCount > 0;
                    if (!hasLocalSubstitutionDraft) {
                        setPendingSubstitutions([]);
                    }
                    setActiveChallengeRequestId(null);
                }
            } catch {
                // ignore
            }

            if (!isCurrent()) return;
            if (live) {
                setStats({
                    timeouts: live.timeouts ? live.timeouts[side] : 0,
                    challenges: live.challenges ? live.challenges[side] : 2,
                    substitutions: live.substitutions ? live.substitutions[side] : 0
                });
                if (live.subTracker && live.subTracker[side]) {
                    setSubTracker(live.subTracker[side]);
                } else {
                    setSubTracker({ count: 0, positions: {}, usedPlayers: [] });
                }
            }

        } catch (err) {
            if (benchDevice) setIsConnected(false);
            console.error("Error fetching staff data:", err);
        } finally {
            source.gate.finishPoll(token);
            if (liveStateGateRef.current === source) setIsLoading(false);
        }
    }, [matchId, navigate, checkAndPromptLineup, ui, stationTeamId, stationLocked, requestRoot, requestConfig, benchDevice, benchRequest]);

    // --- EFFECT: SOCKET.IO FOR REAL-TIME UPDATES ---
    useEffect(() => {
        if (benchDevice || !teamId || !teamSide) return;
        const source = liveStateGateRef.current;
        const socketMatchId = stationSide ? matchData?.id : matchId;
        if (!socketMatchId) return;

        const socketUrl = getSocketServerUrl(`${window.location.protocol}//${window.location.hostname}:3000`);
        const socket = io(socketUrl, {
            auth: { token: getAuthToken() },
            withCredentials: true
        });

        const joinMatch = () => {
            setIsConnected(true);
            socket.emit('join_match', {
                matchId: socketMatchId,
                role: stationLocked ? 'viewer' : 'staff',
                side: teamSide,
                ...(stationToken && { stationToken })
            });
        };
        socket.on('connect', joinMatch);

        socket.on('disconnect', () => {
            setIsConnected(false);
            setIsScorerConnected(false);
        });

        if (socket.connected) joinMatch();

        socket.on('connection_status_update', (statuses) => {
            setIsScorerConnected(statuses.scorer || false);
        });

        socket.on('request_processed', (data) => {
            if (activeRequestIdRef.current && data.id === activeRequestIdRef.current) {
                if (data.status === 'APPROVED') {
                    Swal.fire({ uiTextLocalized: true,
                        icon: 'success',
                        title: ui('คำขอได้รับการอนุมัติ'),
                        text: ui('เจ้าหน้าที่โต๊ะบันทึกดำเนินการตามคำขอของคุณแล้ว'),
                        timer: 3000,
                        toast: true,
                        position: 'top-end',
                        showConfirmButton: false
                    });
                    fetchData();
                } else if (data.status === 'REJECTED') {
                    Swal.fire({ uiTextLocalized: true,
                        icon: 'error',
                        title: ui('คำขอถูกปฏิเสธ'),
                        text: ui('กรุณาติดต่อเจ้าหน้าที่โต๊ะบันทึกโดยตรง'),
                        timer: 4000,
                        toast: true,
                        position: 'top-end',
                        showConfirmButton: false
                    });
                }
                activeRequestIdRef.current = null;
                setHasPendingLineup(false);
                setHasPendingSubstitution(false);
                setPendingSubstitutions([]);
                setHasPendingChallenge(false);
                setActiveChallengeRequestId(null);
                setShowChallengeModal(false);
            }
        });

        socket.on('live_state_updated', (live) => {
            if (live) {
                if (liveStateGateRef.current !== source || !source.gate.accept(live)) return;
                if (live.matchData) {
                    setMatchData(prev => prev ? ({
                        ...prev,
                        current_set: live.matchData.currentSet || live.matchData.current_set || prev.current_set,
                        currentSet: live.matchData.currentSet || live.matchData.current_set || prev.currentSet,
                        score_home: live.score ? live.score.home : (live.matchData.score_home !== undefined ? live.matchData.score_home : prev.score_home),
                        score_away: live.score ? live.score.away : (live.matchData.score_away !== undefined ? live.matchData.score_away : prev.score_away),
                        status: live.matchData.status || prev.status
                    }) : null);
                }
                if (live.workflowStep) {
                    setWorkflowStep(live.workflowStep);
                }
                const currentTeamInfo = teamInfoRef.current;
                if (currentTeamInfo) {
                    const side = currentTeamInfo.side;
                    setStats({
                        timeouts: live.timeouts ? live.timeouts[side] : 0,
                        challenges: live.challenges ? live.challenges[side] : 2,
                        substitutions: live.substitutions ? live.substitutions[side] : 0
                    });
                    if (live.subTracker && live.subTracker[side]) {
                        const newTracker = live.subTracker[side];
                        setSubTracker(prev => {
                            if (prev && newTracker.count > prev.count) {
                                setPendingSubstitutions([]);
                                setHasPendingSubstitution(false);
                                activeRequestIdRef.current = null;
                            }
                            return newTracker;
                        });
                    } else {
                        setSubTracker({ count: 0, positions: {}, usedPlayers: [] });
                    }
                    const myLineup = side === 'home' ? live.homeLineup : live.awayLineup;
                    if (myLineup) {
                        setLineup(hydrateLineupPlayers(myLineup, rosterRef.current));
                    }
                    const mySwaps = side === 'home' ? live.homeLiberoSwaps : live.awayLiberoSwaps;
                    setLiberoSwaps(hydratePlayerMap(mySwaps || {}, rosterRef.current));
                    checkAndPromptLineup(live);
                }
            }
        });

        socket.on('lineup_cleared', (data) => {
            const currentTeamInfo = teamInfoRef.current;
            if (currentTeamInfo && String(data.team_id) === String(currentTeamInfo.id)) {
                setLineup([]);
                setTempLineup(Array(6).fill(null));
                setSelectedPlayerForLineup(null);
                setLiberoSwaps({});
                setHasPendingLineup(false);
            }
        });

        socket.on('roster_updated', (data) => {
            const currentTeamInfo = teamInfoRef.current;
            if (currentTeamInfo && String(data.team_id) === String(currentTeamInfo.id)) {
                fetchData();
            }
        });

        socket.on('match_updated', () => {
            fetchData();
        });

        return () => {
            socket.off('connect');
            socket.off('disconnect');
            socket.off('connection_status_update');
            socket.off('request_processed');
            socket.off('live_state_updated');
            socket.off('lineup_cleared');
            socket.off('roster_updated');
            socket.off('match_updated');
            socket.disconnect();
        };
    }, [matchId, matchData?.id, teamId, teamSide, fetchData, checkAndPromptLineup, ui, stationSide, stationLocked, stationToken, benchDevice]);

    useEffect(() => {
        fetchData();
        const interval = setInterval(fetchData, benchDevice ? 2000 : 5000);
        return () => clearInterval(interval);
    }, [fetchData, benchDevice]);

    const handleRequest = async (type) => {
        const typeThai = type === 'TIMEOUT' ? 'เวลานอก' : 'ชาเลนจ์';

        const result = await Swal.fire({ uiTextLocalized: true,
            title: ui(`ยืนยันการขอ {0}?`, [typeThai]),
            text: ui(`คำขอจะถูกส่งไปยังเจ้าหน้าที่โต๊ะบันทึกเพื่อตรวจสอบ`),
            icon: 'question',
            showCancelButton: true,
            confirmButtonText: ui('ส่งคำขอ'),
            cancelButtonText: ui('ยกเลิก'),
            confirmButtonColor: '#2563eb'
        });

        if (result.isConfirmed) {
            try {
                const res = await submitRequest({
                    team_id: teamInfo.id,
                    request_type: type
                });

                // เก็บ ID คำขอที่ได้จาก Backend ไว้ตรวจสอบสถานะผ่าน Socket
                activeRequestIdRef.current = res.data.requestId;

                Swal.fire({ uiTextLocalized: true,
                    icon: 'success',
                    title: ui('ส่งคำขอเรียบร้อยแล้ว'),
                    text: ui('กรุณารอการตอบรับจากเจ้าหน้าที่'),
                    timer: 2000,
                    showConfirmButton: false
                });
            } catch (error) {
                Swal.fire({uiTextLocalized:true,title:ui('Error'),text:'ไม่สามารถส่งคำขอได้: ' + (error.response?.data?.error || error.message),icon:'error'});
            }
        }
    };

    const handleCancelSubstitutionRequest = async () => {
        if (activeRequestIdRef.current && hasPendingSubstitution) {
            try {
                // We'll just call the delete endpoint if available, or just ignore and reset locally. Let's send a DELETE or PUT CANCELLED.
                // Assuming the backend has a way to reject/delete, we'll try DELETE or just PUT status: REJECTED
                await updateRequest(activeRequestIdRef.current, { status: 'REJECTED' });
                setHasPendingSubstitution(false);
                setPendingSubstitutions([]);
                activeRequestIdRef.current = null;
            } catch (err) {
                console.error('Failed to cancel request', err);
            }
        }
    };

    const handleChallengeTimeout = useCallback(async () => {
        setShowChallengeModal(false);
        if (activeChallengeRequestId) {
            try {
                await updateRequest(activeChallengeRequestId, { status: 'REJECTED' });
            } catch (err) {
                console.error('Failed to cancel request on timeout', err);
            }
        }
        activeRequestIdRef.current = null;
        setActiveChallengeRequestId(null);
        setHasPendingChallenge(false);
        Swal.fire({ uiTextLocalized: true,
            icon: 'warning',
            title: ui('หมดเวลาการเลือกข้อมูลชาเลนจ์'),
            text: ui('หมดเวลา 7 วินาทีตามกฎ FIVB คำขอชาเลนจ์ถูกยกเลิก'),
            timer: 3000,
            toast: true,
            position: 'top-end',
            showConfirmButton: false
        });
    }, [activeChallengeRequestId, updateRequest, ui]);

    // Video Challenge Effects & Handlers
    useEffect(() => {
        let interval = null;
        if (showChallengeModal && challengeTimer > 0) {
            interval = setInterval(() => {
                setChallengeTimer(prev => prev - 1);
            }, 1000);
        } else if (showChallengeModal && challengeTimer === 0) {
            handleChallengeTimeout();
        }
        return () => {
            if (interval) clearInterval(interval);
        };
    }, [showChallengeModal, challengeTimer, handleChallengeTimeout]);

    const handleVideoChallengeClick = async () => {
        if (stats.challenges <= 0 || workflowStep === 'RALLY') return;
        
        try {
            const res = await submitRequest({
                team_id: teamInfo.id,
                request_type: 'CHALLENGE',
                details: { lastAction: null, reason: null }
            });
            
            const reqId = res.data.requestId;
            activeRequestIdRef.current = reqId;
            setActiveChallengeRequestId(reqId);
            setHasPendingChallenge(true);
            
            setIsLastActionChallenge(null);
            setSelectedChallengeReason(null);
            setChallengeTimer(7);
            setShowChallengeModal(true);
        } catch (error) {
            Swal.fire({uiTextLocalized:true,title:ui('Error'),text:'ไม่สามารถส่งคำขอชาเลนจ์ได้: ' + (error.response?.data?.error || error.message),icon:'error'});
        }
    };

    const handleCancelChallengeRequest = async () => {
        if (activeChallengeRequestId && hasPendingChallenge) {
            try {
                await updateRequest(activeChallengeRequestId, { status: 'REJECTED' });
                setHasPendingChallenge(false);
                setActiveChallengeRequestId(null);
                setShowChallengeModal(false);
            } catch (err) {
                console.error('Failed to cancel challenge request', err);
            }
        }
    };

    const handleLastActionChoice = async (choice) => {
        setIsLastActionChallenge(choice);
        if (activeChallengeRequestId) {
            try {
                await updateRequest(activeChallengeRequestId, {
                    details: { lastAction: choice, reason: selectedChallengeReason, submittedAt: new Date().toISOString() }
                });
            } catch (err) {
                console.error("Failed to update challenge details:", err);
            }
        }
    };

    const handleChallengeReasonSelect = async (reason) => {
        setSelectedChallengeReason(reason);
        setShowChallengeModal(false);
        
        if (activeChallengeRequestId) {
            try {
                await updateRequest(activeChallengeRequestId, {
                    details: { lastAction: isLastActionChallenge, reason: reason, submittedAt: new Date().toISOString() }
                });
                Swal.fire({ uiTextLocalized: true,
                    icon: 'success',
                    title: ui('ส่งรายละเอียดชาเลนจ์แล้ว'),
                    text: ui('เริ่มกระบวนการตรวจสอบวิดีโอชาเลนจ์'),
                    timer: 2000,
                    toast: true,
                    position: 'top-end',
                    showConfirmButton: false
                });
            } catch (err) {
                console.error("Failed to submit challenge reason:", err);
            }
        }
    };

    const handleConfirmSubMode = async () => {
        if (pendingSubstitutions.length === 0) return;
        
        setIsSubmittingLineup(true);
        try {
            const res = await submitRequest({
                team_id: teamInfo.id,
                request_type: 'SUBSTITUTION',
                details: { pairs: pendingSubstitutions }
            });
            activeRequestIdRef.current = res.data.requestId;
            setHasPendingSubstitution(true);
            setIsSubstitutionMode(false);
            Swal.fire({ uiTextLocalized: true,
                icon: 'success',
                title: ui('ส่งคำขอเปลี่ยนตัวเรียบร้อยแล้ว'),
                timer: 2000,
                showConfirmButton: false
            });
        } catch (error) {
            Swal.fire({uiTextLocalized:true,title:ui('Error'),text:'ไม่สามารถส่งคำขอเปลี่ยนตัวได้: ' + (error.response?.data?.error || error.message),icon:'error'});
        } finally {
            setIsSubmittingLineup(false);
        }
    };

    const getPlayerSubStatus = (player, idx) => {
        if (!player) return { eligible: false };
        
        // Fallback: if player has no originalPos, use idx
        const originalPos = player.originalPos !== undefined ? player.originalPos : idx;
        
        // Check if team substitution limit reached (maximum 8 per set)
        const totalSubs = (stats.substitutions || 0) + pendingSubstitutions.length;
        if (totalSubs >= 8) {
            return { eligible: false, reason: 'ทีมเปลี่ยนตัวครบ 8 ครั้งในเซตนี้แล้ว' };
        }
        
        // Check if player is a Libero (Liberos cannot be formally substituted)
        const isLibero = isPlayerLibero(player);
        if (isLibero) {
            return { eligible: false, reason: 'ผู้เล่นตำแหน่งลิเบอโร่ไม่สามารถเปลี่ยนตัวในระบบปกติได้' };
        }

        // Check if this position has history in subTracker
        if (subTracker && subTracker.positions) {
            const posData = subTracker.positions[originalPos];
            if (posData) {
                if (posData.returned) {
                    return { eligible: false, reason: 'ตำแหน่งนี้เปลี่ยนตัวครบตามโควต้าแล้ว (เข้า-ออกตำแหน่งเดิมได้คนละ 1 ครั้งต่อเซต)' };
                }
                
                // If posData.returned is false, the current player on court is the substitute.
                // The only person who can replace them is the starter.
                // Let's check if the starter is in roster (bench) and not on court.
                const starter = roster.find(p => String(getPlayerId(p)) === String(posData.starterId));
                if (!starter) {
                    return { eligible: false, reason: 'ไม่พบผู้เล่นตัวจริงเพื่อเปลี่ยนตัวกลับเข้าสู่สนาม' };
                }
                // Is starter already on court? (Should not be, but let's check)
                const isStarterOnCourt = lineup.some(p => p && String(getPlayerId(p)) === String(posData.starterId));
                if (isStarterOnCourt) {
                    return { eligible: false, reason: 'ผู้เล่นตัวจริงอยู่ในสนามแล้ว' };
                }
                return { eligible: true, mustBeStarterId: posData.starterId, starterNumber: posData.starterNumber };
            }
        }
        
        // If no prior subs for this position, any bench player who hasn't been used in another position can come in
        return { eligible: true };
    };

    const getEligibleBenchPlayersForSelectedOut = () => {
        if (!selectedOutPlayer) return [];
        let posIndex = lineup.findIndex(p => p && samePlayer(p, selectedOutPlayer));
        if (posIndex === -1) {
            const swapIndexStr = Object.keys(liberoSwaps).find(k => samePlayer(liberoSwaps[k], selectedOutPlayer));
            if (swapIndexStr !== undefined) {
                posIndex = parseInt(swapIndexStr, 10);
            }
        }
        if (posIndex === -1) return [];
        const originalPos = selectedOutPlayer.originalPos !== undefined ? selectedOutPlayer.originalPos : posIndex;
        const posData = subTracker?.positions?.[originalPos];
        
        const courtIds = lineup.filter(p => p).map(getPlayerId).filter(id => id !== null);
        const swappedIds = Object.values(liberoSwaps).filter(p => p).map(getPlayerId).filter(id => id !== null);
        const activeIds = [...courtIds, ...swappedIds];

        const availableBench = roster.filter(p => {
            const isLib = isPlayerLibero(p);
            const playerId = getPlayerId(p);
            return !isLib
                && !activeIds.some(id => String(id) === String(playerId))
                && !pendingSubstitutions.some(sub => samePlayer(sub.inPlayer, p));
        });
        
        if (posData) {
            return availableBench.filter(p => String(getPlayerId(p)) === String(posData.starterId));
        } else {
            const usedIds = subTracker?.usedPlayers || [];
            return availableBench.filter(p => !usedIds.some(id => String(id) === String(getPlayerId(p))));
        }
    };

    const getBenchPlayersForSubstitution = () => {
        const activeIds = [
            ...lineup.filter(Boolean).map(getPlayerId),
            ...Object.values(liberoSwaps).filter(Boolean).map(getPlayerId)
        ].filter(id => id !== null);

        const regularBenchPlayers = roster.filter(p => {
            const playerId = getPlayerId(p);
            return !isPlayerLibero(p)
                && !activeIds.some(id => String(id) === String(playerId))
                && !pendingSubstitutions.some(sub => samePlayer(sub.inPlayer, p));
        });

        if (!selectedOutPlayer) return regularBenchPlayers;

        const eligibleBench = getEligibleBenchPlayersForSelectedOut();
        return regularBenchPlayers.filter(p => eligibleBench.some(ep => samePlayer(ep, p)));
    };

    const handleSlotSubClick = (posIndex) => {
        if (!isSubstitutionMode) return;
        const liberoSwappedPlayer = liberoSwaps[posIndex];
        const player = liberoSwappedPlayer || lineup[posIndex];
        if (!player) return;
        
        // Disable selecting if already in pending outPlayers
        if (pendingSubstitutions.some(sub => samePlayer(sub.outPlayer, player))) {
            return;
        }
        
        const status = getPlayerSubStatus(player, posIndex);
        if (!status.eligible) {
            Swal.fire({ uiTextLocalized: true,
                icon: 'warning',
                title: ui('ไม่สามารถเปลี่ยนตัวได้'),
                text: ui(status.reason),
                confirmButtonColor: '#2563eb',
                confirmButtonText: ui('ตกลง')
            });
            return;
        }
        
        if (samePlayer(selectedOutPlayer, player)) {
            setSelectedOutPlayer(null);
        } else {
            setSelectedOutPlayer(player);
        }
    };

    const handleBenchSubClick = (player) => {
        if (!isSubstitutionMode || !selectedOutPlayer) return;
        
        // Check if bench player is already in pendingSubstitutions
        if (pendingSubstitutions.some(sub => samePlayer(sub.inPlayer, player))) return;
        
        // Check if bench player is a Libero
        const isLib = isPlayerLibero(player);
        if (isLib) {
            Swal.fire({ uiTextLocalized: true,
                icon: 'warning',
                title: ui('ไม่สามารถเลือกได้'),
                text: ui('ผู้เล่นตำแหน่งลิเบอโร่ไม่สามารถเปลี่ยนตัวในระบบปกติได้'),
                confirmButtonColor: '#2563eb',
                confirmButtonText: ui('ตกลง')
            });
            return;
        }

        // Get the status of the selectedOutPlayer
        let posIndex = lineup.findIndex(p => p && samePlayer(p, selectedOutPlayer));
        if (posIndex === -1) {
            const swapIndexStr = Object.keys(liberoSwaps).find(k => samePlayer(liberoSwaps[k], selectedOutPlayer));
            if (swapIndexStr !== undefined) {
                posIndex = parseInt(swapIndexStr, 10);
            }
        }
        if (posIndex === -1) return;
        
        const originalPos = selectedOutPlayer.originalPos !== undefined ? selectedOutPlayer.originalPos : posIndex;
        const posData = subTracker?.positions?.[originalPos];
        
        if (posData) {
            // The only person who can replace the substitute is the starter
            if (String(getPlayerId(player)) !== String(posData.starterId)) {
                Swal.fire({ uiTextLocalized: true,
                    icon: 'warning',
                    title: ui('ไม่สามารถเปลี่ยนตัวได้'),
                    text: ui(`ตามกฎ FIVB ผู้เล่นที่เปลี่ยนตัวกลับเข้าสนามต้องเป็นตัวจริงของตำแหน่งนี้เดิม (หมายเลข {0}) เท่านั้น`, [posData.starterNumber]),
                    confirmButtonColor: '#2563eb',
                    confirmButtonText: ui('ตกลง')
                });
                return;
            }
        } else {
            // This is the first substitution for this position.
            // Rule: The bench player must NOT have been used in any other position in this set.
            const usedIds = subTracker?.usedPlayers || [];
            if (usedIds.some(id => String(id) === String(getPlayerId(player)))) {
                Swal.fire({ uiTextLocalized: true,
                    icon: 'warning',
                    title: ui('ไม่สามารถเปลี่ยนตัวได้'),
                    text: ui(`ตามกฎ FIVB ผู้เล่นสำรอง (หมายเลข {0}) เคยลงสนามในตำแหน่งอื่นในเซตนี้ไปแล้ว`, [getPlayerNumber(player)]),
                    confirmButtonColor: '#2563eb',
                    confirmButtonText: ui('ตกลง')
                });
                return;
            }
        }
        
        setPendingSubstitutions([...pendingSubstitutions, { outPlayer: selectedOutPlayer, inPlayer: player }]);
        setSelectedOutPlayer(null);
    };

    const handleRotate = () => {
        setTempLineup(prev => {
            const newArr = [...prev];
            // Rotate 1 zone clockwise on the court: 1->6->5->4->3->2->1
            const p1 = newArr[0];
            newArr[0] = newArr[1];
            newArr[1] = newArr[2];
            newArr[2] = newArr[3];
            newArr[3] = newArr[4];
            newArr[4] = newArr[5];
            newArr[5] = p1;
            return newArr;
        });
    };

    const handleSlotClick = (idx) => {
        if (!isSettingLineup) return;
        if (selectedPlayerForLineup) {
            const isLib = isPlayerLibero(selectedPlayerForLineup);
            if (isLib) {
                Swal.fire({ uiTextLocalized: true,
                    icon: 'warning',
                    title: ui('ไม่อนุญาตให้ดำเนินการ'),
                    text: ui('ไม่สามารถเลือกผู้เล่นตำแหน่ง Libero เป็นผู้เล่นตัวจริง 6 คนในสนามได้'),
                    confirmButtonColor: '#2563eb',
                    confirmButtonText: ui('ตกลง')
                });
                setSelectedPlayerForLineup(null);
                return;
            }

            const existingIdx = tempLineup.findIndex(p => p && p.id === selectedPlayerForLineup.id);
            const newLineup = [...tempLineup];
            if (existingIdx !== -1) {
                newLineup[existingIdx] = null;
            }
            newLineup[idx] = selectedPlayerForLineup;
            setTempLineup(newLineup);
            setSelectedPlayerForLineup(null);
        } else {
            const newLineup = [...tempLineup];
            newLineup[idx] = null;
            setTempLineup(newLineup);
        }
    };

    const handlePlayerSelect = (player) => {
        if (!isSettingLineup || isPlayerLibero(player)) return;
        setTempLineup(previous => {
            if (previous.some(placed => samePlayer(placed, player))) return previous;
            const nextSlot = previous.findIndex(placed => !placed);
            if (nextSlot === -1) return previous;
            const next = [...previous];
            next[nextSlot] = player;
            return next;
        });
        setSelectedPlayerForLineup(null);
    };

    const handleStartLineup = () => {
        setIsSettingLineup(true);
        // Fill tempLineup with existing lineup if any
        const initialTemp = Array(6).fill(null);
        lineup.forEach((p, i) => {
            if (p && i < 6) initialTemp[i] = p;
        });
        setTempLineup(initialTemp);
    };

    const handleClearLineup = () => {
        setTempLineup(Array(6).fill(null));
        setSelectedPlayerForLineup(null);
    };

    const handleClearConfirmedLineup = async () => {
        if (!hasPendingLineup || !activeRequestIdRef.current) {
            await Swal.fire({ uiTextLocalized: true,
                icon: 'info',
                title: ui('Lineup already approved'),
                text: ui('Contact the scorer if the approved lineup needs to be changed.'),
                confirmButtonColor: '#2563eb'
            });
            return;
        }

        const result = await Swal.fire({ uiTextLocalized: true,
            title: ui('ยืนยันการล้างข้อมูล Lineup?'),
            text: ui('ระบบจะลบรายชื่อผู้เล่นตัวจริงที่บันทึกไว้ในเซตนี้ และจะไม่ส่งคำขอไปยังโต๊ะบันทึก'),
            icon: 'warning',
            showCancelButton: true,
            confirmButtonText: ui('ล้างข้อมูล'),
            cancelButtonText: ui('ยกเลิก'),
            confirmButtonColor: '#f43f5e',
            cancelButtonColor: '#64748b'
        });

        if (result.isConfirmed) {
            try {
                await updateRequest(activeRequestIdRef.current, { status: 'REJECTED' });
                setLineup([]);
                setTempLineup(Array(6).fill(null));
                setSelectedPlayerForLineup(null);
                activeRequestIdRef.current = null;
                setHasPendingLineup(false);

                Swal.fire({ uiTextLocalized: true,
                    icon: 'success',
                    title: ui('ล้างข้อมูล Lineup เรียบร้อยแล้ว'),
                    timer: 2000,
                    showConfirmButton: false
                });
            } catch (error) {
                Swal.fire({uiTextLocalized:true,title:ui('Error'),text:'ไม่สามารถล้างข้อมูล Lineup ได้: ' + (error.response?.data?.error || error.message),icon:'error'});
            }
        }
    };

    const handleConfirmLineup = async () => {
        const targetSetNumber = Number(matchData.current_set || matchData.currentSet || 1);

        if (workflowStep !== 'LINEUP') {
            Swal.fire({uiTextLocalized:true,title:ui('Wait for next set'),text:ui('Please wait for the scorer to press START NEXT SET. Lineup sheets can be submitted only during the lineup workflow.'),icon:'info'});
            return;
        }

        if (tempLineup.some(p => !p || !(p.id || p.player_id))) {
            Swal.fire({uiTextLocalized:true,title:ui('Error'),text:ui('กรุณาจัดผู้เล่นให้ครบทั้ง 6 ตำแหน่ง'),icon:'warning'});
            return;
        }

        const hasLibero = tempLineup.some(p => p && isPlayerLibero(p));
        if (hasLibero) {
            Swal.fire({uiTextLocalized:true,title:ui('Error'),text:ui('ไม่สามารถส่งรายชื่อที่มีผู้เล่นตำแหน่ง Libero อยู่ในสนามได้'),icon:'warning'});
            return;
        }

        setIsSubmittingLineup(true);
        try {
            const players = tempLineup.map((p, i) => ({
                position: i + 1,
                player_id: p.id,
                is_captain: p.is_captain || p.role === 'C' || false,
                is_libero: isPlayerLibero(p)
            }));

            const res = await submitRequest({
                team_id: teamInfo.id,
                request_type: 'LINEUP',
                details: {
                    setNumber: targetSetNumber,
                    lineup: players.map(player => ({
                        position: player.position,
                        player_id: player.player_id
                    }))
                }
            });
            activeRequestIdRef.current = res.data.requestId;
            setHasPendingLineup(true);
            
            setIsSettingLineup(false);
            setLineup(tempLineup);
            
            Swal.fire({ uiTextLocalized: true,
                icon: 'success',
                title: ui('ส่ง Lineup เรียบร้อยแล้ว'),
                text: ui('กำลังรอการอนุมัติจากเจ้าหน้าที่'),
                timer: 2000,
                showConfirmButton: false
            });
        } catch (err) {
            Swal.fire({uiTextLocalized:true,title:ui('Error'),text:'ไม่สามารถส่งคำขอได้: ' + (err.response?.data?.error || err.message),icon:'error'});
        } finally {
            setIsSubmittingLineup(false);
        }
    };

    if (isLoading) return <div className="p-10 text-center text-slate-400 flex flex-col items-center justify-center min-h-screen"><Loader2 className="animate-spin mb-4 text-blue-500" size={40} />{ui("กำลังโหลดข้อมูล...")}</div>;
    if (!matchData) return <div className="p-10 text-center text-red-500">{ui("ไม่พบข้อมูลการแข่งขัน")}</div>;

    const isLineupComplete = tempLineup.length === 6 && tempLineup.every(p => p && (p.id || p.player_id));
    const hasConfirmedLineup = lineup.length === 6 && lineup.every(p => p && (p.id || p.player_id));
    const currentSetNumber = Number(matchData?.current_set || matchData?.currentSet || 1);
    const lineupTargetSet = currentSetNumber;
    const shouldShowLineupCard = !stationLocked && !hasPendingLineup && workflowStep === 'LINEUP' && !hasConfirmedLineup;
    const shouldShowActionCards = !stationLocked && !hasPendingLineup && !shouldShowLineupCard &&
        ['SERVING', 'READY', 'RALLY', 'CHALLENGE_REVIEW'].includes(workflowStep);
    const hasChallengeSystem = matchData?.has_challenge === true || matchData?.has_challenge === 'true' || matchData?.has_challenge === 1 || matchData?.has_challenge === '1' || matchData?.hasChallenge === true || matchData?.hasChallenge === 'true' || matchData?.hasChallenge === 1 || matchData?.hasChallenge === '1';
    const waiting = stationLocked || (!isSettingLineup && !hasPendingLineup && !shouldShowLineupCard && !shouldShowActionCards);
    const phase = waitingCopy[workflowStep];
    const waitingTitle = phase?.[thai ? 0 : 1]
        || (stationLocked && stationTeamId ? displayNames.teamName(teamInfo) : ui("Waiting for match workflow"));
    const waitingDescription = phase?.[thai ? 2 : 3];
    const currentStep = preMatchSteps.findIndex(([step]) => step === workflowStep);
    const mainClassName = waiting
        ? 'mx-auto grid w-full max-w-[1120px] content-start gap-4 p-4 sm:p-6 landscape:min-[960px]:grid-cols-[minmax(0,1fr)_minmax(16rem,0.5fr)]'
        : 'mx-auto grid w-full max-w-[1040px] content-start gap-4 p-4 sm:p-6';
    const connectionStatuses = (
        <>
            <ConnectionStatus label={thai ? 'ระบบ' : 'System'} connected={isConnected}
                status={isConnected ? (thai ? 'ออนไลน์' : 'Online') : (thai ? 'กำลังเชื่อมต่อ' : 'Connecting')} />
            {!benchDevice && <ConnectionStatus label={thai ? 'ผู้บันทึกคะแนน' : 'Scorer'} connected={isScorerConnected}
                status={isScorerConnected ? (thai ? 'ออนไลน์' : 'Online') : (thai ? 'ออฟไลน์' : 'Offline')} />}
        </>
    );

    return (
        <div className="min-h-dvh bg-slate-100 font-sans text-slate-900">
            <header className="sticky top-0 z-50 border-b border-slate-200 bg-white shadow-sm">
                <div className="mx-auto w-full max-w-[1120px] px-4 pb-3 pt-[max(0.5rem,env(safe-area-inset-top))] sm:px-6">
                    <div className="flex min-w-0 items-center gap-3">
                        {!benchDevice && <GuardedButton onClick={() => navigate(-1)} className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-slate-200 text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-blue-600" aria-label={ui("Back")}>
                            <ChevronLeft aria-hidden="true" />
                        </GuardedButton>}
                        <h1 className="text-sm font-semibold text-slate-700 sm:text-base">{ui("Staff Console")}</h1>
                        {!waiting && <div className="ml-auto hidden flex-wrap justify-end gap-x-4 sm:flex" role="status">{connectionStatuses}</div>}
                    </div>
                    <div className="mt-2 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 rounded-xl bg-slate-900 px-3 py-2 text-white sm:gap-5 sm:px-5">
                        <span className="break-words text-right text-sm font-semibold sm:text-lg">{displayNames.matchTeamName(matchData, 'home')}</span>
                        <div className="min-w-[72px] text-center sm:min-w-[100px]">
                            <div className="text-xs font-semibold text-slate-300">{ui("SET")}{' '}{currentSetNumber}</div>
                            <div className="text-2xl font-bold leading-tight tabular-nums sm:text-4xl">
                                {matchData.score_home ?? matchData.scoreHome ?? 0}–{matchData.score_away ?? matchData.scoreAway ?? 0}
                            </div>
                        </div>
                        <span className="break-words text-sm font-semibold sm:text-lg">{displayNames.matchTeamName(matchData, 'away')}</span>
                    </div>
                    {!waiting && <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 sm:hidden" role="status">{connectionStatuses}</div>}
                </div>
            </header>
            {station.controls}
            {rosterError && <div role="alert" className="mx-4 mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                {ui('Could not load the match roster. Please retry.')}
                <GuardedButton type="button" onClick={fetchData} className="ml-3 min-h-11 px-2 underline font-semibold">{ui('Retry')}</GuardedButton>
            </div>}

            <main className={mainClassName}>
                {/* LEFT SIDE: Court & Lineup */}
                {isSettingLineup && (
                <section className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 md:p-5 flex flex-col relative overflow-hidden justify-center min-h-[560px] md:min-h-0">
                    <div className="flex items-center justify-between mb-6 z-10">
                        {isSettingLineup && (
                            <GuardedButton onClick={handleRotate} className="flex items-center gap-2 px-4 py-2 bg-white/80 hover:bg-white text-slate-700 rounded-xl text-sm font-bold transition-colors shadow-sm active:scale-95 backdrop-blur-md">
                                <RefreshCcw size={16} />{ui("Rotate")}</GuardedButton>
                        )}
                    </div>
                    
                    {!isSettingLineup ? (
                        <div className="flex flex-col items-center justify-center flex-1 z-10">
                            <div className="bg-[#1b4fc6] p-4 pb-8 pt-0 relative aspect-[4/3] w-full max-w-[500px] flex flex-col justify-between  overflow-hidden shadow-xl">
                                <div className="flex-1 bg-[#f2a167] border-[4px] border-white relative p-4 flex flex-col justify-between">
                                    <div className="absolute top-1/2 left-0 right-0 h-1 bg-white/50 -translate-y-1/2 border-dashed border-t-[3px] border-white/50 bg-transparent" />
                                    
                                    {!hasPendingLineup && lineup.length === 0 ? (
                                        <div className="absolute inset-0 flex items-center justify-center z-20 bg-black/10 backdrop-blur-[2px]">
                                            <GuardedButton onClick={handleStartLineup} className="bg-[#4ade80] hover:bg-[#22c55e] text-white font-bold py-4 px-10 rounded-xl shadow-xl border-[3px] border-white transition-all hover:scale-105 active:scale-95 flex items-center gap-3 text-xl">{ui("Set lineup")}</GuardedButton>
                                        </div>
                                    ) : hasPendingLineup ? (
                                        <div className="absolute inset-0 flex items-center justify-center z-20 bg-black/10 backdrop-blur-[2px]">
                                            <div className="bg-white/95 backdrop-blur-sm text-slate-800 font-bold py-4 px-8 rounded-xl shadow-xl border-2 border-amber-400 flex flex-col items-center gap-3 text-lg">
                                                <div className="flex items-center gap-3">
                                                    <Loader2 size={24} className="animate-spin text-amber-500" />{ui("Waiting for Scorer...")}</div>
                                                <GuardedButton onClick={handleClearConfirmedLineup} className="mt-2 text-xs bg-rose-500 hover:bg-rose-600 text-white px-3 py-1.5 rounded-lg font-bold shadow-sm transition-colors">{ui("Cancel & Clear Lineup")}</GuardedButton>
                                            </div>
                                        </div>
                                    ) : null}

                                    {/* Display Lineup if it exists */}
                                    <div className="grid grid-cols-3 gap-4 relative z-10">
                                        {[3, 2, 1].map((idx, i) => {
                                            const player = lineup[idx];
                                            const liberoSwappedPlayer = liberoSwaps[idx];
                                            const isLiberoOnCourt = !!liberoSwappedPlayer;
                                            const activePlayerForSub = liberoSwappedPlayer || player;

                                            const isSelected = samePlayer(selectedOutPlayer, activePlayerForSub);
                                            const isPendingOut = pendingSubstitutions.some(sub => samePlayer(sub.outPlayer, activePlayerForSub));
                                            const isCaptain = activePlayerForSub && (activePlayerForSub.is_captain || activePlayerForSub.isCaptain || activePlayerForSub.role === 'C');
                                            
                                            let starterNumber = null;
                                            if (activePlayerForSub && subTracker && subTracker.positions) {
                                                const originalPos = activePlayerForSub.originalPos !== undefined ? activePlayerForSub.originalPos : idx;
                                                const posData = subTracker.positions[originalPos];
                                                if (posData && !posData.returned && String(posData.starterId) !== String(getPlayerId(activePlayerForSub))) {
                                                    starterNumber = posData.starterNumber;
                                                }
                                            }

                                            return (
                                                <JerseyToken filled={Boolean(player)} fillColor={isPendingOut ? '#fecdd3' : isLiberoOnCourt ? '#ffff99' : '#ffdbb2'} outlineColor={isSelected ? '#3b82f6' : isPendingOut ? '#f43f5e' : isLiberoOnCourt ? '#facc15' : '#ffffff'} key={i}
                                                    onClick={() => isSubstitutionMode && handleSlotSubClick(idx)}
                                                    disabled={!isSubstitutionMode || isPendingOut && !isSelected}
                                                    className={`relative aspect-square flex items-center justify-center text-3xl md:text-4xl font-black shadow-sm mx-auto w-[60px] h-[60px] md:w-[80px] md:h-[80px] transition-all
                                                        ${player ? (isLiberoOnCourt ? 'bg-[#ffff99] text-slate-900 border-yellow-400' : 'bg-[#ffdbb2] text-slate-800 border-white') : 'bg-transparent'}
                                                        ${isSubstitutionMode && player ? 'hover:scale-105 active:scale-95 cursor-pointer' : 'cursor-default'}
                                                        ${isSelected ? 'border-blue-500 scale-110 shadow-lg shadow-blue-500/50 ring-4 ring-blue-300' : isPendingOut ? 'border-rose-500 opacity-50 bg-rose-200' : isLiberoOnCourt ? 'border-yellow-400 opacity-90' : 'border-white opacity-90'}
                                                    `}>
                                                    {player ? (
                                                        <>
                                                            {getPlayerNumber(activePlayerForSub) || getPlayerNumber(player)}
                                                            {isCaptain && (
                                                                <span className="absolute -top-1 -right-1 bg-red-500 text-white rounded-full w-5 h-5 flex items-center justify-center text-[10px] font-bold border border-white shadow-sm">{ui("C")}</span>
                                                            )}
                                                            {(isLiberoOnCourt && !player.replacedLiberoNumber) ? (
                                                                <span className="absolute bottom-0 right-0 bg-blue-600 text-white rounded-full w-6 h-6 flex items-center justify-center text-[10px] font-black border-2 border-white shadow-md" title={ui(`ผู้เล่นจริงหมายเลข {0}`, [getPlayerNumber(liberoSwappedPlayer)])}>
                                                                    {getPlayerNumber(liberoSwappedPlayer)}
                                                                </span>
                                                            ) : starterNumber ? (
                                                                <span className="absolute bottom-0 right-0 bg-[#2563eb] text-white rounded-full w-6 h-6 flex items-center justify-center text-[10px] font-black border-2 border-white shadow-md" title={ui(`เปลี่ยนตัวกับหมายเลข {0}`, [starterNumber])}>
                                                                    {starterNumber}
                                                                </span>
                                                            ) : null}
                                                            {player.replacedLiberoNumber && (
                                                                <span className="absolute bottom-0 left-0 bg-amber-500 text-white rounded-full w-6 h-6 flex items-center justify-center text-[10px] font-black border-2 border-white shadow-md" title={ui(`ตัวรับอิสระที่ถูกเปลี่ยนตัวออกหมายเลข {0}`, [player.replacedLiberoNumber])}>
                                                                    {player.replacedLiberoNumber}
                                                                </span>
                                                            )}
                                                        </>
                                                    ) : ''}
                                                </JerseyToken>
                                            );
                                        })}
                                    </div>
                                    <div className="grid grid-cols-3 gap-4 relative z-10 mt-4">
                                        {[4, 5, 0].map((idx, i) => {
                                            const player = lineup[idx];
                                            const liberoSwappedPlayer = liberoSwaps[idx];
                                            const isLiberoOnCourt = !!liberoSwappedPlayer;
                                            const activePlayerForSub = liberoSwappedPlayer || player;

                                            const isSelected = samePlayer(selectedOutPlayer, activePlayerForSub);
                                            const isPendingOut = pendingSubstitutions.some(sub => samePlayer(sub.outPlayer, activePlayerForSub));
                                            const isCaptain = activePlayerForSub && (activePlayerForSub.is_captain || activePlayerForSub.isCaptain || activePlayerForSub.role === 'C');
                                            
                                            let starterNumber = null;
                                            if (activePlayerForSub && subTracker && subTracker.positions) {
                                                const originalPos = activePlayerForSub.originalPos !== undefined ? activePlayerForSub.originalPos : idx;
                                                const posData = subTracker.positions[originalPos];
                                                if (posData && !posData.returned && String(posData.starterId) !== String(getPlayerId(activePlayerForSub))) {
                                                    starterNumber = posData.starterNumber;
                                                }
                                            }

                                            return (
                                                <JerseyToken filled={Boolean(player)} fillColor={isPendingOut ? '#fecdd3' : isLiberoOnCourt ? '#ffff99' : '#ffdbb2'} outlineColor={isSelected ? '#3b82f6' : isPendingOut ? '#f43f5e' : isLiberoOnCourt ? '#facc15' : '#ffffff'} key={i}
                                                    onClick={() => isSubstitutionMode && handleSlotSubClick(idx)}
                                                    disabled={!isSubstitutionMode || isPendingOut && !isSelected}
                                                    className={`relative aspect-square flex items-center justify-center text-3xl md:text-4xl font-black shadow-sm mx-auto w-[60px] h-[60px] md:w-[80px] md:h-[80px] transition-all
                                                        ${player ? (isLiberoOnCourt ? 'bg-[#ffff99] text-slate-900 border-yellow-400' : 'bg-[#ffdbb2] text-slate-800 border-white') : 'bg-transparent'}
                                                        ${isSubstitutionMode && player ? 'hover:scale-105 active:scale-95 cursor-pointer' : 'cursor-default'}
                                                        ${isSelected ? 'border-blue-500 scale-110 shadow-lg shadow-blue-500/50 ring-4 ring-blue-300' : isPendingOut ? 'border-rose-500 opacity-50 bg-rose-200' : isLiberoOnCourt ? 'border-yellow-400 opacity-90' : 'border-white opacity-90'}
                                                    `}>
                                                    {player ? (
                                                        <>
                                                            {getPlayerNumber(activePlayerForSub) || getPlayerNumber(player)}
                                                            {isCaptain && (
                                                                <span className="absolute -top-1 -right-1 bg-red-500 text-white rounded-full w-5 h-5 flex items-center justify-center text-[10px] font-bold border border-white shadow-sm">{ui("C")}</span>
                                                            )}
                                                            {(isLiberoOnCourt && !player.replacedLiberoNumber) ? (
                                                                <span className="absolute bottom-0 right-0 bg-blue-600 text-white rounded-full w-6 h-6 flex items-center justify-center text-[10px] font-black border-2 border-white shadow-md" title={ui(`ผู้เล่นจริงหมายเลข {0}`, [getPlayerNumber(liberoSwappedPlayer)])}>
                                                                    {getPlayerNumber(liberoSwappedPlayer)}
                                                                </span>
                                                            ) : starterNumber ? (
                                                                <span className="absolute bottom-0 right-0 bg-[#2563eb] text-white rounded-full w-6 h-6 flex items-center justify-center text-[10px] font-black border-2 border-white shadow-md" title={ui(`เปลี่ยนตัวกับหมายเลข {0}`, [starterNumber])}>
                                                                    {starterNumber}
                                                                </span>
                                                            ) : null}
                                                            {player.replacedLiberoNumber && (
                                                                <span className="absolute bottom-0 left-0 bg-amber-500 text-white rounded-full w-6 h-6 flex items-center justify-center text-[10px] font-black border-2 border-white shadow-md" title={ui(`ตัวรับอิสระที่ถูกเปลี่ยนตัวออกหมายเลข {0}`, [player.replacedLiberoNumber])}>
                                                                    {player.replacedLiberoNumber}
                                                                </span>
                                                            )}
                                                        </>
                                                    ) : ''}
                                                </JerseyToken>
                                            );
                                        })}
                                    </div>
                                </div>
                                {/* Libero row */}
                                {(() => {
                                    const liberos = roster.filter(isPlayerLibero);
                                    if (liberos.length === 0) return null;
                                    return (
                                        <div className="flex justify-center gap-4 mt-3 mb-1 z-10">
                                            {liberos.map(libero => (
                                                <div 
                                                    key={libero.id}
                                                    className="relative bg-[#ffff99] text-black border-2 border-white rounded-full flex items-center justify-center text-xl font-bold w-[45px] h-[45px] md:w-[55px] md:h-[55px] shadow-md"
                                                    title={ui(`{0} {1} (Libero)`, [displayNames.personFirstName(libero) || '', displayNames.personLastName(libero) || ''])}
                                                >
                                                    {libero.number}
                                                    {(libero.is_captain || libero.isCaptain || libero.role === 'C') && (
                                                        <span className="absolute -top-1 -right-1 bg-red-500 text-white rounded-full w-4 h-4 flex items-center justify-center text-[9px] font-bold border border-white">{ui("C")}</span>
                                                    )}
                                                    <span className="absolute -bottom-1 bg-orange-500 text-white text-[8px] px-1.5 rounded font-bold uppercase border border-white">
                                                        {getLiberoTag(libero)}
                                                    </span>
                                                </div>
                                            ))}
                                        </div>
                                    );
                                })()}
                            </div>
                            
                            {lineup.length > 0 && !hasPendingLineup && workflowStep === 'LINEUP' && (
                                <div className="flex gap-4 mt-6">
                                    <GuardedButton onClick={handleStartLineup} className="px-6 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-xl shadow-sm transition-colors text-sm">{ui("Edit Lineup")}</GuardedButton>
                                    <GuardedButton onClick={handleClearConfirmedLineup} className="px-6 py-2 bg-rose-50 hover:bg-rose-100 text-rose-600 font-bold rounded-xl border border-rose-200 shadow-sm transition-colors text-sm">{ui("Clear Lineup")}</GuardedButton>
                                </div>
                            )}
                        </div>
                    ) : (
                        <div className="flex flex-col gap-6 flex-1 z-10">
                            {/* Player Selection Roster */}
                            <div className="flex flex-col gap-4 w-full">
                                {/* Regular Players */}
                                <div>
                                    <div className="text-xs font-bold text-slate-500 mb-2 uppercase tracking-wider">{ui("Regular Players (ผู้เล่นปกติ)")}</div>
                                    <div className="bg-white/80 backdrop-blur-md border border-white rounded-2xl p-4 max-h-[150px] overflow-y-auto custom-scrollbar flex flex-wrap gap-3 shadow-sm">
                                        {roster.filter(p => !isPlayerLibero(p)).length === 0 ? (
                                            <div className="w-full text-center text-slate-400 py-4 text-sm font-bold italic">{ui("ไม่พบรายชื่อผู้เล่นปกติ")}</div>
                                        ) : (
                                            roster.filter(p => !isPlayerLibero(p)).map(player => {
                                                const isSelected = selectedPlayerForLineup?.id === player.id;
                                                const isPlaced = tempLineup.some(p => p && p.id === player.id);
                                                const isCaptain = player && (player.is_captain || player.isCaptain || player.role === 'C');
                                                
                                                return (
                                                    <GuardedButton
                                                        key={player.id}
                                                        onClick={() => handlePlayerSelect(player)}
                                                        disabled={isPlaced && !isSelected}
                                                        className={`w-[55px] h-[55px] rounded-xl font-bold text-xl flex items-center justify-center transition-all border-2 relative
                                                            ${isSelected ? 'bg-blue-600 text-white border-blue-700 scale-110 shadow-lg z-10' 
                                                            : isPlaced ? 'bg-slate-200 text-slate-400 border-slate-300 opacity-50' 
                                                            : 'bg-white text-slate-700 border-white hover:border-blue-400 shadow-sm active:scale-95'}
                                                        `}
                                                    >
                                                                {getPlayerNumber(player)}
                                                        {isCaptain && (
                                                            <span className="absolute -top-1 -right-1 bg-red-500 text-white rounded-full w-4 h-4 flex items-center justify-center text-[9px] font-bold border border-white">{ui("C")}</span>
                                                        )}
                                                    </GuardedButton>
                                                );
                                            })
                                        )}
                                    </div>
                                </div>

                                {/* Libero Players */}
                                <div>
                                    <div className="text-xs font-bold text-slate-500 mb-2 uppercase tracking-wider">{ui("Libero (ผู้เล่นลิเบอโร่)")}</div>
                                    <div className="bg-yellow-50/50 backdrop-blur-md border border-yellow-200 rounded-2xl p-4 flex flex-wrap gap-3 shadow-sm">
                                        {roster.filter(isPlayerLibero).length === 0 ? (
                                            <div className="w-full text-center text-slate-400 py-2 text-sm font-bold italic">{ui("ไม่พบรายชื่อลิเบอโร่")}</div>
                                        ) : (
                                            roster.filter(isPlayerLibero).map(player => (
                                                <div
                                                    key={player.id}
                                                    className="w-[55px] h-[55px] rounded-xl font-bold text-xl flex items-center justify-center bg-yellow-100 text-yellow-800 border-2 border-yellow-300 shadow-sm cursor-not-allowed opacity-85 relative"
                                                    title={ui(`{0} {1} (Libero - ไม่สามารถเริ่มเป็นตัวจริงได้)`, [displayNames.personFirstName(player) || '', displayNames.personLastName(player) || ''])}
                                                >
                                                    {getPlayerNumber(player)}
                                                    <span className="absolute -bottom-1 -right-1 bg-yellow-500 text-white text-[8px] px-1 rounded font-bold uppercase border border-white">
                                                        {getLiberoTag(player)}
                                                    </span>
                                                </div>
                                            ))
                                        )}
                                    </div>
                                </div>
                            </div>

                            {/* Court Layout during setting */}
                            <div className="bg-[#1b4fc6] p-4 pb-8 pt-0 relative aspect-[4/3] w-full max-w-[400px] mx-auto flex flex-col justify-between rounded-xl overflow-hidden shadow-xl">
                                <div className="flex-1 bg-[#f2a167] border-[4px] border-white relative p-4 flex flex-col justify-between">
                                    <div className="absolute top-1/2 left-0 right-0 h-1 bg-white/50 -translate-y-1/2 border-dashed border-t-[3px] border-white/50 bg-transparent" />
                                    
                                    <div className="grid grid-cols-3 gap-4 relative z-10">
                                        {[3, 2, 1].map((posIndex) => {
                                            const player = tempLineup[posIndex];
                                            const isCaptain = player && (player.is_captain || player.isCaptain || player.role === 'C');
                                            return (
                                                <JerseyToken filled={Boolean(player)}
                                                    key={posIndex}
                                                    onClick={() => handleSlotClick(posIndex)}
                                                    className={`relative aspect-square mx-auto w-[60px] h-[60px] md:w-[70px] md:h-[70px] flex items-center justify-center text-2xl font-black transition-all active:scale-95
                                                        ${player ? 'bg-[#ffdbb2] text-slate-800 border-white shadow-sm' : 'bg-white/20 border-white/60 text-white/80 border-dashed hover:bg-white/40'}
                                                        ${selectedPlayerForLineup && !player ? 'animate-pulse bg-white/50 border-white shadow-[0_0_20px_rgba(255,255,255,0.6)]' : ''}
                                                    `}
                                                >
                                                    {player ? (
                                                        <>
                                                            {getPlayerNumber(player)}
                                                            {isCaptain && (
                                                                <span className="absolute -top-1 -right-1 bg-red-500 text-white rounded-full w-5 h-5 flex items-center justify-center text-[10px] font-bold border border-white shadow-sm">{ui("C")}</span>
                                                            )}
                                                        </>
                                                    ) : '+'}
                                                </JerseyToken>
                                            );
                                        })}
                                    </div>
                                    
                                    <div className="grid grid-cols-3 gap-4 relative z-10">
                                        {[4, 5, 0].map((posIndex) => {
                                            const player = tempLineup[posIndex];
                                            const isCaptain = player && (player.is_captain || player.isCaptain || player.role === 'C');
                                            return (
                                                <JerseyToken filled={Boolean(player)}
                                                    key={posIndex}
                                                    onClick={() => handleSlotClick(posIndex)}
                                                    className={`relative aspect-square mx-auto w-[60px] h-[60px] md:w-[70px] md:h-[70px] flex items-center justify-center text-2xl font-black transition-all active:scale-95
                                                        ${player ? 'bg-[#ffdbb2] text-slate-800 border-white shadow-sm' : 'bg-white/20 border-white/60 text-white/80 border-dashed hover:bg-white/40'}
                                                        ${selectedPlayerForLineup && !player ? 'animate-pulse bg-white/50 border-white shadow-[0_0_20px_rgba(255,255,255,0.6)]' : ''}
                                                    `}
                                                >
                                                    {player ? (
                                                        <>
                                                            {getPlayerNumber(player)}
                                                            {isCaptain && (
                                                                <span className="absolute -top-1 -right-1 bg-red-500 text-white rounded-full w-5 h-5 flex items-center justify-center text-[10px] font-bold border border-white shadow-sm">{ui("C")}</span>
                                                            )}
                                                        </>
                                                    ) : '+'}
                                                </JerseyToken>
                                            );
                                        })}
                                    </div>
                                </div>
                                {/* Libero row */}
                                {(() => {
                                    const liberos = roster.filter(isPlayerLibero);
                                    if (liberos.length === 0) return null;
                                    return (
                                        <div className="flex justify-center gap-4 mt-3 mb-1 z-10">
                                            {liberos.map(libero => (
                                                <div 
                                                    key={libero.id}
                                                    className="relative bg-[#ffff99] text-black border-2 border-white rounded-full flex items-center justify-center text-xl font-bold w-[45px] h-[45px] md:w-[55px] md:h-[55px] shadow-md"
                                                    title={ui(`{0} {1} (Libero)`, [displayNames.personFirstName(libero) || '', displayNames.personLastName(libero) || ''])}
                                                >
                                                    {libero.number}
                                                    {(libero.is_captain || libero.isCaptain || libero.role === 'C') && (
                                                        <span className="absolute -top-1 -right-1 bg-red-500 text-white rounded-full w-4 h-4 flex items-center justify-center text-[9px] font-bold border border-white">{ui("C")}</span>
                                                    )}
                                                    <span className="absolute -bottom-1 bg-orange-500 text-white text-[8px] px-1.5 rounded font-bold uppercase border border-white">
                                                        {getLiberoTag(libero)}
                                                    </span>
                                                </div>
                                            ))}
                                        </div>
                                    );
                                })()}
                            </div>
                            
                            <div className="flex gap-4 mt-auto">
                                <GuardedButton
                                    onClick={() => { setIsSettingLineup(false); setSelectedPlayerForLineup(null); }} 
                                    className="flex-1 py-4 bg-white hover:bg-slate-50 text-slate-700 font-bold rounded-2xl transition-colors active:scale-95 shadow-sm text-lg"
                                >{ui("Cancel")}</GuardedButton>
                                <GuardedButton
                                    onClick={handleClearLineup} 
                                    className="flex-1 py-4 bg-rose-50 hover:bg-rose-100 text-rose-600 font-bold rounded-2xl transition-colors active:scale-95 shadow-sm text-lg border border-rose-200"
                                >{ui("Clear")}</GuardedButton>
                                <GuardedButton
                                    onClick={handleConfirmLineup} 
                                    disabled={!isLineupComplete || isSubmittingLineup}
                                    className={`flex-[2] py-4 flex items-center justify-center gap-3 font-bold rounded-2xl transition-all shadow-md active:scale-95 text-lg
                                        ${isLineupComplete && !isSubmittingLineup ? 'bg-[#22c55e] hover:bg-[#16a34a] text-white shadow-[#22c55e]/30' : 'bg-white/50 text-slate-400 cursor-not-allowed border border-slate-200'}
                                    `}
                                >
                                    {isSubmittingLineup ? <Loader2 size={24} className="animate-spin" /> : <Check size={24} strokeWidth={3} />}{ui("Confirm Lineup")}</GuardedButton>
                            </div>
                        </div>
                    )}
                </section>
                )}

                {/* RIGHT SIDE: Action Buttons or Substitution Mode */}
                {!isSettingLineup && (
                    <section className={waiting ? "min-w-0 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-7" : "min-w-0 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm flex flex-col gap-4 md:p-5"}>
                        {!stationLocked && hasPendingLineup ? (
                            <div className="w-full min-h-48 rounded-xl border border-amber-200 bg-amber-50/70 p-6 flex flex-col items-center justify-center text-center gap-4">
                                <Loader2 size={44} className="animate-spin text-amber-600" />
                                <div>
                                    <h2 className="text-2xl md:text-3xl font-semibold text-slate-950">{ui("Waiting for scorer")}</h2>
                                    <p className="mt-2 text-sm md:text-base text-slate-600">{ui("LineUp has been sent. The action cards will appear after the scorer accepts it.")}</p>
                                </div>
                                <GuardedButton onClick={handleClearConfirmedLineup} className="mt-2 min-h-11 rounded-xl border border-rose-200 bg-white px-4 py-2 text-sm font-bold text-rose-600 hover:bg-rose-50 active:scale-95 transition">{ui("Cancel & Clear LineUp")}</GuardedButton>
                            </div>
                        ) : shouldShowLineupCard ? (
                            <GuardedButton onClick={handleStartLineup} className="w-full min-h-48 rounded-xl flex overflow-hidden border border-emerald-200 bg-white shadow-sm active:scale-[0.99] transition-all hover:shadow-md hover:-translate-y-0.5 group">
                                <div className="flex-1 p-6 flex flex-col justify-center gap-2 border-l-4 border-emerald-500">
                                    <span className="text-slate-950 text-3xl md:text-4xl font-semibold tracking-tight">{thai ? 'จัดผู้เล่นตัวจริง' : 'Set starting lineup'}</span>
                                    <span className="text-slate-500 text-sm md:text-base">{ui("Prepare starting six for Set")}{' '}{lineupTargetSet}</span>
                                </div>
                                <div className="w-24 bg-emerald-50 p-6 flex items-center justify-center border-l border-emerald-100">
                                    <Users size={44} className="text-emerald-700" />
                                </div>
                            </GuardedButton>
                        ) : !shouldShowActionCards ? (
                            <>
                                <div className="mb-4 flex size-11 items-center justify-center rounded-xl bg-blue-50 text-blue-700">
                                    <Flag size={22} aria-hidden="true" />
                                </div>
                                <div role="status">
                                    <h2 className="text-2xl font-semibold leading-tight text-slate-950 sm:text-3xl">{waitingTitle}</h2>
                                    {waitingDescription && <p className="mt-2 text-sm leading-relaxed text-slate-600 sm:text-base">{waitingDescription}</p>}
                                </div>
                                {stationLocked && stationTeamId && (
                                    <div className="mt-4 border-t border-slate-200 pt-4">
                                        {phase && <h3 className="font-semibold">{displayNames.teamName(teamInfo)}</h3>}
                                        {!station.paused && <p className="mt-1 text-sm text-slate-600">{thai ? 'จับคู่ iPad กับโต๊ะบันทึกคะแนนเพื่อเปิดการส่งคำขอ' : 'Pair this iPad with the scorer to enable match requests.'}</p>}
                                        {lineup.some(Boolean) && <p className="mt-2 text-sm text-slate-700">
                                            {thai ? 'ผู้เล่นในสนาม' : 'On court'}{' · '}
                                            {lineup.filter(Boolean).map(player => getPlayerNumber(player)).join(' · ')}
                                        </p>}
                                        {roster.length > 0 && <details className="mt-3 text-sm text-slate-700">
                                            <summary className="min-h-11 cursor-pointer py-3 font-semibold">{thai ? 'รายชื่อผู้เล่น' : 'Team roster'}</summary>
                                            <ul className="grid gap-2 sm:grid-cols-2">
                                                {roster.map(player => <li key={getPlayerId(player)}>
                                                    <span className="mr-2 font-semibold">{getPlayerNumber(player)}</span>{displayNames.personName(player)}
                                                </li>)}
                                            </ul>
                                        </details>}
                                    </div>
                                )}
                                {currentStep >= 0 && (
                                    <ol aria-label={thai ? 'ขั้นตอนก่อนแข่งขัน' : 'Pre-match steps'} className="mt-6 grid gap-2 min-[520px]:grid-cols-3">
                                        {preMatchSteps.map(([step, th, en], index) => (
                                            <li key={step} aria-current={index === currentStep ? 'step' : undefined}
                                                className={`flex min-h-11 items-center gap-2 rounded-lg px-2.5 py-2 text-sm font-medium ${index === currentStep ? 'bg-blue-100 text-blue-950' : 'bg-slate-100 text-slate-700'}`}>
                                                <span aria-hidden="true" className={`grid size-6 shrink-0 place-items-center rounded-full text-xs font-bold ${index === currentStep ? 'bg-blue-700 text-white' : 'bg-white text-slate-600'}`}>
                                                    {index < currentStep ? <Check size={14} /> : index + 1}
                                                </span>
                                                <span>{thai ? th : en}</span>
                                            </li>
                                        ))}
                                    </ol>
                                )}
                            </>
                        ) : isSubstitutionMode ? (
                            <div className="flex flex-col h-full">
                                {/* Player Selection Roster */}
                                <div className="flex flex-col gap-4 flex-1 overflow-y-auto custom-scrollbar">
                                    <div>
                                        <div className="text-xs font-bold text-slate-500 mb-2 uppercase tracking-wider">{ui("On Court - Select OUT (ผู้เล่นในสนาม)")}</div>
                                        <div className="bg-blue-50/60 backdrop-blur-md border border-blue-100 rounded-2xl p-4 flex flex-wrap gap-3 shadow-sm content-start">
                                            {[3, 2, 1, 4, 5, 0].map((posIndex) => {
                                                const activePlayer = liberoSwaps[posIndex] || lineup[posIndex];
                                                if (!activePlayer) return null;

                                                const activeNumber = getPlayerNumber(activePlayer);
                                                const isSelectedOut = samePlayer(selectedOutPlayer, activePlayer);
                                                const isPendingOut = pendingSubstitutions.some(sub => samePlayer(sub.outPlayer, activePlayer));
                                                const subStatus = getPlayerSubStatus(activePlayer, posIndex);
                                                const disabled = isPendingOut || !subStatus.eligible;

                                                return (
                                                    <GuardedButton
                                                        key={`court-${posIndex}-${getPlayerId(activePlayer) || posIndex}`}
                                                        onClick={() => handleSlotSubClick(posIndex)}
                                                        disabled={disabled}
                                                        title={disabled ? ui(subStatus.reason) : ui(`OUT #{0}`, [activeNumber])}
                                                        className={`w-[60px] h-[60px] rounded-full font-bold text-2xl flex items-center justify-center transition-all border-4 shadow-sm active:scale-95 relative
                                                            ${isSelectedOut ? 'bg-blue-600 text-white border-blue-700 scale-105 shadow-blue-200'
                                                            : disabled ? 'bg-slate-100 text-slate-300 border-slate-200 opacity-50 cursor-not-allowed'
                                                            : 'bg-white text-slate-800 border-blue-200 hover:border-blue-500 hover:scale-105'}
                                                        `}
                                                    >
                                                        {activeNumber}
                                                        <span className="absolute -bottom-1 -right-1 bg-blue-500 text-white text-[8px] px-1 rounded font-bold border border-white">{ui("OUT")}</span>
                                                    </GuardedButton>
                                                );
                                            })}
                                            {lineup.filter(Boolean).length === 0 && (
                                                <div className="w-full text-center text-slate-400 py-4 text-sm font-bold italic">{ui("No on-court players")}</div>
                                            )}
                                        </div>
                                    </div>
                                    {/* Bench Players */}
                                    <div>
                                        <div className="text-xs font-bold text-slate-500 mb-2 uppercase tracking-wider">{ui("Bench Players - Select IN")}</div>
                                        <div className="bg-white/80 backdrop-blur-md border border-white rounded-2xl p-4 flex flex-wrap gap-3 shadow-sm content-start">
                                            {getBenchPlayersForSubstitution().length === 0 ? (
                                                <div className="w-full text-center text-slate-400 py-6 text-base font-bold italic">
                                                    {selectedOutPlayer ? ui('No eligible bench players') : ui('No bench players')}
                                                </div>
                                            ) : (
                                                getBenchPlayersForSubstitution().map(player => {
                                                    const isSelected = pendingSubstitutions.some(sub => samePlayer(sub.inPlayer, player));
                                                    const disabled = isSelected || !selectedOutPlayer;

                                                    return (
                                                            <GuardedButton
                                                                key={getPlayerId(player) || getPlayerNumber(player)}
                                                                onClick={() => handleBenchSubClick(player)}
                                                                disabled={disabled}
                                                                className={`w-[60px] h-[60px] rounded-full font-bold text-2xl flex items-center justify-center transition-all border-4 shadow-sm active:scale-95 relative
                                                                    ${isSelected ? 'bg-blue-600 text-white border-blue-700 opacity-50'
                                                                    : !selectedOutPlayer ? 'bg-slate-100 text-slate-300 border-slate-200 opacity-50 cursor-not-allowed'
                                                                    : 'bg-white text-slate-700 border-slate-200 hover:border-blue-400'}
                                                                `}
                                                            >
                                                                {getPlayerNumber(player)}
                                                                {(player.is_captain || player.isCaptain || player.role === 'C') && (
                                                                    <span className="absolute -top-1 -right-1 bg-red-500 text-white rounded-full w-4 h-4 flex items-center justify-center text-[9px] font-bold border border-white">{ui("C")}</span>
                                                                )}
                                                            </GuardedButton>
                                                        );
                                                })
                                            )}
                                        </div>
                                    </div>

                                    {/* Libero Players */}
                                    <div>
                                        <div className="text-xs font-bold text-slate-500 mb-2 uppercase tracking-wider">{ui("Libero (ผู้เล่นลิเบอโร่)")}</div>
                                        <div className="bg-yellow-50/50 backdrop-blur-md border border-yellow-200 rounded-2xl p-4 flex flex-wrap gap-3 shadow-sm">
                                            {roster.filter(isPlayerLibero).length === 0 ? (
                                                <div className="w-full text-center text-slate-400 py-2 text-sm font-bold italic">{ui("ไม่พบรายชื่อลิเบอโร่")}</div>
                                            ) : (
                                                roster.filter(isPlayerLibero).map(player => (
                                                    <div
                                                        key={player.id}
                                                        className="w-[60px] h-[60px] rounded-full font-bold text-2xl flex items-center justify-center bg-yellow-100 text-yellow-800 border-4 border-yellow-300 shadow-sm cursor-not-allowed opacity-85 relative"
                                                        title={ui(`{0} {1} (Libero - ไม่สามารถเปลี่ยนตัวในโหมดปกติได้)`, [displayNames.personFirstName(player) || '', displayNames.personLastName(player) || ''])}
                                                    >
                                                        {getPlayerNumber(player)}
                                                        <span className="absolute -bottom-1 -right-1 bg-yellow-500 text-white text-[8px] px-1 rounded font-bold uppercase border border-white">
                                                            {getLiberoTag(player)}
                                                        </span>
                                                    </div>
                                                ))
                                            )}
                                        </div>
                                    </div>
                                </div>
                                
                                {/* Selected Pairs preview */}
                                {pendingSubstitutions.length > 0 && (
                                    <div className="bg-white rounded-xl p-3 my-4 flex gap-2 flex-wrap shadow-sm">
                                        {pendingSubstitutions.map((sub, i) => (
                                            <div key={i} className="bg-blue-50 border border-blue-200 px-3 py-2 rounded-lg flex items-center gap-2 font-black text-blue-800 text-lg">
                                                <span>{getPlayerNumber(sub.outPlayer)}</span>
                                                <span className="text-rose-500 font-bold px-1">&gt;&lt;</span>
                                                <span>{getPlayerNumber(sub.inPlayer)}</span>
                                            </div>
                                        ))}
                                    </div>
                                )}
                                
                                <div className="flex gap-4 mt-auto pt-4">
                                    <GuardedButton
                                        onClick={() => { setIsSubstitutionMode(false); setPendingSubstitutions([]); setSelectedOutPlayer(null); }} 
                                        className="flex-1 py-4 bg-rose-500 hover:bg-rose-600 text-white font-bold rounded-2xl transition-colors active:scale-95 shadow-sm text-xl"
                                    >{ui("Cancel")}</GuardedButton>
                                    <GuardedButton
                                        onClick={handleConfirmSubMode} 
                                        disabled={pendingSubstitutions.length === 0 || isSubmittingLineup}
                                        className={`flex-1 py-4 font-bold rounded-2xl transition-colors active:scale-95 shadow-sm text-xl flex items-center justify-center gap-2
                                            ${pendingSubstitutions.length > 0 && !isSubmittingLineup ? 'bg-emerald-500 hover:bg-emerald-600 text-white' : 'bg-slate-200 text-slate-400'}
                                        `}
                                    >
                                        {isSubmittingLineup ? <Loader2 size={24} className="animate-spin" /> : null}{ui("Confirm")}</GuardedButton>
                                </div>
                            </div>
                        ) : hasPendingSubstitution ? (
                            <GuardedButton onClick={handleCancelSubstitutionRequest} className="w-full min-h-32 rounded-xl flex overflow-hidden border border-rose-200 bg-white shadow-sm active:scale-[0.99] transition-all group">
                                <div className="flex-1 p-6 flex flex-col justify-center gap-2 relative">
                                    <div className="flex gap-2 z-10 overflow-x-auto custom-scrollbar pb-1">
                                        {pendingSubstitutions.map((sub, i) => (
                                            <div key={i} className="bg-white/90 px-2 py-1 rounded text-rose-600 text-sm font-black flex gap-1 shadow-sm whitespace-nowrap">
                                                <span>{getPlayerNumber(sub.outPlayer)}</span>
                                                <span className="text-rose-400 font-bold">&gt;&lt;</span>
                                                <span>{getPlayerNumber(sub.inPlayer)}</span>
                                            </div>
                                        ))}
                                    </div>
                                    <span className="text-slate-950 text-2xl md:text-3xl font-semibold tracking-tight z-10">{ui("Substitution")}</span>
                                    <div className="absolute right-4 top-1/2 -translate-y-1/2 opacity-30">
                                        <Loader2 size={72} className="animate-spin text-rose-500" />
                                    </div>
                                </div>
                                <div className="w-24 bg-rose-600 hover:bg-rose-700 p-6 flex items-center justify-center transition-colors">
                                    <X size={48} className="text-white" />
                                </div>
                            </GuardedButton>
                        ) : (
                            <>
                                <GuardedButton onClick={() => setIsSubstitutionMode(true)} disabled={stats.substitutions >= 8 || workflowStep === 'RALLY'} className={`w-full min-h-32 rounded-xl flex overflow-hidden border border-amber-200 bg-white shadow-sm active:scale-[0.99] transition-all group ${stats.substitutions >= 8 || workflowStep === 'RALLY' ? 'opacity-50 grayscale' : 'hover:shadow-md hover:-translate-y-0.5'}`}>
                                    <div className="flex-1 p-6 flex items-center border-l-4 border-amber-500">
                                        <span className="text-slate-950 text-2xl md:text-3xl font-semibold tracking-tight">{ui("Substitution")}</span>
                                    </div>
                                    <div className="w-24 bg-amber-50 p-6 flex flex-col items-center justify-center border-l border-amber-100">
                                        <span className="text-amber-700 text-4xl md:text-5xl font-black leading-none">{8 - (stats.substitutions || 0)}</span>
                                        <span className="text-[10px] font-bold uppercase tracking-wider text-amber-700 mt-1">{ui("left")}</span>
                                    </div>
                                </GuardedButton>
                                
                                <GuardedButton onClick={() => handleRequest('TIMEOUT')} disabled={stats.timeouts >= 2 || workflowStep === 'RALLY'} className={`w-full min-h-32 rounded-xl flex overflow-hidden border border-violet-200 bg-white shadow-sm active:scale-[0.99] transition-all group ${stats.timeouts >= 2 || workflowStep === 'RALLY' ? 'opacity-50 grayscale' : 'hover:shadow-md hover:-translate-y-0.5'}`}>
                                    <div className="flex-1 p-6 flex items-center border-l-4 border-violet-500">
                                        <span className="text-slate-950 text-2xl md:text-3xl font-semibold tracking-tight">{ui("Timeout")}</span>
                                    </div>
                                    <div className="w-24 bg-violet-50 p-6 flex flex-col items-center justify-center border-l border-violet-100">
                                        <span className="text-violet-700 text-4xl md:text-5xl font-black leading-none">{2 - (stats.timeouts || 0)}</span>
                                        <span className="text-[10px] font-bold uppercase tracking-wider text-violet-700 mt-1">{ui("left")}</span>
                                    </div>
                                </GuardedButton>
                                
                                {hasChallengeSystem && (
                                    hasPendingChallenge ? (
                                        <GuardedButton onClick={handleCancelChallengeRequest} className="w-full min-h-32 rounded-xl flex overflow-hidden border border-rose-200 bg-white shadow-sm active:scale-[0.99] transition-all group">
                                            <div className="flex-1 p-6 flex flex-col justify-center gap-2 relative">
                                                <span className="text-slate-950 text-2xl md:text-3xl font-semibold tracking-tight z-10">{ui("Challenge Requesting")}</span>
                                                <div className="absolute right-4 top-1/2 -translate-y-1/2 opacity-30">
                                                    <Loader2 size={72} className="animate-spin text-rose-500" />
                                                </div>
                                            </div>
                                            <div className="w-24 bg-rose-600 hover:bg-rose-700 p-6 flex items-center justify-center transition-colors">
                                                <X size={48} className="text-white" />
                                            </div>
                                        </GuardedButton>
                                    ) : (
                                        <GuardedButton onClick={handleVideoChallengeClick} disabled={stats.challenges <= 0 || workflowStep === 'RALLY'} className={`w-full min-h-32 rounded-xl flex overflow-hidden border border-blue-200 bg-white shadow-sm active:scale-[0.99] transition-all group ${stats.challenges <= 0 || workflowStep === 'RALLY' ? 'opacity-50 grayscale' : 'hover:shadow-md hover:-translate-y-0.5'}`}>
                                            <div className="flex-1 p-6 flex items-center border-l-4 border-blue-500">
                                                <span className="text-slate-950 text-2xl md:text-3xl font-semibold tracking-tight">{ui("Video challenge")}</span>
                                            </div>
                                            <div className="w-24 bg-blue-50 p-6 flex flex-col items-center justify-center border-l border-blue-100">
                                                <span className="text-blue-700 text-4xl md:text-5xl font-black leading-none">{stats.challenges || 0}</span>
                                                <span className="text-[10px] font-bold uppercase tracking-wider text-blue-700 mt-1">{ui("left")}</span>
                                            </div>
                                        </GuardedButton>
                                    )
                                )}
                            </>
                        )}

                        {/* Completed Substitutions List (ดึงข้อมูลแสดงไว้จนกว่าจะจบเซต) */}
                        {shouldShowActionCards && (() => {
                            const completedSubs = getCompletedSubstitutions();
                            if (completedSubs.length === 0) return null;
                            return (
                                <div className="bg-white/80 border border-slate-200 rounded-2xl p-4 shadow-sm mt-4">
                                    <div className="text-xs font-bold text-slate-500 mb-2 uppercase tracking-wider">{ui("ประวัติการเปลี่ยนตัวเซตนี้ (Substitutions in this set)")}</div>
                                    <div className="flex flex-col gap-2 max-h-[180px] overflow-y-auto custom-scrollbar pr-1">
                                        {completedSubs.map((sub, i) => (
                                            <div key={i} className="flex items-center justify-between text-sm border-b border-slate-100 pb-1.5 last:border-0 last:pb-0">
                                                <div className="flex items-center gap-2 font-bold text-slate-700">
                                                    <span className="text-rose-500">#{getPlayerNumber(sub.outPlayer)}</span>
                                                    <span className="text-slate-400"><UiArrowRight size={16} aria-hidden="true" className="inline-block shrink-0 align-middle" /></span>
                                                    <span className="text-emerald-600">#{getPlayerNumber(sub.inPlayer)}</span>
                                                </div>
                                                <span className="text-[11px] text-slate-400 font-mono">{ui("Score:")}{sub.score}
                                                </span>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            );
                        })()}
                    </section>
                )}
                {waiting && (
                    <aside className="self-start rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                        <h2 className="mb-3 text-base font-semibold text-slate-950">{thai ? 'การเชื่อมต่อ' : 'Connection'}</h2>
                        <div className="flex flex-wrap gap-x-5 gap-y-3 landscape:min-[960px]:flex-col" role="status">
                            {connectionStatuses}
                        </div>
                    </aside>
                )}
            </main>

            {showChallengeModal && (
                <div className="fixed inset-0 z-[120] bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
                    <div className="bg-white w-full max-w-lg rounded-3xl shadow-2xl border border-slate-200 p-8 relative flex flex-col">
                        
                        {/* Header with Timer */}
                        <div className="flex justify-between items-center mb-8">
                            <h2 className="text-2xl font-black text-slate-800 tracking-wide uppercase">{ui("Video Challenge")}</h2>
                            <div className="flex items-center gap-2 bg-amber-50 text-amber-600 px-4 py-2 rounded-full font-black text-base border border-amber-200 shadow-sm animate-pulse">
                                <Clock size={18} />
                                {challengeTimer}{ui("s LEFT")}</div>
                        </div>

                        {/* Top Question */}
                        <div className="text-center mb-8">
                            <p className="text-xl font-bold text-slate-700 mb-4">{ui("Are you challenging the last action?")}</p>
                            <div className="grid grid-cols-2 gap-4 max-w-sm mx-auto">
                                <GuardedButton
                                    onClick={() => handleLastActionChoice(false)}
                                    className={`py-4 px-6 rounded-2xl text-lg font-black transition-all shadow-md active:scale-95 border-2 ${
                                        isLastActionChallenge === false
                                            ? 'bg-[#7ecd76] text-white border-[#6bb864] ring-4 ring-[#7ecd76]/30'
                                            : 'bg-white text-slate-700 border-slate-200 hover:border-[#7ecd76]/50'
                                    }`}
                                >{ui("No")}</GuardedButton>
                                <GuardedButton
                                    onClick={() => handleLastActionChoice(true)}
                                    className={`py-4 px-6 rounded-2xl text-lg font-black transition-all shadow-md active:scale-95 border-2 ${
                                        isLastActionChallenge === true
                                            ? 'bg-[#f3b562] text-white border-[#e0a24e] ring-4 ring-[#f3b562]/30'
                                            : 'bg-white text-slate-700 border-slate-200 hover:border-[#f3b562]/50'
                                    }`}
                                >{ui("Yes")}</GuardedButton>
                            </div>
                        </div>

                        <hr className="border-slate-100 my-2" />

                        {/* Bottom Options */}
                        <div className="mt-4">
                            <p className="text-base font-bold text-slate-500 uppercase tracking-widest text-center mb-6">{ui("Select Type of Request")}</p>
                            <div className="grid grid-cols-2 gap-4">
                                {[
                                    { id: 'Antenna touch', label: 'Antenna touch' },
                                    { id: 'Block touch', label: 'Block touch' },
                                    { id: 'Net touch', label: 'Net touch' },
                                    { id: 'Floor touch', label: 'Floor touch' },
                                    { id: 'Foot fault', label: 'Foot fault' },
                                    { id: 'Reaching beyond the net', label: 'Reaching beyond the net' },
                                    { id: 'Last touch', label: 'Last touch' }
                                ].map((reason) => {
                                    const isSelected = selectedChallengeReason === reason.id;
                                    const isDisabled = isLastActionChallenge === null;
                                    
                                    return (
                                        <GuardedButton
                                            key={reason.id}
                                            disabled={isDisabled}
                                            onClick={() => handleChallengeReasonSelect(reason.id)}
                                            className={`py-4 px-6 rounded-2xl text-[15px] font-black transition-all shadow-sm select-none truncate ${
                                                isDisabled
                                                    ? 'bg-slate-100 text-slate-300 cursor-not-allowed border border-slate-200/50'
                                                    : isSelected
                                                        ? 'bg-[#f25e5e] text-white border-2 border-[#d94e4e] ring-4 ring-[#f25e5e]/30'
                                                        : 'bg-[#479bf2] hover:bg-[#398be3] text-white border-2 border-[#398be3] hover:shadow-md active:scale-95'
                                            }`}
                                        >
                                            {ui(reason.label)}
                                        </GuardedButton>
                                    );
                                })}
                            </div>
                        </div>

                    </div>
                </div>
            )}
        </div>
    );
}
