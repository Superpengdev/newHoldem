// Exercise an isolated, empty production server on the loopback interface.
// Run with: node scripts/smoke-table.mjs <port>
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';

const port = Number(process.argv[2]);
assert.ok(Number.isInteger(port) && port > 0 && port < 65536, 'Specify an isolated game server port');
const host = '127.0.0.1:' + port;
const connections = [];
const runId = crypto.randomUUID().slice(0, 5).toUpperCase();

async function connect(id, incremental = true) {
  const ws = new WebSocket('ws://' + host + '/ws' + (incremental ? '?historySync=1' : ''));
  connections.push(ws);
  const messages = [];
  ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
  ws.on('close', code => messages.push({ type: 'closed', code }));
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
  assert.match(ws.extensions, /permessage-deflate/);

  async function waitFor(type, predicate = () => true, since = 0, timeout = 5000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      for (; since < messages.length; since++) {
        const msg = messages[since];
        if (msg.type === type && predicate(msg)) return msg;
        if (msg.type === 'error' || msg.type === 'closed') {
          throw Error(id + ' waiting for ' + type + ' received ' + (msg.message ?? msg.code));
        }
      }
      await delay(25);
    }
    const last = messages.findLast(m => m.state)?.state;
    throw Error(id + ' timed out waiting for ' + type + ' at ' + last?.phase + ' / ' + last?.currentTurnPlayerId);
  }
  const send = data => ws.send(JSON.stringify(data));
  const request = (data, type = 'table_state', pred = () => true) => {
    const start = messages.length;
    send(data);
    return waitFor(type, pred, start);
  };
  const join = roomId => request({
    type: 'join_room', roomId, playerName: id, playerId: id, seatSecret: id + '-' + runId + '-smoke-seat-secret',
  });
  return { id, ws, messages, send, waitFor, request, join };
}

async function room(letter, settings) {
  const roomId = letter + runId;
  const host = await connect('host' + roomId);
  host.send({ type: 'create_room', roomId, tableName: roomId, smallBlind: 5, bigBlind: 10,
    startingChips: 1000, autoBlindUpEnabled: true, blindUpIntervalSec: 60, turnTimeoutSec: 0, ...settings });
  const first = await host.join(roomId);
  assert.equal(first.state.hostId, host.id);
  assert.equal(first.handHistorySync, undefined);
  const second = await host.request({ type: 'toggle_auto_next', enabled: false });
  assert.equal(second.handHistorySync?.mode, 'unchanged');
  return { roomId, host };
}

async function pauseAndReconnect() {
  const { roomId, host: old } = await room('P', { turnTimeoutSec: 30 });
  const { state: roster } = await old.request({ type: 'add_bot' });
  const botId = roster.players.find(p => p.isBot).id;
  const start = await old.request({ type: 'start_hand' });
  assert.equal(start.state.currentTurnPlayerId, old.id);
  const { state: frozen } = await old.request({ type: 'toggle_pause', paused: true });
  assert.equal(frozen.isPaused, true);
  assert.equal(frozen.blindUpDeadline, null);
  assert.equal(frozen.turnDeadline, null);
  assert.ok(frozen.pausedBlindUpRemainingMs > 0 && frozen.pausedTurnRemainingMs > 0);
  await old.request({ type: 'remove_bot', botId }, 'error');
  await old.request({ type: 'player_action', action: { type: 'fold' } }, 'error');
  await delay(1100);
  const prior = old.messages.length;
  const current = await connect(old.id);
  const takeover = await current.join(roomId);
  assert.equal(takeover.state.pausedBlindUpRemainingMs, frozen.pausedBlindUpRemainingMs);
  assert.equal(takeover.state.pausedTurnRemainingMs, frozen.pausedTurnRemainingMs);
  assert.equal(takeover.state.players.length, 2);
  assert.equal((await old.waitFor('removed_from_room', undefined, prior)).code, 'session_replaced');
  assert.equal((await old.waitFor('closed', undefined, prior)).code, 4001);
  const startTime = Date.now();
  const { state: running } = await current.request({ type: 'toggle_pause', paused: false });
  assert.ok(running.blindUpDeadline >= startTime + frozen.pausedBlindUpRemainingMs - 100);
  assert.ok(running.turnDeadline >= startTime + frozen.pausedTurnRemainingMs - 100);
  await current.request({ type: 'toggle_pause', paused: true });
  const other = await connect('new' + roomId);
  const joined = await other.join(roomId);
  assert.equal(joined.state.isPaused, false);
  assert.equal(joined.state.players.length, 3);
  assert.equal(joined.state.players.find(p => p.id === current.id).holeCards, null);
  await current.request({ type: 'toggle_pause', paused: true }, 'error');
  await current.request({ type: 'player_action', action: { type: 'fold' } });
  console.log('PASS replacement 4001, frozen clocks, blocked actions, resume and multiplayer unpause');
}

