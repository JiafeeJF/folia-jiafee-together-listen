import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlaybackSession } from '../playbackSession.mjs';
import { getLocalUserProfile } from '../accountSync.mjs';
import { FoliaTogetherBridge } from '../client.mjs';
import { createRequire } from 'node:module';
const { AuthoritativeRoom } = createRequire(import.meta.url)('../lib/authoritative-room.cjs');

// The previous bridge assertions are preserved in the pre-rebuild backup.
// These tests exercise the replacement at the protocol/host behavior boundary.
function fixture() {
    let state = { song: { source: 'netease', id: 'old', ref: 'old' }, position: 34, state: 'playing', duration: 100 };
    let items = [{ index: 0, song: state.song }], version = 1;
    const calls = [];
    const host = {
        getState: () => ({ ...state }),
        getQueue: () => ({ items, length: items.length, version: String(version), kind: 'queue', currentIndex: 0 }),
        pause: () => { calls.push('pause'); state.state = 'paused'; },
        play: () => { calls.push('play'); state.state = 'playing'; },
        // Official Folia seekMainAudio resumes a paused deck and cancels a pending pause.
        seek: position => { calls.push(['seek', position]); state.position = position; state.state = 'playing'; },
        getLoopMode: () => 'all', setLoopMode() {},
        replaceQueue: async songs => {
            items = songs.map((song, index) => ({ index, song })); version++;
            return { status: 'replaced', version: String(version), length: items.length };
        },
        playQueueItem: async index => { state.song = items[index].song; state.state = 'playing'; return true; }
    };
    const errors = [];
    const notices = [];
    const folium = { playback: host, omni: { resolveSongs: async keys => keys.map(key => ({ status: 'found', song: { ...key, ref: key.id } })) },
        log: { warn() {} }, ui: { toast: message => notices.push(message) } };
    const sent = [];
    const session = new PlaybackSession(folium, (...args) => { sent.push(args); }, error => errors.push(error));
    return { session, folium, calls, sent, errors, notices, select: song => { state.song = song; state.state = 'playing'; items = [{ index: 0, song }]; version++; } };
}
const room = (extra = {}) => ({ serverId: 'test', sessionEpoch: 2, version: 1, members: [{ senderId: 'a' }, { senderId: 'b' }],
    queue: [], currentIndex: -1, currentTrackId: '', playing: false, position: 0, mode: 'loop', lastAction: 'SESSION_RESET', ...extra });

