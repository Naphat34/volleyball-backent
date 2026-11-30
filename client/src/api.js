import { rewriteApiUrls } from './utils/common/apiResponse';
import { publicUrl, rememberResponse } from './utils/navigation/publicUrls.js';
import axios from 'axios';
import { getAuthToken } from './auth/authStorage';
import { offlineMode } from './offline/offlineAuth';
import { installScorerOffline } from './offline/scorerOffline';
import { isLocalVis, getLocal, listLocal, localView, createLocal, editLocal, saveLocal } from './offline/offlineStore';
import { loadVisMatchList } from './offline/visMatchList';

// ดึงค่าจาก VITE_API_URL ก่อน หากไม่มีค่อย Fallback ไปที่ http://localhost:3000
const API_ORIGIN = import.meta.env.VITE_API_URL || 'http://localhost:3000';
const BASE_URL = `${API_ORIGIN}/api`;

export const getSocketServerUrl = (fallbackOrigin = 'http://localhost:3000') => (import.meta.env.VITE_API_URL || fallbackOrigin).replace(/\/api\/?$/, '').replace(/\/$/, '');

// สร้าง instance ของ axios
const apiClient = axios.create({
  baseURL: BASE_URL,
  withCredentials: true, // สำคัญ! บอกให้ Axios ส่ง/รับ Cookies อัตโนมัติ
  headers: {
    'Content-Type': 'application/json',
  },
});

apiClient.interceptors.request.use(
  async (config) => {
    const token = config.benchDevice ? null : getAuthToken();
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    if (!config.scorerOffline) {
      config.url = await publicUrl(config.url, { mode: 'api', params: config.params });
      config.params = undefined;
    }
    return config;
  },
  (error) => {
    return Promise.reject(error);
  }
);

apiClient.interceptors.response.use(
  (response) => {
    rememberResponse(response.data, response.config?.url);
    if (response.data) response.data = rewriteApiUrls(response.data, API_ORIGIN);
    return response;
  },
  (error) => {
    return Promise.reject(error);
  }
);

const customVis = id => String(id).startsWith('custom-') || isLocalVis(id);
installScorerOffline(apiClient);
const readCustomVis = async id => isLocalVis(id) ? { data: localView(await getLocal(id, { readOnly: true })) } : apiClient.get(`/vis-custom/${id}`);