async function checkThrough() {
  const { roomId, host } = await room('C', { autoBlindUpEnabled: false });
  const other = await connect('next' + roomId);
  await other.join(roomId);
  await host.waitFor('table_state', m => m.state.players.length === 2);
  await host.request({ type: 'start_hand' });
  const { state } = await host.request({ type: 'player_action', action: { type: 'call' } });
  const check = street => ({ type: 'player_action', action: { type: 'check' }, expectedTurn: {
    handNumber: state.handNumber, street, step: state.analytics.currentPotTimeline.length,
  } });
  await other.waitFor('table_state', m => m.state.currentTurnPlayerId === other.id);
  const { state: flop } = await other.request(check('preflop'));
  assert.equal(flop.phase, 'flop');
  // The same player acts again. A late duplicate must not check the flop.
  const { state: stale } = await other.request(check('preflop'));
  assert.equal(stale.currentTurnPlayerId, other.id);
  for (const street of ['flop', 'turn', 'river']) {
    await other.waitFor('table_state', m => m.state.phase === street && m.state.currentTurnPlayerId === other.id);
    const { state: checked } = await other.request(check(street));
    assert.equal(checked.currentTurnPlayerId, host.id);
    await host.waitFor('table_state', m => m.state.phase === street && m.state.currentTurnPlayerId === host.id);
    const { state: next } = await host.request(check(street));
    if (street === 'river') {
      assert.equal(next.phase, 'showdown');
      assert.equal(next.analytics.handHistory[0].actions.filter(a => a.actionType === 'check').length, 7);
    }
  }
  console.log('PASS repeated checks across all streets, delayed duplicate discarded');
}

async function timeoutRemoval() {
  const { roomId, host } = await room('A', { turnTimeoutSec: 10, autoBlindUpEnabled: false });
  const idle = await connect('idle' + roomId);
  await idle.join(roomId);
  await host.waitFor('table_state', m => m.state.players.length === 2);
  const { state } = await host.request({ type: 'start_hand' });
  assert.equal(state.currentTurnPlayerId, host.id);
  assert.equal(state.blindUpDeadline, null);
  await host.request({ type: 'player_action', action: { type: 'call' } });
  await host.waitFor('table_state', m => m.state.phase === 'flop' && m.state.currentTurnPlayerId === host.id, 0, 28000);
  assert.ok(!idle.messages.some(m => m.type === 'removed_from_room'));
  await host.request({ type: 'player_action', action: { type: 'check' } });
  const removed = await idle.waitFor('removed_from_room', undefined, 0, 17000);
  assert.equal(removed.code, 'afk_timeout');
  const last = await host.waitFor('table_state', m => m.state.phase === 'showdown' && m.state.players.length === 1);
  assert.equal(last.state.players[0].id, host.id);
  console.log('PASS third consecutive 10s timeout removes only the idle player and completes the hand');
}

