import { PlaybackController } from './vendorPlaybackCore.mjs?v=1.5.1';
import { FoliumPlayerAdapter } from './foliumPlayerAdapter.mjs?v=1.5.1';
import { canonicalSongKey, serializeTrack } from './playback-core.mjs?v=1.5.1';
import { queueEdits } from './queue-sync.mjs?v=1.5.1';
import { TrackSelectionGate } from './track-selection-gate.mjs?v=1.5.1';

// Latest Mineradio authority controller, with Folium events converted to local intents here only.
export class PlaybackSession {
    constructor(folium, send, report, notify = () => {}) {
        this.folium = folium;
        this.room = null;
        this.pendingTrack = '';
        this.localExecution = Promise.resolve();
        this.stateIntentVersion = 0;
        this.stateIntentCount = 0;
        this.gate = new TrackSelectionGate();
        this.notify = notify;
        this.lyricsHeld = false;
        this.selectionGuard = null;
        this.pairKey = '';
        this.pendingInitial = false;
        this.failedTransition = null;
        this.adapter = new FoliumPlayerAdapter(folium, () => this.room, ref => this.gate.permit(ref), () => !!this.selectionGuard);
        this.core = new PlaybackController({ adapter: this.adapter, send, onError: (error, authority) => {
            if (!this.cancelFailedTransition(authority) || !this.failedTransition?.hostFailure) report(error);
        },
            hasPendingLocalIntent: () => this.stateIntentCount > 0 || !!this.pendingTrack,
            onState: () => { this.releaseLyricsIfReady(); this.notify(); } });
        this.send = send;
        this.timer = null;
    }
    accept(event, connected, clientId) {
        if (this.room && event.state?.serverId === this.room.serverId
            && event.state?.sessionEpoch === this.room.sessionEpoch
            && event.state.version < this.room.version) return Promise.resolve();
        this.room = event.state;
        if (this.failedTransition && (this.room?.sessionEpoch !== this.failedTransition.epoch
            || this.room?.serverId !== this.failedTransition.serverId
            || this.room?.transition?.id !== this.failedTransition.id)) this.failedTransition = null;
        const members = this.room?.members || [];
        const paired = connected && new Set(members.map(member => member.senderId)).size === 2;
        this.gate.setPaired(paired);
        this.gate.observe(this.room);
        this.core.setConnection(paired, clientId);
        if (paired && !this.timer) this.timer = setInterval(() => this.core.correctProgress(this.room), 1000);
        if (!paired) {
            this.failedTransition = null;
            this.stopSelectionGuard();
            this.adapter.abortPreparationAudio();
            clearInterval(this.timer); this.timer = null;
            return Promise.resolve();
        }
        const pairKey = `${this.room.serverId}:${this.room.sessionEpoch}`;
        let seed = null;
        if (this.pairKey !== pairKey) {
            this.pairKey = pairKey;
            if (!this.room.currentTrackId && (event.action === 'SESSION_RESET' || this.room.lastAction === 'SESSION_RESET')) {
                const actual = this.folium.playback.getState();
                const track = serializeTrack(actual.song, actual.duration);
                if (track?.name) seed = track;
            }
            this.adapter.pairTrackId = seed?.trackId;
        }
        if (this.pendingTrack && this.room.transition
            && (this.pendingInitial || this.room.currentTrackId === this.pendingTrack)) {
            if (this.pendingInitial && this.room.currentTrackId !== this.pendingTrack) this.stopSelectionGuard();
            this.pendingTrack = '';
            this.pendingInitial = false;
        }
        if (this.room.transition?.phase === 'go'
            && this.selectionGuard?.trackId === this.room.currentTrackId) this.stopSelectionGuard();
        if (this.pendingTrack || this.failedTransition) return Promise.resolve();
        const applied = this.core.acceptAuthority(event).then(result => {
            if (result?.applied && event.action === 'QUEUE_REPLACE_IDLE'
                && event.state.version === this.room?.version && this.core.connected) {
                this.folium.ui.toast('一起听替换了播放列表', { type: 'info' });
            }
            return result;
        });
        if (seed) return Promise.all([applied, this.core.request('QUEUE_ADD', { track: seed, pairSeedEpoch: this.room.sessionEpoch })])
            .then(([result]) => result);
        return applied;
    }
    cancelFailedTransition(authority, hostFailure = false) {
        const transition = authority?.transition;
        if (!this.core.connected || !['preparing', 'go'].includes(transition?.phase)
            || authority.serverId !== this.room?.serverId || authority.sessionEpoch !== this.room?.sessionEpoch
            || transition.id !== this.room?.transition?.id) return false;
        if (this.failedTransition?.id === transition.id) return true;
        const failure = { id: transition.id, epoch: authority.sessionEpoch, serverId: authority.serverId, hostFailure };
        this.failedTransition = failure;
        this.pendingTrack = '';
        this.pendingInitial = false;
        this.stopSelectionGuard();
        this.adapter.cancelPendingWait();
        this.adapter.abortPreparationAudio();
        this.core.feedback('PAUSE', { transitionId: transition.id, trackId: transition.targetTrackId })
            .catch(error => {
                if (this.failedTransition === failure) this.failedTransition = null;
                this.folium.log.warn('[Together] transition cancellation failed', error);
            });
        return true;
    }
    playbackFailed(event) {
        if (!this.core.connected) return;
        const trackId = canonicalSongKey(event?.song);
        if (!trackId || event.phase === 'restore') return;
        const transition = this.room?.transition;
        const preparing = trackId === transition?.targetTrackId && this.isSwitching();
        const selecting = trackId === this.selectionGuard?.trackId || trackId === this.pendingTrack;
        if (!preparing && !selecting && trackId !== this.room?.currentTrackId) return;
        if (preparing && this.failedTransition?.id === transition.id) return;
        if (preparing) this.cancelFailedTransition(this.room, true);
        else if (selecting) {
            this.pendingTrack = '';
            this.stopSelectionGuard();
            this.adapter.abortPreparationAudio();
        }
        const reasons = { auth: '音源未登录', restricted: '歌曲受限', 'taken-down': '歌曲已下架', network: '音源网络请求失败' };
        this.folium.ui.toast(`无法播放：${reasons[event.reason] || '音源或媒体加载失败'}`, { type: 'error' });
        return this.send('PRESENCE', { status: 'error' }, 'system');
    }
    song(song, resumeCurrent = false) {
        this.localExecution = this.localExecution.then(async () => {
            const track = serializeTrack(song);
            if (!this.core.connected || !track || this.pendingTrack === track.trackId) return;
            const initial = !this.room.currentTrackId;
            if (initial && !resumeCurrent && this.selectionGuard?.trackId !== track.trackId) return;
            if (resumeCurrent && !initial) return;
            if (canonicalSongKey(this.folium.playback.getState().song) !== track.trackId || this.room?.currentTrackId === track.trackId) return;
            this.pendingTrack = track.trackId;
            this.pendingInitial = initial;
            this.notify();
            const clientId = this.core.clientId;
            this.core.setConnection(false);
            this.core.setConnection(true, clientId);
            if (this.adapter.readState().playing) this.adapter.pause();
            try {
                if (initial) {
                    await this.core.dispatchLocal('NEXT', { targetTrackId: track.trackId, playing: true,
                        initialEpoch: this.room.sessionEpoch, initialTrack: track });
                    return;
                }
                if (!this.room.queue.some(item => item.trackId === track.trackId)) {
                    await this.core.request('QUEUE_ADD', { track, index: this.room.queue.length });
                }
                await this.core.dispatchLocal('NEXT', { targetTrackId: track.trackId, playing: true });
            } catch (error) {
                this.pendingTrack = '';
                this.pendingInitial = false;
                this.stopSelectionGuard();
                this.adapter.abortPreparationAudio();
                this.notify();
                throw error;
            }
        });
        const result = this.localExecution;
        this.localExecution = result.catch(() => {});
        return result;
    }
    canPublish() {
        return this.core.connected && !this.core.executing && !this.pendingTrack
            && this.adapter.readState().trackId === this.room?.currentTrackId
            && this.room?.currentTrackId && !['preparing', 'awaiting-end'].includes(this.room.transition?.phase);
    }
    isWaitingForFirstTrack() {
        return this.core.connected && !this.room?.currentTrackId && !this.isSwitching();
    }
    isSwitching() {
        if (!this.core.connected) return false;
        const transition = this.room?.transition;
        if (this.selectionGuard || this.pendingTrack || (transition && transition.phase !== 'go')) return true;
        return !!(transition && transition.phase === 'go'
            && (this.core.machine.state.trackId !== this.room.currentTrackId
                || this.core.machine.state.status !== (this.room.playing ? 'playing' : 'paused')));
    }
    transformLyrics(event) {
        if (!this.isSwitching()) return;
        const trackId = canonicalSongKey(event.song);
        if (!trackId || (trackId !== this.room?.currentTrackId && trackId !== this.pendingTrack
            && trackId !== this.selectionGuard?.trackId)) return;
        event.lines = [];
        this.lyricsHeld = true;
    }
    releaseLyricsIfReady() {
        if (!this.lyricsHeld || !this.core.connected || this.isSwitching()) return;
        this.refreshHeldLyrics();
    }
    refreshHeldLyrics() {
        if (!this.lyricsHeld) return;
        this.lyricsHeld = false;
        try { this.folium.lyrics?.refresh(); }
        catch (error) { this.folium.log.warn('[Together] lyric refresh failed', error); }
    }
    beforePlay(event) {
        if (this.gate.allow(event.song, this.isSwitching())) {
            const trackId = canonicalSongKey(event.song);
            if (this.core.connected && trackId && trackId !== this.room?.currentTrackId)
                this.startSelectionGuard(trackId);
            return;
        }
        event.cancel();
        const now = Date.now();
        if (!this.lastLockNoticeAt || now - this.lastLockNoticeAt > 1800) {
            this.lastLockNoticeAt = now;
            this.folium.ui.toast('正在切歌，请稍后再选歌曲', { type: 'info' });
        }
    }
    startSelectionGuard(trackId) {
        this.stopSelectionGuard();
        this.adapter.holdPreparationAudio();
        const guard = { trackId, interval: null, timeout: null };
        guard.interval = setInterval(() => {
            if (!this.core.connected) { this.stopSelectionGuard(); return; }
            try {
                const actual = this.adapter.readState();
                if (actual.trackId === trackId && actual.playing) this.adapter.pause();
            } catch (error) {
                this.stopSelectionGuard();
                this.adapter.abortPreparationAudio();
                this.folium.log.warn('[Together] selection pause guard failed', error);
            }
        }, 40);
        guard.timeout = setTimeout(() => {
            this.stopSelectionGuard();
            this.adapter.abortPreparationAudio();
        }, 15000);
        this.selectionGuard = guard;
        this.notify();
    }
    stopSelectionGuard() {
        if (!this.selectionGuard) return;
        clearInterval(this.selectionGuard.interval);
        clearTimeout(this.selectionGuard.timeout);
        this.selectionGuard = null;
        this.releaseLyricsIfReady();
        this.notify();
    }
    async state(value) {
        const intent = ++this.stateIntentVersion;
        const epoch = this.core.connectionEpoch;
        const actual = this.folium.playback.getState();
        const transition = this.room?.transition;
        const applied = this.core.machine.state;
        if (this.core.connected && value === 'playing' && actual.state === 'playing'
            && this.room?.playing && transition?.phase === 'go' && this.core.startedTransitionId === transition.id
            && applied.status === 'buffering' && applied.trackId === canonicalSongKey(actual.song)
            && applied.trackId === this.room.currentTrackId) {
            this.core.machine.transition({ status: 'playing', position: actual.position }, 'host');
        }
        if (this.core.connected && !this.room?.currentTrackId && value === 'playing' && actual.state === 'playing') {
            const trackId = canonicalSongKey(actual.song);
            const picked = trackId && this.selectionGuard?.trackId === trackId;
            const resumed = trackId && this.core.appliedSessionKey === this.pairKey
                && !this.selectionGuard && !this.pendingTrack
                && ((this.adapter.pairTrackId === trackId && this.room.lastAction !== 'PAUSE')
                    || (!this.core.executing && this.room.queue.some(track => track.trackId === trackId)));
            if (picked || resumed) {
                if (resumed) this.startSelectionGuard(trackId);
                this.adapter.pause();
                return this.song(actual.song, resumed);
            }
            this.adapter.pause();
            return;
        }
        if (!this.core.connected || this.pendingTrack || !this.room?.currentTrackId
            || ['preparing', 'awaiting-end'].includes(this.room.transition?.phase)
            || value !== actual.state || canonicalSongKey(actual.song) !== this.room.currentTrackId) return;
        if ((value === 'playing') === this.room.playing || value === 'stopped') return;
        // Folium notifications can arrive while an unrelated authority task is awaiting the host.
        // Keep the intent, then recheck it; never drop it solely because the controller is busy.
        this.stateIntentCount++;
        try {
            await this.core.whenIdle();
            const current = this.folium.playback.getState();
            if (intent !== this.stateIntentVersion || epoch !== this.core.connectionEpoch
                || !this.canPublish() || current.state !== value
                || canonicalSongKey(current.song) !== canonicalSongKey(actual.song)
                || (value === 'playing') === this.room.playing) return;
            return await this.core.dispatchLocal(value === 'playing' ? 'PLAY' : 'PAUSE',
                { trackId: this.room.currentTrackId, position: current.position });
        } finally { this.stateIntentCount--; }
    }
    seek(position) {
        if (!this.canPublish()) return;
        const own = this.adapter.lastSeek;
        if (own && own.until > Date.now() && Math.abs(own.position - position) < 0.2) { this.adapter.lastSeek = null; return; }
        if (this.adapter.readState().trackId !== this.room.currentTrackId) return;
        return this.core.dispatchLocal('SEEK', { trackId: this.room.currentTrackId, position });
    }
    async queueChanged(event) {
        const changed = await this.adapter.queue.queueChanged(event);
        if (!changed || !this.core.connected) return;
        const snapshot = this.folium.playback.getQueue({ offset: 0, limit: 200 });
        if (snapshot.kind === 'stage' || snapshot.version !== event.version) return;
        const local = snapshot.items.map(item => serializeTrack(item.song)).filter(Boolean);
        if (this.isWaitingForFirstTrack()) {
            if (this.core.executing) return;
            const previousTrackId = this.adapter.readState().trackId;
            const countPrevious = queue => queue.filter(track => track.trackId === previousTrackId).length;
            let extra = Math.max(0, countPrevious(local) - countPrevious(this.room.queue));
            const queue = local.filter(track => {
                if (track.trackId !== previousTrackId || !extra) return true;
                extra--;
                return false;
            });
            if (queueEdits(this.room.queue, queue).length) return this.core.request('QUEUE_REPLACE_IDLE', { queue });
            if (queue.length !== local.length) return this.adapter.replace(this.room);
            return;
        }
        if (!this.canPublish()) return;
        const edits = queueEdits(this.room.queue, local);
        for (const edit of edits) await this.core.request(edit.type, edit.payload);
    }
    disconnect(final = false) {
        this.failedTransition = null;
        this.stateIntentVersion++;
        this.stopSelectionGuard();
        this.adapter.abortPreparationAudio();
        this.gate.setPaired(false);
        this.core.setConnection(false);
        this.refreshHeldLyrics();
        this.adapter.cancelPendingWait();
        this.pendingTrack = '';
        this.pendingInitial = false;
        clearInterval(this.timer); this.timer = null;
        if (final) {
            this.core.resetSessionIdentity(); this.room = null;
            this.pairKey = ''; this.adapter.pairTrackId = null;
        }
    }
    dispose() { this.disconnect(true); this.adapter.dispose(); }
}