// Scorer write routes share a server lock per match. Serialize them in this tab
// so state snapshots, events and lineups do not contend with each other.
const matchWriteQueues = new Map();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function runWithBusyRetry(run) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const busy = error.response?.status === 409
        && error.response?.data?.error === 'Match is busy; retry shortly';
      if (!busy || attempt >= 2) throw error;
      await wait(500 * (2 ** attempt) + Math.random() * 250);
    }
  }
}
async function drainMatchWrites(matchId, slot) {
  slot.running = true;
  while (slot.items.length) {
    const item = slot.items.shift();
    try {
      const response = await runWithBusyRetry(item.run);
      item.waiters.forEach(resolve => resolve(response));
    } catch (error) {
      item.waiters.forEach((_, index) => item.rejectors[index](error));
    }
  }
  slot.running = false;
  if (matchWriteQueues.get(matchId) === slot) matchWriteQueues.delete(matchId);
}
function queueMatchWrite(matchId, run, coalesceKey = null) {
  const key = String(matchId);
  let slot = matchWriteQueues.get(key);
  if (!slot) {
    slot = { running: false, items: [] };
    matchWriteQueues.set(key, slot);
  }
  return new Promise((resolve, reject) => {
    const last = slot.items.at(-1);
    if (coalesceKey && last?.coalesceKey === coalesceKey) {
      // Only coalesce adjacent full snapshots; never move a state write across
      // a queued event or lineup operation.
      last.run = run;
      last.waiters.push(resolve);
      last.rejectors.push(reject);
    } else {
      slot.items.push({ run, coalesceKey, waiters: [resolve], rejectors: [reject] });
    }
    if (!slot.running) void drainMatchWrites(key, slot);
  });
}
export const api = {
  configureBench: (matchId, action) => apiClient.post(`/scorer/match/${matchId}/bench`, { action }),
  getBenchDeskStatus: matchId => apiClient.get(`/scorer/match/${matchId}/bench`),
  bench: (method, path, device, station, data) => apiClient.request({
    method, url: `/bench/${path}`, withCredentials: false, benchDevice: true, data,
    headers: {
      'X-Bench-Device': device,
      ...(station && { 'X-Bench-Assignment': station.assignment, 'X-Court-Revision': station.revision })
    }
  }),
  getCompetitionWorkflow: id => apiClient.get(`/competition-workflows/${id}`),
  updateCompetitionWorkflow: (id, action, data) => apiClient.post(`/competition-workflows/${id}/${action}`, data),
  accessSession: () => apiClient.get('/access/session'),
  accessCatalog: () => apiClient.get('/access/catalog'),
  accessCompetitions: () => apiClient.get('/access/competitions'),
  accessMatches: () => apiClient.get('/access/matches'),
  accessUsers: () => apiClient.get('/access/users'),
  accessCreateUser: data => apiClient.post('/access/users', data),
  accessUpdateUser: (id,data) => apiClient.put(`/access/users/${id}`,data),
  accessSetCompetitions: (id,competition_ids) => apiClient.put(`/access/users/${id}/competitions`,{competition_ids}),
  accessReviews: () => apiClient.get('/access/reviews'),
  accessPreview: (kind,id) => apiClient.get(`/access/matches/${kind}/${id}/preview`),
  accessVimsDetail: (kind,id,eventPage=1) => apiClient.get(`/access/matches/${kind}/${id}/vims-detail`,{params:{eventPage}}),
  accessMatchDetail: (id, eventPage = 1) => apiClient.get(`/access/matches/match/${encodeURIComponent(id)}/detail`, { params: { eventPage } }),
  accessCorrection: (kind,id,domain) => apiClient.get(`/access/matches/${kind}/${id}/${domain}/correction`),
  accessSaveCorrection: (kind,id,domain,data) => apiClient.put(`/access/matches/${kind}/${id}/${domain}/correction`,data),
  accessReview: (kind,id,domain,action,data={}) => apiClient.post(`/access/matches/${kind}/${id}/${domain}/${action}`,data),
  accessLinkCompetition: (kind,id,competition_id) => apiClient.put(`/access/matches/${kind}/${id}/competition`,{competition_id}),
  getScorerMatches: () => apiClient.get('/scorer/matches', { timeout: 15000 }),
  getScorerOfflineStatus: (id, deviceId) => apiClient.get(`/scorer/match/${id}/offline-status`, { params: { deviceId }, timeout: 15000 }),
  getOfflinePermit: () => apiClient.get('/vis-custom/offline-permit'),
  releaseOfflineAdminVis: (id, data) => apiClient.post(`/scorer/match/${id}/vis-offline-release`, data, { timeout: 15000 }),
  checkoutOfflineVis: (id, deviceId) => apiClient.post(String(id).startsWith('custom-') ? `/vis-custom/${id}/offline-checkout` : `/scorer/match/${id}/vis-offline-checkout`, { deviceId }, { timeout: 60000 }),
  cancelOfflineVisCheckout: (id, deviceId, revision, checkoutToken) => apiClient.post(String(id).startsWith('custom-') ? `/vis-custom/${id}/offline-cancel-checkout` : `/scorer/match/${id}/vis-offline-cancel-checkout`, { deviceId, revision, checkoutToken }, { timeout: 15000 }),
  syncOfflineVis: (id, data) => apiClient.post(String(id).startsWith('custom-') ? `/vis-custom/${id}/offline-sync` : `/scorer/match/${id}/vis-offline-sync`, data, { timeout: 60000 }),
  createCustomVis: async data => offlineMode() || !navigator.onLine ? { data: localView(await createLocal(data)) } : apiClient.post('/vis-custom', data),
  getAthleteOptions: q => apiClient.get('/vis-custom/athlete-options', { params: { q } }),
  linkCustomAthlete: (id, data) => apiClient.put(`/vis-custom/${id}/athletes`, data),
  getCustomVis: readCustomVis,
  updateCustomVis: async (id, data) => isLocalVis(id) ? { data: localView(await editLocal(id, data)) } : apiClient.put(`/vis-custom/${id}`, data),
  publishCustomVis: (id, published) => apiClient.put(`/vis-custom/${id}/publish`, { published }),
  reopenCustomVis: id => apiClient.post(`/vis-custom/${id}/reopen`),
  getPublicVis: token => apiClient.get(`/vis-custom/public/${token}`),
  // Auth
  login: (credentials) => apiClient.post('/auth/login', credentials),
  register: (data) => apiClient.post('/auth/register', data),
  uploadRegistrationTeamLogo: (image) => apiClient.post('/auth/register/team-logo', { image, category: 'team_logo' }),
  logout: () => apiClient.post('/auth/logout'),
  getMe: () => apiClient.get('/me'),
  updateMe: (data) => apiClient.put('/me', data),
  changeMyPassword: (data) => apiClient.put('/me/password', data),
  uploadImage: (image, category) => apiClient.post('/upload-image', { image, category }),
  getReportUrl: (type, format) => `${BASE_URL}/reports/${encodeURIComponent(type)}.${encodeURIComponent(format)}`,
  downloadReport: (type, format) => apiClient.get(`/reports/${encodeURIComponent(type)}.${encodeURIComponent(format)}`, {
    responseType: 'blob',
  }),

  getTeamCompositionEntries: () => apiClient.get('/reports/team-composition/entries'),
  getTeamCompositionReport: entryId => apiClient.get(`/reports/team-composition/${encodeURIComponent(entryId)}`),

  // Admin
  getPendingUsers: () => apiClient.get('/admin/pending-users'),
  approveUser: (userId, status) => apiClient.post('/admin/approve', { userId, status }),

  // Team
  createMyTeam: (data) => apiClient.post('/my-team/create', data),
  getMyTeam: () => apiClient.get('/my-team'),
  updateMyTeam: (data) => apiClient.put('/my-team', data),
  getMyMatches: () => apiClient.get('/my-team/matches'),
  getMyMatchesByGender: (gender) => apiClient.get(`/my-team/matches/${gender}`),

  // ข้อมูลเดิม (ถ้ามี)
  getPlayers: () => apiClient.get('/players'),

  // Player Management
  getMyPlayers: () => apiClient.get('/my-team/players'),
  getTeamDataCenter: () => apiClient.get('/my-team/data-center'),
  getTeamDataHistory: () => apiClient.get('/my-team/data-history'),
  updateTeamDataBulk: data => apiClient.post('/my-team/data-bulk',data),
  getTeamEntrySelection: id => apiClient.get(`/my-team/entries/${id}/selection`),
  saveTeamEntrySelection: (id,data) => apiClient.put(`/my-team/entries/${id}/selection`,data),
  requestTeamEntryChange: (id,data) => apiClient.post(`/my-team/entries/${id}/change-request`,data),
  setTeamPlayerStatus: (id,data) => apiClient.put(`/my-team/players/${id}/status`,data),
  setTeamStaffStatus: (id,data) => apiClient.put(`/my-team/staff/${id}/status`,data),
  getTeamRosterRequests: () => apiClient.get('/admin/team-roster-requests'),
  decideTeamRosterRequest: data => apiClient.post('/admin/team-roster-requests/decision',data),
  addPlayer: (data) => apiClient.post('/my-team/players', data),
  uploadPlayerDocument: (file, category) => apiClient.post('/upload-player-document', { file, category }),
  updatePlayer: (id, data) => apiClient.put(`/my-team/players/${id}`, data),
  deletePlayer: (id) => apiClient.delete(`/my-team/players/${id}`),
  getMyPlayersStats: () => apiClient.get('/my-team/players/stats'),
  getPlayerStats: (id) => apiClient.get(`/players/${id}/stats`),
  getPlayersByTeam: (teamId, competitionId) => apiClient.get(
    `/public/teams/${teamId}/players${competitionId ? `?competitionId=${encodeURIComponent(competitionId)}` : ''}`
  ),
  getStaffByTeam: (teamId) => apiClient.get(`/public/teams/${teamId}/staff`),

  // Staff Management
  getMyStaff: () => apiClient.get('/my-team/staff'),
  addStaff: (data) => apiClient.post('/my-team/staff', data),
  updateStaff: (id, data) => apiClient.put(`/my-team/staff/${id}`, data),
  deleteStaff: (id) => apiClient.delete(`/my-team/staff/${id}`),

  // === Admin Management ===
  getAllUsers: () => apiClient.get('/admin/users'),
  createUser: (data) => apiClient.post('/admin/users', data),
  updateUser: (id, data) => apiClient.put(`/admin/users/${id}`, data),
  deleteUser: (id) => apiClient.delete(`/admin/users/${id}`),

  getAllTeams: () => apiClient.get('/admin/teams'),
  getAllTeamEntries: () => apiClient.get('/admin/team-entries'),
  updateTeamEntryStatus: (entryId, status) => apiClient.patch(`/admin/team-entries/${entryId}/status`, { status }),
  createTeam: (data) => apiClient.post('/admin/teams', data),
  updateTeam: (id, data) => apiClient.put(`/admin/teams/${id}`, data),
  deleteTeam: (id) => apiClient.delete(`/admin/teams/${id}`),

  // --- Competitions ---
  getAllCompetitions: () => apiClient.get('/admin/competitions'),
  createCompetition: (data) => apiClient.post('/admin/competitions', data),
  updateCompetition: (id, data) => apiClient.put(`/admin/competitions/${id}`, data),
  deleteCompetition: (id) => apiClient.delete(`/admin/competitions/${id}`),
  updateCompetitionStatus: (id, status) => apiClient.patch(`/admin/competitions/${id}/status`, { status }),

  getOpenCompetitions: () => apiClient.get('/competitions/open'),
  getMyCompetitions: () => apiClient.get('/my-team/competitions'),
  getMyTeamEntries: () => apiClient.get('/my-team/entries'),
  getMyTeamEntryPlayers: (entryId) => apiClient.get(`/my-team/entries/${entryId}/players`),
  confirmMyTeamEntryRoster: (entryId) => apiClient.post(`/my-team/entries/${entryId}/confirm-roster`),
  updateMyTeamEntryStaff: (entryId, staff_ids) => apiClient.put(`/my-team/entries/${encodeURIComponent(entryId)}/staff`, { staff_ids }),
  getMyTeamEntryStaff: (entryId) => apiClient.get(`/my-team/entries/${entryId}/staff`),
  updateMyTeamEntryPlayers: (entryId, player_ids, players) => apiClient.put(`/my-team/entries/${entryId}/players`, { player_ids, players }),
  getPublicCompetitionMatches: (id) => apiClient.get(`/public/competitions/${id}/matches`),
  getPublicCompetitionTeams: (id) => apiClient.get(`/public/competitions/${id}/teams`),
  getPublicTeamsList: () => apiClient.get('/public/teams'),
  getPublicMatches: () => apiClient.get('/public/matches'),
  joinCompetition: (competition) => apiClient.post(
    '/competitions/join',
    typeof competition === 'object' && competition !== null ? competition : { competition_id: competition }
  ),
  leaveCompetition: (competition) => apiClient.post(
    '/competitions/leave',
    typeof competition === 'object' && competition !== null
      ? competition
      : { competition_id: Number.parseInt(competition, 10) }
  ),

  // --- Age Groups ---
  getAllAgeGroups: () => apiClient.get('/age-groups'),
  // --- Categories ---
  getAllCategories: () => apiClient.get('/categories'),

  saveCoinToss: (matchId, data) => queueMatchWrite(matchId, () => apiClient.post(`/scorer/match/${matchId}/toss`, data)),
  getVisState: matchId => customVis(matchId) ? readCustomVis(matchId) : apiClient.get(`/scorer/match/${matchId}/vis`),
  getAdminVisOverview: () => apiClient.get('/admin/vis/overview', { timeout: 60000 }),
  getVisMatches: ({ fromServer = false, includeServerMatches = false, matchId = null } = {}) => loadVisMatchList({
    fromServer, includeServerMatches, matchId, offline: offlineMode(),
    readLocal: async () => (await listLocal({ readOnly: true })).map(item => localView(item).match),
    getRegular: async () => (await apiClient.get('/scorer/matches', { timeout: 15000 })).data,
    getCustom: async () => (await apiClient.get('/vis-custom', { timeout: 15000 })).data,
    getManual: async () => (await apiClient.get('/scorer/manual-vis-matches', { timeout: 15000 })).data,
    getRegularMatch: async id => { const { data } = await apiClient.get(`/scorer/match/${id}`, { timeout: 15000 }); return { ...data, home_team: data.home_team_name, away_team: data.away_team_name }; },
  }),
  saveVisCommand: async (matchId, data) => isLocalVis(matchId) ? { data: await saveLocal(matchId, data) } : apiClient.post(customVis(matchId) ? `/vis-custom/${matchId}/command` : `/scorer/match/${matchId}/vis`, data),

  // --- Stadiums Management ---
  getStadiums: () => apiClient.get('/admin/stadiums'),
  createStadium: (data) => apiClient.post('/admin/stadiums', data),
  updateStadium: (id, data) => apiClient.put(`/admin/stadiums/${id}`, data),
  deleteStadium: (id) => apiClient.delete(`/admin/stadiums/${id}`),

  // --- Match APIs (Admin) ---
  createMatch: (data) => apiClient.post('/matches', data),
  getTeamsByCompetition: (compId, status) => apiClient.get(
    `/admin/competitions/${compId}/teams`,
    status ? { params: { status } } : undefined
  ),
  removeTeamFromCompetition: (compId, teamId) => apiClient.delete(`/admin/competitions/${compId}/teams/${teamId}`),
  getMatchesByCompetition: (competitionId) => apiClient.get(`/competitions/${competitionId}/matches`),
  getAllMatches: () => apiClient.get('/admin/matches/all'),
  deleteMatch: (id) => apiClient.delete(`/matches/${id}`),
  updateMatch: (id, data) => apiClient.put(`/matches/${id}`, data),

  getTeamDetails: (id) => apiClient.get(`/admin/teams/${id}`),
  getAllPlayers: () => apiClient.get('/admin/players'),

  // Admin Player Management
  addPlayerAdmin: (teamId, data) => apiClient.post(`/admin/teams/${teamId}/players`, data),
  updatePlayerAdmin: (id, data) => apiClient.put(`/admin/players/${id}`, data),
  deletePlayerAdmin: (id) => apiClient.delete(`/admin/players/${id}`),

  // --- Scorer System ---
  getManualScorerMatches: () => apiClient.get('/scorer/manual-matches'),
  setManualStatisticsAccess: (id, shared) => apiClient.post(`/scorer/manual-matches/${id}/statistics-access`, { shared }),
  claimManualStatistics: id => apiClient.post(`/scorer/manual-vis-matches/${id}/claim`),
  releaseManualStatistics: id => apiClient.post(`/scorer/manual-vis-matches/${id}/release`),
  getManualScorerMatch: id => apiClient.get(`/scorer/manual-matches/${id}`),
  createManualScorerMatch: data => apiClient.post('/scorer/manual-matches', data),
  updateManualScorerMatch: (id, data) => apiClient.put(`/scorer/manual-matches/${id}`, data),
  publishManualScorerMatch: (id, published) => apiClient.post(`/scorer/manual-matches/${id}/publish`, { published }),
  confirmManualScorerMatch: id => apiClient.post(`/scorer/manual-matches/${id}/confirm`),
  downloadManualScorerBackup: async id => {
    const { data } = await apiClient.get(`/scorer/manual-matches/${id}/backup`);
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = `Scorer_manual_${id}.json`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  getMatchById: (id) => apiClient.get(`/scorer/match/${id}`),
  saveLineup: (matchId, data) => queueMatchWrite(matchId, () => apiClient.post(`/scorer/match/${matchId}/lineup`, data)),
  getMatchLineup: (matchId) => apiClient.get(`/scorer/match/${matchId}/lineup`),
  saveMatchEvent: (matchId, data) => queueMatchWrite(matchId, () => apiClient.post(`/scorer/match/${matchId}/event`, data)),
  undoMatch: (matchId, data) => queueMatchWrite(matchId, () => apiClient.post(`/scorer/match/${matchId}/undo`, data)),
  undoSubstitutionBatch: (matchId, data) => queueMatchWrite(matchId, () => apiClient.post(`/scorer/match/${matchId}/undo-substitution-batch`, data)),
  getMatchEvents: (matchId) => apiClient.get(`/scorer/match/${matchId}/events`),
  updateLiveState: (matchId, state) => queueMatchWrite(
    matchId,
    () => apiClient.put(`/scorer/match/${matchId}/state`, { state }),
    'live-state'
  ),
  getLiveState: (matchId) => apiClient.get(`/scorer/match/${matchId}/state`),
  getCourtStationStatus: (matchId, side, token) => apiClient.get(`/match/${matchId}/court-station/status`, {
    params: { side }, timeout: 4000, ...(token && { headers: { 'X-Court-Station': token } })
  }),
  manageCourtPairing: (matchId, side, action) => apiClient.post(`/match/${matchId}/court-station/pins`, { side, action }),
  unlockCourtStation: (matchId, side, pin) => apiClient.post(`/match/${matchId}/court-station/unlock`, { side, pin }),
  getMatchLineups: (matchId) => apiClient.get(`/scorer/match/${matchId}/lineup`),

  // --- Officials (Referees/Scorers/LineJudges) ---
  getAllReferees: () => apiClient.get('/admin/referees'),
  createReferee: (data) => apiClient.post('/admin/referees', data),
  updateReferee: (id, data) => apiClient.put(`/admin/referees/${id}`, data),
  deleteReferee: (id) => apiClient.delete(`/admin/referees/${id}`),

  getAllScorers: () => apiClient.get('/admin/scorers'),
  createScorer: (data) => apiClient.post('/admin/scorers', data),
  updateScorer: (id, data) => apiClient.put(`/admin/scorers/${id}`, data),
  deleteScorer: (id) => apiClient.delete(`/admin/scorers/${id}`),

  getAllLineJudges: () => apiClient.get('/admin/line-judges'),
  createLineJudge: (data) => apiClient.post('/admin/line-judges', data),
  updateLineJudge: (id, data) => apiClient.put(`/admin/line-judges/${id}`, data),
  deleteLineJudge: (id) => apiClient.delete(`/admin/line-judges/${id}`),

  getScorerReferees: () => apiClient.get('/scorer/referees'),
  getScorerLineJudges: () => apiClient.get('/scorer/line-judges'),

  // อัปเดตข้อมูลเจ้าหน้าที่ในแมตช์
  updateMatchOfficials: (matchId, data) => queueMatchWrite(matchId, () => apiClient.put(`/scorer/match/${matchId}/officials`, data)),
  getMatchSettings: matchId => apiClient.get(`/scorer/match/${matchId}/settings`),
  updateMatchSettings: (matchId, data) => queueMatchWrite(matchId, () => apiClient.put(`/scorer/match/${matchId}/settings`, data)),
  endSet: (matchId, data) => queueMatchWrite(matchId, () => apiClient.post(`/scorer/match/${matchId}/end-set`, data)),
  startSet: (matchId, data) => queueMatchWrite(matchId, () => apiClient.post(`/scorer/match/${matchId}/start-set`, data)),
  getMatchScoresheetData: async matchId => {
    if (!customVis(matchId)) return apiClient.get(`/scorer/match/${matchId}/scoresheet`);
    const response = await readCustomVis(matchId), saved = response.data;
    return { ...response, data: { match: saved.match, homePlayers: saved.config.home.players, awayPlayers: saved.config.away.players,
      visActions: saved.events.filter(e => e.action_type === 'VIS_STAT'), events: saved.events.filter(e => e.action_type !== 'VIS_STAT'), sets: [], lineups: [] } };
  },
  getMatchRosterData: async matchId => {
    if (!customVis(matchId)) return apiClient.get(`/scorer/match/${matchId}/roster`);
    const response = await readCustomVis(matchId);
    return { ...response, data: { ...response.data.roster, match: response.data.match } };
  },
  updateMatchRoster: (matchId, data) => queueMatchWrite(matchId, () => apiClient.put(`/scorer/match/${matchId}/roster`, data)),
  createMatchTeamPlayer: (matchId, teamId, data) => queueMatchWrite(matchId, () => apiClient.post(`/scorer/match/${matchId}/teams/${teamId}/players`, data)),
  updateMatchTeamPlayer: (matchId, teamId, playerId, data) => queueMatchWrite(matchId, () => apiClient.put(`/scorer/match/${matchId}/teams/${teamId}/players/${playerId}`, data)),
};

export default apiClient;