test('solo room never takes control; legacy pairing clears the queue and pauses once', async t => {
    const f = fixture(); t.after(() => f.session.dispose());
    await f.session.accept({ state: room({ members: [{ senderId: 'a' }] }) }, true, 'a');
    assert.equal(f.calls.length, 0);
    await f.session.accept({ state: room() }, true, 'a');
    assert.equal(f.folium.playback.getState().state, 'paused');
    assert.equal(f.folium.playback.getQueue().length, 0);
    const count = f.calls.length;
    await f.session.accept({ state: room(), metadataOnly: true }, true, 'a');
    assert.equal(f.calls.length, count);
});
test('empty paired queue events do not resurrect the old song', async t => {
    const f = fixture(); t.after(() => f.session.dispose());
    await f.session.accept({ state: room() }, true, 'a');
    await f.session.queueChanged({ version: 'external', byThisMod: false });
    assert.equal(f.sent.length, 0);
});
test('idle queue edits sync without starting playback or echoing a mod write', async t => {
    const sender = fixture(), receiver = fixture();
    t.after(() => { sender.session.dispose(); receiver.session.dispose(); });
    const song = { source: 'netease', id: 'new', ref: 'new', title: 'New' };
    await sender.session.accept({ state: room({ members: [{ senderId: 'a' }] }) }, true, 'a');
    await sender.folium.playback.replaceQueue([song]);
    await sender.session.queueChanged({ version: sender.folium.playback.getQueue().version });
    assert.deepEqual(sender.sent, []);
    await sender.session.accept({ state: room() }, true, 'a');
    await receiver.session.accept({ state: room() }, true, 'b');
    await sender.folium.playback.replaceQueue([song]);
    await sender.session.queueChanged({ version: sender.folium.playback.getQueue().version });
    assert.deepEqual(sender.sent.map(item => item[0]), ['QUEUE_REPLACE_IDLE']);
    const { queue } = sender.sent[0][1];
    const action = 'QUEUE_REPLACE_IDLE';
    const change = { action, state: room({ version: 2, queue, lastAction: action }) };
    await Promise.all([sender.session.accept(change, true, 'a'), receiver.session.accept(change, true, 'b')]);
    assert.deepEqual(receiver.folium.playback.getQueue().items.map(item => item.song.id), [song.id]);
    for (const client of [sender, receiver]) {
        assert.equal(client.session.isWaitingForFirstTrack(), true);
        assert.equal(client.folium.playback.getState().state, 'paused');
        assert.deepEqual(client.notices, ['一起听替换了播放列表']);
        assert.deepEqual(client.errors, []);
    }
    await receiver.session.queueChanged({ version: receiver.folium.playback.getQueue().version, byThisMod: true });
    assert.deepEqual(receiver.sent, []);
    sender.session.beforePlay({ song, cancel: () => assert.fail('the first queued song should be selectable') });
    sender.select(song);
    await sender.session.song(song);
    assert.deepEqual(sender.sent.map(item => item[0]), ['QUEUE_REPLACE_IDLE', 'NEXT']);
});
test('the receiving host clears a replacement but not an idle queue addition', async t => {
    const f = fixture();
    t.after(() => f.session.dispose());
    await f.session.accept({ state: room() }, true, 'b');
    const replaceQueue = f.folium.playback.replaceQueue;
    const writes = [];
    f.folium.playback.replaceQueue = (songs, options) => {
        writes.push(songs.map(item => item.id));
        return replaceQueue(songs, options);
    };
    const action = 'QUEUE_REPLACE_IDLE';
    const update = (version, ids) => f.session.accept({ action, state: room({ version, lastAction: action,
        queue: ids.map(id => ({ trackId: `netease:${id}`, provider: 'netease', providerId: id, name: id })) }) }, true, 'b');
    await update(2, ['original']);
    await update(3, ['original', 'added']);
    assert.deepEqual(writes, [['original'], ['original', 'added']]);
    await update(4, ['replacement', 'replacement']);
    assert.deepEqual(writes.slice(2), [[], ['replacement', 'replacement']]);
    assert.deepEqual(f.notices.slice(-2), ['正在替换一起听播放列表…', '一起听替换了播放列表']);
    assert.equal(f.session.isWaitingForFirstTrack(), true);
    assert.equal(f.folium.playback.getState().state, 'paused');
    assert.deepEqual(f.errors, []);
});
test('the host cannot carry its previous song into a first-track queue replacement', async t => {
    const f = fixture();
    t.after(() => f.session.dispose());
    await f.session.accept({ state: room() }, true, 'a');
    const old = { ...f.folium.playback.getState().song, title: 'Old' };
    const next = { source: 'netease', id: 'next', ref: 'next', title: 'Next' };
    const edit = async songs => {
        await f.folium.playback.replaceQueue(songs);
        await f.session.queueChanged({ version: f.folium.playback.getQueue().version });
    };
    await edit([old]);
    assert.deepEqual(f.sent, []);
    assert.equal(f.folium.playback.getQueue().length, 0);
    await edit([old, next, next]);
    const [[action, { queue }]] = f.sent;
    assert.equal(action, 'QUEUE_REPLACE_IDLE');
    assert.deepEqual(queue.map(track => track.trackId), ['netease:next', 'netease:next']);
    await f.session.accept({ action, state: room({ version: 2, queue, lastAction: action }) }, true, 'a');
    assert.deepEqual(f.folium.playback.getQueue().items.map(item => item.song.id), ['next', 'next']);
    assert.equal(f.session.isWaitingForFirstTrack(), true);
    assert.equal(f.folium.playback.getState().state, 'paused');
    assert.deepEqual(f.errors, []);
});
test('a native queue edit can add the previous song after the host has cleared the current track', async t => {
    const f = fixture();
    t.after(() => f.session.dispose());
    const getState = f.folium.playback.getState;
    let cleared = false;
    f.folium.playback.clearCurrent = () => { cleared = true; return true; };
    f.folium.playback.getState = () => cleared ? { song: null, state: 'stopped', position: 0 } : getState();
    await f.session.accept({ state: room() }, true, 'a');
    const old = { source: 'netease', id: 'old', ref: 'old', title: 'Old' };
    await f.folium.playback.replaceQueue([old]);
    await f.session.queueChanged({ version: f.folium.playback.getQueue().version, byThisMod: false });
    const [[action, { queue }]] = f.sent;
    assert.equal(action, 'QUEUE_REPLACE_IDLE');
    assert.deepEqual(queue.map(track => track.trackId), ['netease:old']);
    assert.equal(f.folium.playback.getState().state, 'stopped');
});
test('an old song already queued by the peer is kept without its automatic duplicate', async t => {
    const f = fixture();
    t.after(() => f.session.dispose());
    await f.session.accept({ state: room() }, true, 'a');
    const getState = f.folium.playback.getState;
    f.folium.playback.getState = () => ({ ...getState(), song: { ...getState().song, title: 'Old' } });
    const old = f.folium.playback.getState().song;
    const next = { source: 'netease', id: 'next', ref: 'next', title: 'Next' };
    const action = 'QUEUE_REPLACE_IDLE';
    const queue = [{ trackId: 'netease:old', provider: 'netease', providerId: 'old', name: 'Old' }];
    await f.session.accept({ action, state: room({ version: 2, queue, lastAction: action }) }, true, 'a');
    assert.equal(f.sent.length, 0);
    await f.folium.playback.replaceQueue([old, old, next]);
    await f.session.queueChanged({ version: f.folium.playback.getQueue().version });
    assert.deepEqual(f.sent[0][1].queue.map(track => track.trackId), ['netease:old', 'netease:next']);
    assert.equal(f.folium.playback.getState().state, 'paused');
});
test('explicit first selection requests a single atomic start at zero', async t => {
    const f = fixture(); t.after(() => f.session.dispose());
    await f.session.accept({ state: room() }, true, 'a');
    const song = { source: 'netease', id: 'new', ref: 'new', title: 'New' };
    f.session.beforePlay({ song, cancel: () => assert.fail('the first selection should be allowed') });
    f.select(song);
    await Promise.all([f.session.song(song), f.session.song(song)]);
    assert.deepEqual(f.sent.map(item => item[0]), ['NEXT']);
    assert.equal(f.sent[0][1].initialEpoch, 2);
    assert.equal(f.sent[0][1].initialTrack.trackId, 'netease:new');
    assert.equal(f.sent[0][1].playing, true);
    assert.equal(f.folium.playback.getState().state, 'paused');
    const authority = new AuthoritativeRoom({ serverId: 'test', name: 'Test' });
    authority.setMembers([{ senderId: 'a' }, { senderId: 'b' }]);
    authority.resetForNewPair();
    const [type, payload, , operationId] = f.sent[0];
    assert.equal(authority.apply({ type, payload, operationId, senderId: 'a' }).changed, true);
    assert.deepEqual(authority.state.queue.map(track => track.trackId), ['netease:new']);
    assert.equal(authority.state.position, 0);
    assert.equal(authority.state.playing, false);
    assert.equal(authority.state.transition.phase, 'preparing');
});
test('new pairing queues both current songs without playback, and native resume starts the clicked side at zero', async t => {
    for (const guestId of ['old', 'guest']) {
        const host = fixture(), guest = fixture();
        t.after(() => { host.session.dispose(); guest.session.dispose(); });
        const clients = { a: host, b: guest };
        for (const [senderId, client] of Object.entries(clients)) {
            const id = senderId === 'a' ? 'old' : guestId;
            client.select({ source: 'netease', id, ref: id, title: id });
            client.folium.playback.clearCurrent = () => assert.fail('keep the native current song available for Play');
        }
        const authority = new AuthoritativeRoom({ serverId: 'test', name: 'Test' });
        authority.setMembers([{ senderId: 'a' }, { senderId: 'b' }]);
        const accept = (action, operationId) => Promise.all(Object.entries(clients).map(([senderId, client]) =>
            client.session.accept({ action, operationId, state: authority.snapshot() }, true, senderId)));
        const apply = (type, payload, senderId, operationId) => authority.apply({ type, payload, senderId, operationId,
            stateVersion: authority.state.version });
        authority.resetForNewPair();
        await accept('SESSION_RESET', 'pair');
        await accept('SESSION_RESET', 'pair');
        for (const [senderId, client] of Object.entries(clients)) {
            assert.deepEqual(client.sent.map(item => item[0]), ['QUEUE_ADD']);
            assert.deepEqual(client.calls, ['pause']);
            assert.deepEqual(client.notices, []);
            const operationId = `seed-${senderId}`;
            const [action, payload] = client.sent.shift();
            assert.equal(apply(action, payload, senderId, operationId).changed, senderId === 'a' || guestId !== 'old');
            await accept(action, operationId);
        }
        const expected = [...new Set(['old', guestId])];
        assert.equal(authority.state.currentTrackId, '');
        assert.equal(authority.state.playing, false);
        for (const client of Object.values(clients)) {
            assert.deepEqual(client.folium.playback.getQueue().items.map(item => item.song.id), expected);
            assert.equal(client.folium.playback.getState().state, 'paused');
        }
        guest.folium.playback.play();
        await guest.session.state('playing');
        assert.equal(guest.folium.playback.getState().state, 'paused');
        const [action, payload, , operationId] = guest.sent.shift();
        assert.equal(action, 'NEXT');
        assert.equal(payload.targetTrackId, `netease:${guestId}`);
        assert.equal(apply(action, payload, 'b', operationId).changed, true);
        assert.equal(authority.state.position, 0);
        assert.equal(authority.state.playing, false);
        assert.equal(apply(action, { ...payload, targetTrackId: 'netease:old' }, 'a', 'competing-start').changed, false);
        await accept(action, operationId);
        for (const [senderId, client] of Object.entries(clients)) {
            assert.equal(client.folium.playback.getState().position, 0);
            assert.equal(client.folium.playback.getState().state, 'paused');
            const [ready, data] = client.sent.shift();
            assert.equal(ready, 'READY');
            assert.equal(apply(ready, data, senderId, `ready-${senderId}`).go, senderId === 'b');
        }
        await accept('GO', 'ready-b');
        for (const client of Object.values(clients)) {
            assert.equal(client.folium.playback.getState().song.id, guestId);
            assert.equal(client.folium.playback.getState().state, 'playing');
            assert.ok(client.folium.playback.getState().position < 0.2);
            assert.deepEqual(client.errors, []);
        }
    }
});
test('two replacement sessions reach GO only after both prepare; stale authority cannot rewind', async t => {
    const a = fixture(), b = fixture(); t.after(() => { a.session.dispose(); b.session.dispose(); });
    const authority = new AuthoritativeRoom({ serverId: 'test', name: 'Test' });
    authority.setMembers([{ senderId: 'a' }, { senderId: 'b' }]);
    authority.resetForNewPair();
    await Promise.all([a.session.accept({ state: authority.snapshot() }, true, 'a'), b.session.accept({ state: authority.snapshot() }, true, 'b')]);
    const track = { trackId: 'netease:new', provider: 'netease', providerId: 'new', name: 'New' };
    const apply = (type, payload, senderId, operationId) => authority.apply({ type, payload, senderId, operationId, stateVersion: authority.state.version });
    apply('RESYNC', { snapshot: { queue: [track], currentIndex: 0, playing: false, position: 0 } }, 'a', 'seed');
    apply('NEXT', { targetTrackId: track.trackId, playing: true }, 'a', 'next');
    const preparing = authority.snapshot();
    await a.session.accept({ state: preparing, operationId: 'next' }, true, 'a');
    assert.equal(a.sent[0][0], 'READY');
    assert.equal(a.folium.playback.getState().position, 0);
    apply('READY', a.sent[0][1], 'a', 'ready-a');
    assert.equal(authority.state.playing, false);
    await b.session.accept({ state: preparing, operationId: 'next' }, true, 'b');
    apply('READY', b.sent[0][1], 'b', 'ready-b');
    assert.equal(authority.state.playing, true);
    const go = authority.snapshot();
    await Promise.all([a.session.accept({ state: go, operationId: 'ready-b' }, true, 'a'), b.session.accept({ state: go, operationId: 'ready-b' }, true, 'b')]);
    assert.equal(a.folium.playback.getState().state, 'playing');
    assert.equal(b.folium.playback.getState().state, 'playing');
    await a.session.accept({ state: preparing }, true, 'a');
    assert.equal(a.session.room.version, go.version);
    assert.equal(a.folium.playback.getState().state, 'playing');
    assert.deepEqual(a.errors, []); assert.deepEqual(b.errors, []);
});
test('disconnect cancels correction timer and pending intent', async t => {
    const f = fixture(); t.after(() => f.session.dispose());
    await f.session.accept({ state: room() }, true, 'a');
    assert.ok(f.session.timer);
    f.session.disconnect(true);
    assert.equal(f.session.timer, null);
    assert.equal(f.session.core.connected, false);
});

