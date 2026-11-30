const db = require('../config/db');
const { normalizeRole } = require('../config/permissions');
const { assertMatch, denied } = require('../utils/accessScope');
const lockKey = (kind,id) => {
    // PostgreSQL resolves 001 and 1 to the same integer row; serialize them together.
    const resource=kind==='match'&&/^\d+$/.test(String(id))?BigInt(String(id)).toString():String(id);
    return `volley-access:${process.env.DB_PG_SCHEMA||'volley'}:${kind}:${resource}`;
};
async function holdRecordingAccess(req,res,kind,id,permission,options) {
    // Reuse a pooled connection instead of opening a new PostgreSQL connection
    // (including its TLS handshake) for every scoring write.
    const client = await db.connect();
    const lockRequestedAt = Date.now();
    let lockWaitMs = 0;
    let closed=false;
    const close=async()=>{ if(closed)return;closed=true;try{await client.rollback();}finally{client.release();} };
    try {
        await client.beginTransaction();
        await client.query("SET LOCAL lock_timeout='5s'");
        await client.query('SELECT pg_advisory_xact_lock(hashtext(?))',[lockKey(kind,id)]);
        lockWaitMs = Date.now() - lockRequestedAt;
        if (lockWaitMs >= 500) console.warn('[recording-lock] slow acquisition', { method: req.method, path: req.path, kind, id, waitMs: lockWaitMs });
        const user=(await client.query('SELECT id,role,status,team_id,authorization_version FROM users WHERE id=? FOR SHARE',[req.user.id])).rows[0];
        if (!user||user.status!=='active'||normalizeRole(user.role)!==normalizeRole(req.user.role)||Number(user.authorization_version)!==Number(req.user.authorization_version)) throw denied('Account permissions changed');
        // Permission changes update this account via a trigger, so the shared user lock also serializes revocation.
        const scopedDb={query:(sql,params)=>client.query(sql,params)};
        try {await assertMatch(scopedDb,user,kind,id,permission,options);}
        catch(error){
            if(!(error.status===404&&options?.allowCreate&&permission==='vims.record'&&normalizeRole(user.role)==='vims_operator'))throw error;
        }
        res.once('finish',()=>{void close().catch(()=>{});});
        if(kind==='match'&&['score.record','vims.record'].includes(permission))await require('../utils/competitionWorkflowStore').assertRecording(scopedDb,id);
        res.once('close',()=>{void close().catch(()=>{});});
    } catch(error) {
        await close().catch(()=>{});
        if(error.code==='55P03') {
            lockWaitMs = Date.now() - lockRequestedAt;
            console.warn('[recording-lock] timed out', { method: req.method, path: req.path, kind, id, waitMs: lockWaitMs });
            throw denied('Match is busy; retry shortly',409);
        }
        throw error;
    }
}
module.exports={holdRecordingAccess,lockKey};
