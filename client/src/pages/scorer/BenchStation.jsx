import { useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { api, getSocketServerUrl } from '../../api';
import { TeamStaffMatch } from './TeamStaffConsole';

const storageKey = 'volley-bench-device';

export default function BenchStation() {
    const [device, setDevice] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('setup')
        || localStorage.getItem(storageKey));
    const [station, setStation] = useState(null);
    const [pin, setPin] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [refresh, setRefresh] = useState(0);

    useEffect(() => {
        if (window.location.hash) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    }, []);

    useEffect(() => {
        if (!device) return;
        let active = true;
        let inFlight = false;
        let socket;
        let matchId;
        let repeat = false;
        async function poll() {
            if (!active) return;
            if (inFlight) { repeat = true; return; }
            inFlight = true;
            try {
                const { data } = await api.bench('get', 'status', device);
                if (!active) return;
                localStorage.setItem(storageKey, device);
                setStation(data);
                if (data.matchId !== matchId) {
                    matchId = data.matchId;
                    socket?.disconnect();
                    if (matchId) {
                        socket = io(getSocketServerUrl(), { withCredentials: false });
                        socket.on('connect', () => socket.emit('watch_bench', device));
                        socket.on('bench_match_updated', poll);
                    }
                }
            } catch (failure) {
                if (!active) return;
                setStation(null);
                if (failure.response?.status === 401) {
                    localStorage.removeItem(storageKey);
                    setDevice(null);
                }
            } finally {
                inFlight = false;
                if (repeat) { repeat = false; void poll(); }
            }
        }
        void poll();
        const timer = setInterval(poll, 1500);
        return () => {
            active = false;
            clearInterval(timer);
            socket?.disconnect();
        };
    }, [device, refresh]);

    async function unlock(event) {
        event.preventDefault();
        if (busy || pin.length !== 8) return;
        setBusy(true);
        setError('');
        try {
            await api.bench('post', 'unlock', device, station, { pin });
            setRefresh(value => value + 1);
        } catch (failure) {
            setError(failure.response?.status === 429
                ? 'กรอก PIN หลายครั้งเกินไป กรุณารอสักครู่' : 'ยืนยันไม่ได้ กรุณาตรวจ PIN และชื่อทีมกับโต๊ะบันทึกคะแนน');
        } finally {
            setPin('');
            setBusy(false);
        }
    }

    const controls = <p role="status" className="px-4 pt-3 text-sm font-semibold">iPad ฝั่ง {station?.side} · {station?.teamName}</p>;
    if (station?.teamId && station.verified && !station.paused) {
        return <TeamStaffMatch key={`${station.assignment}:${station.revision}:${station.teamId}`} station={{
            ...station, benchDevice: device, controls
        }} />;
    }

    return <main className="mx-auto max-w-lg space-y-4 p-6">
        <h1 className="text-2xl font-bold">Bench iPad{station ? ` · ฝั่ง ${station.side}` : ''}</h1>
        {!device ? <p>สแกน QR ของฝั่งนี้จากโต๊ะบันทึกคะแนนเพื่อตั้งค่า iPad</p>
            : !station?.matchId ? <p role="status">รอรับแมตช์จากโต๊ะบันทึกคะแนน</p>
                : station.paused ? <p role="status">พักการใช้งานชั่วคราว</p>
                    : <form key={`${station.assignment}:${station.revision}`} onSubmit={unlock} className="space-y-3">
                        <p className="font-semibold">{station.teamName} · แมตช์ {station.matchNumber || '—'}</p>
                        <label className="block">
                            PIN ประจำทีม
                            <input className="ml-2 rounded border p-2" value={pin} type="password" inputMode="numeric"
                                autoComplete="off" maxLength={8} onChange={event => setPin(event.target.value.replace(/\D/g, '').slice(0, 8))} />
                        </label>
                        <button className="rounded bg-blue-700 px-4 py-2 font-semibold text-white disabled:opacity-50"
                            disabled={busy || pin.length !== 8}>ยืนยัน PIN</button>
                        {error && <p role="alert" className="text-red-700">{error}</p>}
                    </form>}
    </main>;
}