test('resume during authority work is retained and never corrected back to paused position', async t => {
    const f = fixture(); t.after(() => f.session.dispose());
    await f.session.accept({ state: room() }, true, 'a');
    const paused = room({ version: 2, lastAction: 'PAUSE', currentTrackId: 'netease:old', currentIndex: 0,
        queue: [{ trackId: 'netease:old', provider: 'netease', providerId: 'old' }], position: 34 });
    await f.session.accept({ state: paused }, true, 'a');
    f.folium.playback.seek(34);
    f.folium.playback.play();
    let finish;
    f.session.core.executing = true;
    f.session.core.execution = new Promise(resolve => { finish = () => { f.session.core.executing = false; resolve(); }; });
    const intent = f.session.state('playing');
    finish();
    await intent;
    assert.equal(f.sent.filter(item => item[0] === 'PLAY').length, 1);
    assert.equal(f.sent.find(item => item[0] === 'PLAY')[1].position, 34);
    const seeks = f.calls.filter(item => Array.isArray(item) && item[0] === 'seek').length;
    f.session.core.correctProgress({ ...paused, position: 0 });
    assert.equal(f.calls.filter(item => Array.isArray(item) && item[0] === 'seek').length, seeks);
    assert.equal(f.folium.playback.getState().position, 34);
    const play = f.sent.find(item => item[0] === 'PLAY');
    await f.session.accept({ state: { ...paused, version: 3, lastAction: 'PLAY', playing: true,
        serverTimestamp: Date.now() }, operationId: play[3], acceptedSenderId: 'a' }, true, 'a');
    assert.equal(f.session.core.pendingPredictions.size, 0);
    assert.equal(f.folium.playback.getState().position, 34);
    assert.equal(f.calls.filter(item => Array.isArray(item) && item[0] === 'seek').length, seeks);
});