async function levelAndHistory() {
  const { roomId, host } = await room('L');
  const other = await connect('peer' + roomId, false);
  await other.join(roomId);
  await host.waitFor('table_state', m => m.state.players.length === 2);
  const { state } = await host.request({ type: 'start_hand' });
  assert.equal(state.turnDeadline, null);
  assert.deepEqual([state.phase, state.smallBlind, state.bigBlind, state.pot, state.blindLevel], ['preflop', 5, 10, 15, 1]);
  assert.equal(state.autoBlindUpIntervalSec, 60);
  assert.ok(state.blindUpDeadline > Date.now() + 50000);
  const expectedTurn = { handNumber: state.handNumber, street: state.phase, step: state.analytics.currentPotTimeline.length };
  const stale = await host.request({
    type: 'player_action', action: { type: 'fold' }, expectedTurn: { ...expectedTurn, step: expectedTurn.step - 1 },
  });
  assert.equal(stale.state.currentTurnPlayerId, host.id);
  assert.equal(stale.state.pot, state.pot);
  assert.equal(stale.state.analytics.currentPotTimeline.length, expectedTurn.step);
  await other.request({ type: 'update_blind_settings', smallBlind: 30, bigBlind: 60 }, 'error');
  const legacyStart = other.messages.length;
  const { state: later } = await host.waitFor('table_state', m => m.state.blindLevel >= 2, 0, 70000);
  assert.deepEqual([later.smallBlind, later.bigBlind, later.pot, later.blindLevel], [5, 10, 15, 2]);
  assert.deepEqual(later.pendingBlinds, { smallBlind: 10, bigBlind: 20 });
  assert.equal(later.blindUpDeadline, state.blindUpDeadline + 60000);
  const end = await host.request({ type: 'player_action', action: { type: 'fold' }, expectedTurn });
  // The first payload is a full snapshot. A second completed hand should only send the delta.
  assert.equal(end.handHistorySync, undefined);
  const hand = end.state.analytics.handHistory[0];
  const legacy = await other.waitFor('table_state', m => m.state.phase === 'showdown', legacyStart);
  assert.equal(legacy.handHistorySync, undefined);
  const theirHand = legacy.state.analytics.handHistory.at(-1);
  assert.deepEqual([hand.handNumber, hand.smallBlind, hand.bigBlind], [theirHand.handNumber, 5, 10]);
  assert.equal(hand.players.reduce((total,p) => total + p.netChange, 0), 0);
  for (const [record, viewer] of [[hand, host], [theirHand, other]]) {
    assert.equal(record.players.find(p => p.id === viewer.id).holeCards.length, 2);
    assert.equal(record.players.find(p => p.id !== viewer.id).holeCards, null);
  }
  const next = await host.request({ type: 'start_hand' });
  assert.equal(next.handHistorySync?.mode, 'unchanged');
  assert.deepEqual([next.state.smallBlind, next.state.bigBlind, next.state.pot, next.state.pendingBlinds], [10, 20, 30, null]);
  await host.waitFor('rooms_update', m => m.rooms.some(r => r.roomId === roomId && r.bigBlind === 20));
  await other.waitFor('table_state', m => m.state.handNumber === hand.handNumber + 1 &&
    m.state.currentTurnPlayerId === other.id, legacyStart);
  const since = host.messages.length;
  const second = await other.request({ type: 'player_action', action: { type: 'fold' } });
  assert.equal(second.state.analytics.handHistory.length, 2);
  const delta = await host.waitFor('table_state', m => m.state.phase === 'showdown', since);
  assert.equal(delta.handHistorySync?.mode, 'patch');
  assert.equal(delta.handHistorySync.records.length, 1);
  const patched = delta.handHistorySync.records[0];
  assert.equal(patched.handNumber, hand.handNumber + 1);
  assert.equal(patched.players.find(p => p.id === other.id).holeCards, null);
  assert.equal(patched.players.find(p => p.id === host.id).holeCards.length, 2);
  const cap = await host.request({ type: 'update_blind_settings', smallBlind: 5000, bigBlind: 10000 });
  assert.equal(cap.state.blindUpDeadline, null);
  const reset = await host.request({ type: 'update_blind_settings', smallBlind: 10, bigBlind: 20 });
  assert.ok(reset.state.blindUpDeadline > Date.now() + 50000);
  console.log('PASS real 60s level, next-hand blinds, lobby, cap, restart, compressed patch/legacy history privacy');
}

try {
  assert.equal((await fetch('http://' + host + '/api/health').then(r => r.json())).ok, true);
  const results = await Promise.allSettled([levelAndHistory(), pauseAndReconnect(), timeoutRemoval(), checkThrough()]);
  const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
  if (errors.length) throw new AggregateError(errors, 'Table smoke checks failed');
} finally {
  connections.forEach(ws => ws.terminate());
}
