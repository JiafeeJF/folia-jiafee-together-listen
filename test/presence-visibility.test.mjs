import assert from 'node:assert/strict';
import test from 'node:test';
import { memberPresenceState, renderPresenceStatus, shouldShowPresence } from '../overlay-ui.mjs';

test('presence holds its last visible state through an incomplete room snapshot and reconnect', () => {
  assert.equal(shouldShowPresence('connected', true, false), true);
  for (const state of ['connected', 'disconnected', 'reconnecting']) {
    assert.equal(shouldShowPresence(state, false, true), true);
    assert.equal(shouldShowPresence(state, false, false), false);
  }
});

test('confirmed disconnect hides presence even if the previous members are still in memory', () => {
  assert.equal(shouldShowPresence('idle', true, true), false);
  assert.equal(shouldShowPresence('connecting', false, false), false);
});

test('the member label follows room playback even when presence still says online', () => {
  const member = { status: 'idle' };
  const playing = { currentTrackId: 'song', playing: true, status: 'playing' };
  assert.equal(memberPresenceState(member, {}, true, false), 'idle');
  assert.equal(memberPresenceState(member, playing, true, true), 'switching');
  assert.equal(memberPresenceState(member, playing, true, false), 'playing');
  assert.equal(memberPresenceState(member, { ...playing, playing: false, status: 'paused' }, true, false), 'paused');
  assert.equal(memberPresenceState(member, playing, false, false), 'idle');
  assert.equal(memberPresenceState({ status: 'error' }, playing, true, false), 'error');
});

test('switch completion animates both labels without restarting on duplicate updates', () => {
  const makeLabel = (textContent) => ({
    textContent,
    animations: [],
    getAnimations() { return this.animations.filter(animation => !animation.cancelled); },
    animate(frames) { this.animations.push({ frames, cancel() { this.cancelled = true; } }); },
  });
  const label = makeLabel('正在切歌');
  const outgoing = makeLabel('');
  renderPresenceStatus(label, outgoing, '正在播放', true);
  assert.equal(label.textContent, '正在播放');
  assert.equal(outgoing.textContent, '正在切歌');
  assert.deepEqual(label.animations[0].frames.map(frame => frame.opacity), [0, 1]);
  assert.deepEqual(outgoing.animations[0].frames.map(frame => frame.opacity), [1, 0]);
  renderPresenceStatus(label, outgoing, '正在播放', true);
  assert.equal(label.getAnimations().length, 1);
  assert.equal(outgoing.getAnimations().length, 1);
  renderPresenceStatus(label, outgoing, '已暂停', false);
  assert.equal(label.textContent, '已暂停');
  assert.deepEqual(label.getAnimations(), []);
  assert.deepEqual(outgoing.getAnimations(), []);
});