test('a queued resume is cancelled by a later pause or disconnection', async t => {
    const f = fixture(); t.after(() => f.session.dispose());
    await f.session.accept({ state: room() }, true, 'a');
    const paused = room({ version: 2, lastAction: 'PAUSE', currentTrackId: 'netease:old', currentIndex: 0,
        queue: [{ trackId: 'netease:old', provider: 'netease', providerId: 'old' }], position: 34 });
    await f.session.accept({ state: paused }, true, 'a');
    let finish;
    f.session.core.execution = new Promise(resolve => { finish = resolve; });
    f.folium.playback.play();
    const play = f.session.state('playing');
    f.folium.playback.pause();
    await f.session.state('paused');
    finish(); await play;
    assert.equal(f.sent.length, 0);
    f.session.core.execution = new Promise(resolve => { finish = resolve; });
    f.folium.playback.play();
    const disconnectedPlay = f.session.state('playing');
    f.session.disconnect(true);
    finish(); await disconnectedPlay;
    assert.equal(f.sent.length, 0);
});

test('progress correction cannot seek a locally resumed player against paused authority', async t => {
    const f = fixture(); t.after(() => f.session.dispose());
    f.session.core.setConnection(true, 'a');
    f.session.core.machine.transition({ status: 'playing', trackId: 'netease:old', version: 1 });
    f.session.core.correctProgress(room({ currentTrackId: 'netease:old', position: 0, playing: false }));
    assert.equal(f.folium.playback.getState().position, 34);
    assert.equal(f.calls.length, 0);
});
test('account priority, logout fallback, avatar safety and no installation key disclosure', () => {
    const accounts = {
        netease: { status: 'signed-in', user: { nickname: 'N', avatarUrl: 'https://example.com/n.jpg' }, accountKey: 'private' },
        qq: { status: 'signed-in', user: { nickname: 'Q', avatarUrl: 'javascript:bad' } }
    };
    const api = { account: { getState: id => accounts[id] } };
    assert.deepEqual(getLocalUserProfile(api), { name: 'N', avatar: 'https://example.com/n.jpg' });
    accounts.netease.status = 'signed-out';
    assert.deepEqual(getLocalUserProfile(api), { name: 'Q', avatar: 'default:signal' });
    accounts.qq.status = 'signed-out';
    assert.equal(getLocalUserProfile(api).name, '未登录用户');
});
test('room closed displays a friendly disconnect notice instead of the protocol error', t => {
    const f = fixture();
    const toasts = [];
    f.folium.ui.toast = (...args) => toasts.push(args);
    f.folium.rpc = { call: async () => {} };
    const bridge = new FoliaTogetherBridge(f.folium);
    t.after(() => { bridge.dispose(); f.session.dispose(); });
    bridge.handleMainEvent({ kind: 'error', code: 'ROOM_CLOSED' });
    assert.deepEqual(toasts, [['房主断开连接，房间自动退出', { type: 'info' }]]);
});

