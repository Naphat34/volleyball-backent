import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { api } from '../../api';

export default function BenchDeskControls({ matchId, homeName, awayName, isHomeLeft, canSend, thai, children }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [setup, setSetup] = useState(null);
    const [pins, setPins] = useState(null);
    const [stationStatus, setStationStatus] = useState(null);
    const [setupComplete, setSetupComplete] = useState(false);
    const [showControls, setShowControls] = useState(null);
    const controlsExpanded = showControls ?? !setupComplete;
    useEffect(() => {
        let active = true;
        let timer;
        async function poll() {
            try {
                const { data } = await api.getBenchDeskStatus(matchId);
                if (active) {
                    setStationStatus(data);
                    setSetupComplete(Boolean(data.assigned && data.homeVerified && data.awayVerified));
                }
            } catch {
                if (active) setStationStatus(null);
            } finally {
                if (active) timer = setTimeout(poll, 2000);
            }
        }
        void poll();
        return () => { active = false; clearTimeout(timer); };
    }, [matchId]);

    const homeSide = stationStatus?.homeSide ?? pins?.homeSide ?? (isHomeLeft ? 'A' : 'B');
    const lastSeenFormat = new Intl.DateTimeFormat(thai ? 'th-TH' : 'en-GB', { timeStyle: 'medium' });

    async function run(action) {
        if (busy) return;
        setBusy(true);
        setError('');
        try {
            const { data } = await api.configureBench(matchId, action);
            if (action === 'send') {
                setPins(data);
                setSetup(null);
            } else {
                const codes = await Promise.all(Object.entries(data.devices).map(async ([side, token]) => {
                    const url = new URL('/bench', window.location.origin);
                    url.hash = new URLSearchParams({ setup: token }).toString();
                    return { side, url: url.href, image: await QRCode.toDataURL(url.href, { width: 256 }) };
                }));
                setPins(null);
                setSetup(codes);
            }
        } catch (failure) {
            setError(failure.response?.data?.error || (thai ? 'ติดต่อระบบ Bench ไม่สำเร็จ' : 'Unable to reach the bench service'));
        } finally {
            setBusy(false);
        }
    }

    return <section className="mt-3 rounded-lg border border-slate-400 p-3" aria-label="Bench iPad">
        <button type="button" aria-expanded={controlsExpanded} aria-controls="bench-desk-actions"
            onClick={() => setShowControls(controlsExpanded ? false : setupComplete ? true : null)}
            className="rounded border border-slate-400 px-3 py-1 text-sm">
            {controlsExpanded ? (thai ? 'ซ่อนการตั้งค่า iPad' : 'Hide iPad controls')
                : (thai ? 'เปิดการตั้งค่า iPad' : 'Show iPad controls')}
        </button>
        <div id="bench-desk-actions" hidden={!controlsExpanded}>
            <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" disabled={busy} onClick={() => run('setup')}
                    className="rounded border border-slate-400 px-3 py-2 disabled:opacity-50">
                    {thai ? 'QR ตั้งค่า iPad A/B' : 'iPad A/B setup QR'}
                </button>
                <button type="button" disabled={busy || !canSend} onClick={() => run('send')}
                    className="rounded bg-blue-700 px-3 py-2 font-semibold text-white disabled:opacity-50">
                    Send data to bench
                </button>
                {children}
            </div>
            {error && <p role="alert" className="mt-2 text-sm text-red-500">{error}</p>}
            {setup && <div className="mt-3 flex flex-wrap gap-3">
                {setup.map(({ side, url, image }) => <a key={side} href={url} target="_blank" rel="noreferrer" className="rounded bg-white p-2 text-center text-slate-900">
                    <img src={image} alt={`iPad ${side} setup QR`} className="size-40" />
                    iPad {side}
                </a>)}
                <button type="button" onClick={() => setSetup(null)}>{thai ? 'ซ่อน QR' : 'Hide QR'}</button>
            </div>}
            {pins && <div className="mt-3 flex flex-wrap items-center gap-3">
                <span role="status">{thai ? 'ส่งแมตช์แล้ว' : 'Match sent'}</span>
                <span>{homeName} · PIN <strong>{pins.homePin}</strong></span>
                <span>{awayName} · PIN <strong>{pins.awayPin}</strong></span>
                <button type="button" onClick={() => setPins(null)}>{thai ? 'ซ่อน PIN' : 'Hide PINs'}</button>
            </div>}
        </div>
        <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            {['A', 'B'].map(side => {
                const home = side === homeSide;
                const device = stationStatus?.stations?.[side];
                const verified = home ? stationStatus?.homeVerified : stationStatus?.awayVerified;
                let label;
                if (!device) label = thai ? 'ตรวจสอบสถานะไม่ได้' : 'Status unavailable';
                else if (!device.lastSeen) label = thai ? 'ยังไม่เคยเชื่อมต่อ' : 'Never connected';
                else if (!device.online) label = thai ? 'ขาดการเชื่อมต่อ' : 'Disconnected';
                else if (!stationStatus.assigned) label = thai ? 'ออนไลน์ · รอแมตช์' : 'Online · Awaiting match';
                else if (stationStatus.paused) label = thai ? 'ออนไลน์ · พักชั่วคราว' : 'Online · Paused';
                else label = verified ? (thai ? 'ออนไลน์ · พร้อมใช้งาน' : 'Online · Ready') : (thai ? 'ออนไลน์ · รอ PIN' : 'Online · Awaiting PIN');
                return <li key={side}>
                    <span aria-hidden="true" className={device?.online ? 'mr-1 text-emerald-500' : 'mr-1 text-slate-400'}>●</span>
                    <strong>iPad {side}</strong> · {stationStatus?.assigned || canSend ? `${home ? homeName : awayName} · ` : ''}{label}
                    {device?.lastSeen && !device.online && ` (${thai ? 'ล่าสุด' : 'Last seen'} ${lastSeenFormat.format(device.lastSeen)})`}
                </li>;
            })}
        </ul>
    </section>;
}