test('track-specific playback failure cancels one preparing transition without auto-skipping', async t => {
    const f = fixture();
    const toasts = [];
    f.folium.ui.toast = (...args) => toasts.push(args);
    t.after(() => f.session.dispose());
    const target = { source: 'netease', id: 'bad', ref: 'bad' };
    const state = room({ currentTrackId: 'netease:bad', transition: { id: 'prepare-bad', phase: 'preparing', targetTrackId: 'netease:bad' } });
    f.session.room = state;
    f.session.core.setConnection(true, 'a');
    await f.session.playbackFailed({ song: { source: 'netease', id: 'stale' }, reason: 'network', phase: 'play' });
    assert.equal(f.sent.length, 0);
    await f.session.playbackFailed({ song: target, reason: 'auth', phase: 'mid-playback', willAutoSkip: true });
    await f.session.playbackFailed({ song: target, reason: 'auth', phase: 'mid-playback', willAutoSkip: true });
    assert.deepEqual(f.sent.map(entry => entry[0]), ['PAUSE', 'PRESENCE']);
    assert.deepEqual(f.sent[0][1], { transitionId: 'prepare-bad', trackId: 'netease:bad' });
    assert.match(toasts[0][0], /音源未登录/);
});

test('profile refresh publishes changed account presentation without a second login', async () => {
    const calls = [];
    const f = fixture();
    f.folium.account = { getState: id => id === 'netease' ? { status: 'signed-in', user: { nickname: 'New', avatarUrl: 'https://example.com/a' } } : null };
    f.folium.rpc = { call: async (...args) => { calls.push(args); return args[1]; } };
    const bridge = new FoliaTogetherBridge(f.folium);
    bridge.status.connectionState = 'connected';
    await bridge.refreshProfile(); await bridge.refreshProfile();
    assert.equal(calls.filter(item => item[0] === 'saveProfile').length, 1);
    assert.equal(calls.filter(item => item[0] === 'sendOperation').length, 1);
    bridge.dispose(); f.session.dispose();
});
