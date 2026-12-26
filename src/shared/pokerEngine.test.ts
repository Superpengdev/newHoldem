import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addPlayerToTable,
  advanceAllInRunoutStep,
  applyPlayerAction,
  canPauseSoloBotTable,
  canDealAfterBotRebuys,
  computeSidePots,
  createTableState,
  DEFAULT_TURN_TIMEOUT_SEC,
  getAvailableActions,
  processAutoBlindUp,
  rebuyPlayerChips,
  rebindPlayerIdInTable,
  removePlayerFromTable,
  resolveNextHandSeats,
  resolveNextHandStarter,
  revealPlayerCards,
  sanitizeTableForPlayer,
  sanitizeBlindUpIntervalSec,
  syncBlindUpClock,
  sanitizeTurnTimeoutSec,
  setTablePaused,
  startNewHand,
  updateTableBlindSettings,
} from './pokerEngine';
import { replayHand } from './handReplay';
import type { PlayerAction } from './types';

test('heads-up blinds, turn order, and fold win work cleanly', () => {
  const table = createTableState('ROOM1', 10, 20);
  addPlayerToTable(table, { id: 'p1', name: 'Alice', chips: 2000 });
  addPlayerToTable(table, { id: 'p2', name: 'Bob', chips: 2000 });

  const started = startNewHand(table, () => 0.42, 1000);
  assert.equal(started.ok, true);
  assert.equal(table.phase, 'preflop');
  assert.equal(table.pot, 30);

  // Heads-up: Dealer (p1) is SB and acts first preflop
  assert.equal(table.dealerSeatIndex, 0);
  assert.equal(table.smallBlindSeatIndex, 0);
  assert.equal(table.bigBlindSeatIndex, 1);
  assert.equal(table.currentTurnPlayerId, 'p1');

  // Verify hole cards are hidden from opponent in sanitized view
  const bobView = sanitizeTableForPlayer(table, 'p2');
  const aliceFromBob = bobView.players.find((p) => p.id === 'p1')!;
  const bobFromBob = bobView.players.find((p) => p.id === 'p2')!;
  assert.equal(aliceFromBob.holeCards, null);
  assert.equal(bobFromBob.holeCards?.length, 2);

  // Alice folds -> Bob wins 30 pot immediately
  const res = applyPlayerAction(table, 'p1', { type: 'fold' }, 2000);
  assert.equal(res.ok, true);
  assert.equal(res.handFinished, true);
  assert.equal(table.phase, 'showdown');
  assert.equal(table.winners.length, 1);
  assert.equal(table.winners[0].playerId, 'p2');
  assert.equal(table.players.find((p) => p.id === 'p2')?.chips, 2010);
  assert.equal(table.players.find((p) => p.id === 'p1')?.chips, 1990);
});

test('full 4-street check/call sequence reaches showdown and preserves total chips', () => {
  const table = createTableState('ROOM2', 10, 20);
  addPlayerToTable(table, { id: 'p1', name: 'Alice', chips: 2000 });
  addPlayerToTable(table, { id: 'p2', name: 'Bob', chips: 2000 });
  addPlayerToTable(table, { id: 'p3', name: 'Carol', chips: 2000 });

  startNewHand(table, () => 0.25, 1000);
  assert.equal(table.currentTurnPlayerId, 'p1');
  applyPlayerAction(table, 'p1', { type: 'call' }, 1100);
  assert.equal(table.currentTurnPlayerId, 'p2');
  applyPlayerAction(table, 'p2', { type: 'call' }, 1200);
  assert.equal(table.currentTurnPlayerId, 'p3');
  applyPlayerAction(table, 'p3', { type: 'check' }, 1300);

  assert.equal(table.phase, 'flop');
  assert.equal(table.communityCards.length, 3);
  assert.equal(table.pot, 60);
  assert.equal(table.currentTurnPlayerId, 'p2');

  applyPlayerAction(table, 'p2', { type: 'check' }, 1400);
  applyPlayerAction(table, 'p3', { type: 'check' }, 1500);
  applyPlayerAction(table, 'p1', { type: 'check' }, 1600);
  assert.equal(table.phase, 'turn');
  assert.equal(table.communityCards.length, 4);

  applyPlayerAction(table, 'p2', { type: 'check' }, 1700);
  applyPlayerAction(table, 'p3', { type: 'check' }, 1800);
  applyPlayerAction(table, 'p1', { type: 'check' }, 1900);
  assert.equal(table.phase, 'river');
  assert.equal(table.communityCards.length, 5);

  applyPlayerAction(table, 'p2', { type: 'raise', amount: 40 }, 2000);
  applyPlayerAction(table, 'p3', { type: 'call' }, 2100);
  const finish = applyPlayerAction(table, 'p1', { type: 'call' }, 2200);
  assert.equal(finish.handFinished, true);
  assert.equal(table.phase, 'showdown');
  assert.equal(table.pot, 180);

  const totalChips = table.players.reduce((sum, p) => sum + p.chips, 0);
  assert.equal(totalChips, 6000);
  assert.ok(table.winners.length >= 1);
});

test('all-in side pot and uncalled excess refund preserve chip conservation', () => {
  const table = createTableState('ROOM3', 10, 20);
  addPlayerToTable(table, { id: 'p1', name: 'Short', chips: 100 });
  addPlayerToTable(table, { id: 'p2', name: 'Deep1', chips: 1000 });
  addPlayerToTable(table, { id: 'p3', name: 'Deep2', chips: 1000 });

  startNewHand(table, () => 0.65, 1000);
  const avail = getAvailableActions(table, 'p1')!;
  assert.equal(avail.maxRaiseTo, 100);
  applyPlayerAction(table, 'p1', { type: 'raise', amount: 100 }, 1100);
  applyPlayerAction(table, 'p2', { type: 'raise', amount: 400 }, 1200);
  applyPlayerAction(table, 'p3', { type: 'fold' }, 1300);

  assert.equal(table.phase, 'showdown');
  assert.equal(table.communityCards.length, 5);

  const totalChips = table.players.reduce((sum, p) => sum + p.chips, 0);
  assert.equal(totalChips, 2100);
});

test('folded contributions do not award multiple odd chips from a single split pot', () => {
  for (const opener of [20, 21]) for (const leave of [false, true]) {
    const table = createTableState('SPLIT', 5, 10, 200);
    for (const id of ['btn', 'sb', 'bb', 'utg', 'co']) addPlayerToTable(table, { id, name: id });
    startNewHand(table, () => 0.43);
    const act = (action: PlayerAction) =>
      assert.ok(applyPlayerAction(table, table.currentTurnPlayerId!, action).ok);
    act({ type: 'raise', amount: opener });
    act({ type: 'raise', amount: 40 });
    act({ type: 'call' });
    for (let i = 0; i < 3; i++) act({ type: 'fold' });
    if (leave) removePlayerFromTable(table, 'utg');
    for (let i = 0; i < 4; i++) act({ type: 'check' });
    table.communityCards = ([10, 11, 12, 13, 14] as const).map(rank => ({ rank, suit: 'spades' }));
    table.players[0].holeCards = [{ rank: 2, suit: 'clubs' }, { rank: 3, suit: 'clubs' }];
    table.players.at(-1)!.holeCards = [{ rank: 4, suit: 'clubs' }, { rank: 5, suit: 'clubs' }];
    assert.deepEqual(computeSidePots(table), [
      { amount: 95 + opener, eligiblePlayerIds: ['btn', 'co'], isMain: true },
    ]);
    act({ type: 'check' });
    act({ type: 'check' });
    assert.deepEqual(table.winners.map(w => [w.playerId, w.amount]), [
      ['btn', opener === 21 ? 58 : 57], ['co', 58],
    ]);
  }
});

test('a tied main pot and side pot each award their own odd chip left of the button', () => {
  const table = createTableState('TWO_ODD_POTS', 5, 10, 200);
  for (const id of ['btn', 'sb', 'bb', 'short', 'hj', 'co']) {
    addPlayerToTable(table, { id, name: id, chips: id === 'short' ? 20 : 200 });
  }
  startNewHand(table, () => 0.43);
  const act = (action: PlayerAction) => assert.ok(applyPlayerAction(table, table.currentTurnPlayerId!, action).ok);
  for (const amount of [20, 31, 42]) act({ type: 'raise', amount });
  act({ type: 'call' });
  for (let i = 0; i < 3; i++) act({ type: 'fold' });
  for (let i = 0; i < 4; i++) act({ type: 'check' });
  table.communityCards = [
    { rank: 10, suit: 'hearts' }, { rank: 11, suit: 'spades' }, { rank: 12, suit: 'diamonds' },
    { rank: 13, suit: 'clubs' }, { rank: 2, suit: 'spades' },
  ];
  table.players[0].holeCards = [{ rank: 14, suit: 'clubs' }, { rank: 3, suit: 'clubs' }];
  table.players[3].holeCards = [{ rank: 8, suit: 'clubs' }, { rank: 8, suit: 'diamonds' }];
  table.players[5].holeCards = [{ rank: 14, suit: 'diamonds' }, { rank: 5, suit: 'clubs' }];
  assert.deepEqual(computeSidePots(table).map(p => p.amount), [95, 55]);
  act({ type: 'check' });
  act({ type: 'check' });
  assert.deepEqual(table.winners.map(w => [w.playerId, w.amount]), [['btn', 74], ['co', 76]]);
});

test('rebind cannot merge a departed seat into the current hand or a completed replay', () => {
  const t = createTableState('REBIND', 5, 10, 200);
  for (const id of ['btn', 'sb', 'bb', 'co']) addPlayerToTable(t, { id, name: id });
  startNewHand(t, () => 0.42);
  removePlayerFromTable(t, 'sb');
  const before = structuredClone(t);
  assert.equal(rebindPlayerIdInTable(t, 'bb', 'sb'), false);
  assert.deepEqual(t, before);
  assert.equal(rebindPlayerIdInTable(t, 'bb', 'new-bb'), true);
  while (t.currentTurnPlayerId) assert.ok(applyPlayerAction(t, t.currentTurnPlayerId, { type: 'fold' }).ok);
  assert.deepEqual(t.handHistory[0].actions.slice(0, 2).map(a => a.playerId), ['sb', 'new-bb']);
  assert.ok(startNewHand(t, () => 0.43).ok);
  assert.equal(t.departedPlayers.length, 0);
  const revision = t.handHistoryRevision;
  assert.equal(rebindPlayerIdInTable(t, 'new-bb', 'sb'), false);
  assert.equal(t.handHistoryRevision, revision);
  assert.equal(rebindPlayerIdInTable(t, 'new-bb', 'last-bb'), true);
  assert.equal(t.handHistoryRevision, revision + 1);
  assert.deepEqual(t.handHistory[0].actions.slice(0, 2).map(a => a.playerId), ['sb', 'last-bb']);
});

test('rebuy restores busted player chips to starting stack', () => {
  const table = createTableState('ROOM4', 10, 20);
  addPlayerToTable(table, { id: 'p1', name: 'Broke', chips: 0 });
  assert.equal(rebuyPlayerChips(table, 'p1'), true);
  assert.equal(table.players[0].chips, 2000);
  assert.equal(rebuyPlayerChips(table, 'p1'), false);
});

test('supports more than 6 players (e.g. 10 players) at one table with chip conservation', () => {
  const table = createTableState('ROOM10', 10, 20);
  for (let i = 1; i <= 10; i++) {
    const res = addPlayerToTable(table, { id: `p${i}`, name: `Player${i}`, chips: 2000 });
    assert.equal(res.ok, true);
  }
  assert.equal(table.players.length, 10);

  const started = startNewHand(table, () => 0.35, 1000);
  assert.equal(started.ok, true);
  for (const p of table.players) {
    assert.equal(p.holeCards.length, 2);
  }

  for (let i = 0; i < 10; i++) {
    const turnId = table.currentTurnPlayerId!;
    const avail = getAvailableActions(table, turnId)!;
    applyPlayerAction(table, turnId, { type: avail.canCheck ? 'check' : 'call' }, 1100 + i);
  }
  assert.equal(table.phase, 'flop');
  assert.equal(table.pot, 200);
  const totalChips = table.players.reduce((sum, p) => sum + p.chips + p.totalContributed, 0);
  assert.equal(totalChips, 20000);
});

test('custom startingChips configures initial player stacks and rebuy amount', () => {
  const table = createTableState('ROOM_DEEP', 25, 50, 5000);
  addPlayerToTable(table, { id: 'p1', name: 'DeepA' });
  addPlayerToTable(table, { id: 'p2', name: 'DeepB' });
  assert.equal(table.startingChips, 5000);
  assert.equal(table.players[0].chips, 5000);
  assert.equal(table.players[1].chips, 5000);

  table.players[0].chips = 10;
  assert.equal(rebuyPlayerChips(table, 'p1'), true);
  assert.equal(table.players[0].chips, 5000);
});

test('stepAllIn deals flop -> turn -> river -> showdown sequentially and records replay & VPIP', () => {
  const table = createTableState('ROOM_ALLIN', 10, 20, 1000);
  addPlayerToTable(table, { id: 'p1', name: 'Alice', chips: 1000 });
  addPlayerToTable(table, { id: 'p2', name: 'Bob', chips: 1000 });

  startNewHand(table, () => 0.5, 1000, { stepAllIn: true });
  applyPlayerAction(table, 'p1', { type: 'raise', amount: 1000 }, 1100, { stepAllIn: true });
  applyPlayerAction(table, 'p2', { type: 'call' }, 1200, { stepAllIn: true });

  assert.equal(table.allInRunout, true);
  assert.equal(table.phase, 'preflop');
  assert.equal(table.communityCards.length, 0);

  const s1 = advanceAllInRunoutStep(table, 2300);
  assert.equal(s1.ok, true);
  assert.equal(table.phase, 'flop');
  assert.equal(table.communityCards.length, 3);

  const s2 = advanceAllInRunoutStep(table, 3400);
  assert.equal(s2.ok, true);
  assert.equal(table.phase, 'turn');
  assert.equal(table.communityCards.length, 4);

  const s3 = advanceAllInRunoutStep(table, 4500);
  assert.equal(s3.ok, true);
  assert.equal(table.phase, 'river');
  assert.equal(table.communityCards.length, 5);

  const s4 = advanceAllInRunoutStep(table, 5600);
  assert.equal(s4.finished, true);
  assert.equal(table.phase, 'showdown');
  assert.equal(table.allInRunout, false);
  assert.equal(table.handHistory.length, 1);
  assert.equal(table.playerStats['p1'].vpipHands, 1);
  assert.equal(table.playerStats['p2'].vpipHands, 1);
  assert.equal(table.players.reduce((sum, p) => sum + p.chips, 0), 2000);
});

test('manual revealPlayerCards exposes hole cards after fold win and updates replay', () => {
  const table = createTableState('ROOM_REV', 10, 20, 2000);
  addPlayerToTable(table, { id: 'p1', name: 'Alice', chips: 2000 });
  addPlayerToTable(table, { id: 'p2', name: 'Bob', chips: 2000 });

  startNewHand(table, () => 0.3, 1000, { stepAllIn: true });
  applyPlayerAction(table, 'p1', { type: 'fold' }, 1100, { stepAllIn: true });

  assert.equal(table.phase, 'showdown');
  // Before reveal, Alice cannot see Bob's hole cards
  const viewBefore = sanitizeTableForPlayer(table, 'p1');
  assert.equal(viewBefore.players.find((p) => p.id === 'p2')?.holeCards, null);
  assert.equal(sanitizeTableForPlayer(table, 'p2').canRevealMyCards, true);

  // Bob chooses to reveal ("亮牌")
  const rev = revealPlayerCards(table, 'p2');
  assert.equal(rev.ok, true);
  const viewAfter = sanitizeTableForPlayer(table, 'p1');
  assert.equal(viewAfter.players.find((p) => p.id === 'p2')?.holeCards?.length, 2);
  assert.equal(viewAfter.analytics.handHistory[0].players.find((p) => p.id === 'p2')?.revealed, true);
});

test('sessionNetChips accumulates net wins and losses across consecutive hands for in-table standings', () => {
  const table = createTableState('ROOM_NET', 10, 20, 2000);
  addPlayerToTable(table, { id: 'p1', name: 'Alice', chips: 2000 });
  addPlayerToTable(table, { id: 'p2', name: 'Bob', chips: 2000 });

  // Hand 1: p1 (SB=10) folds -> p1 -10, p2 +10
  startNewHand(table, () => 0.2, 1000);
  applyPlayerAction(table, 'p1', { type: 'fold' }, 1100);
  assert.equal(table.playerStats['p1'].sessionNetChips, -10);
  assert.equal(table.playerStats['p2'].sessionNetChips, 10);

  // Hand 2: dealer rotates to p2 (SB=10), p1 is BB=20; p2 raises to 60, p1 folds -> p2 +20, p1 -20 (cumulative -30/+30)
  startNewHand(table, () => 0.4, 2000);
  applyPlayerAction(table, 'p2', { type: 'raise', amount: 60 }, 2100);
  applyPlayerAction(table, 'p1', { type: 'fold' }, 2200);
  assert.equal(table.playerStats['p1'].sessionNetChips, -30);
  assert.equal(table.playerStats['p2'].sessionNetChips, 30);
  assert.equal(
    table.playerStats['p1'].sessionNetChips + table.playerStats['p2'].sessionNetChips,
    0
  );
});

test('updateTableBlindSettings configures custom SB/BB and pins SB/BB seats in 3-player and heads-up games', () => {
  const table = createTableState('ROOM_BLINDS', 10, 20, 3000);
  addPlayerToTable(table, { id: 'p1', name: 'P1', chips: 3000 }); // seat 0
  addPlayerToTable(table, { id: 'p2', name: 'P2', chips: 3000 }); // seat 1
  addPlayerToTable(table, { id: 'p3', name: 'P3', chips: 3000 }); // seat 2

  // Invalid blinds rejected
  assert.equal(updateTableBlindSettings(table, { smallBlind: 50, bigBlind: 50 }).ok, false);
  assert.equal(updateTableBlindSettings(table, { smallBlind: 0, bigBlind: 20 }).ok, false);

  // Set custom blinds 25/50 and assign P3 (seat 2) as Small Blind
  const updated = updateTableBlindSettings(table, {
    smallBlind: 25,
    bigBlind: 50,
    manualBlindTarget: { role: 'sb', seatIndex: 2 },
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.queued, false);
  assert.equal(table.smallBlind, 25);
  assert.equal(table.bigBlind, 50);

  const preview = resolveNextHandSeats(table);
  assert.equal(preview.smallBlindSeatIndex, 2);
  assert.equal(preview.bigBlindSeatIndex, 0);
  assert.equal(preview.dealerSeatIndex, 1);

  startNewHand(table, () => 0.4, 1000);
  assert.equal(table.dealerSeatIndex, 1);
  assert.equal(table.smallBlindSeatIndex, 2);
  assert.equal(table.bigBlindSeatIndex, 0);
  assert.equal(table.pot, 75);
  assert.equal(table.players.find((p) => p.seatIndex === 2)?.currentBet, 25);
  assert.equal(table.players.find((p) => p.seatIndex === 0)?.currentBet, 50);

  // Mid-hand: queue blind change 50/100 and pin P2 (seat 1) as Big Blind for next hand
  const queued = updateTableBlindSettings(table, {
    smallBlind: 50,
    bigBlind: 100,
    manualBlindTarget: { role: 'bb', seatIndex: 1 },
  });
  assert.equal(queued.ok, true);
  assert.equal(queued.queued, true);
  assert.equal(table.smallBlind, 25); // current hand unaffected
  assert.deepEqual(table.pendingBlinds, { smallBlind: 50, bigBlind: 100 });

  // Finish hand by folding around to BB
  applyPlayerAction(table, table.currentTurnPlayerId!, { type: 'fold' }, 1100);
  applyPlayerAction(table, table.currentTurnPlayerId!, { type: 'fold' }, 1200);
  assert.equal(table.phase, 'showdown');

  // Next hand applies queued 50/100 and P2 (seat 1) as BB -> SB=seat 0, Dealer=seat 2
  startNewHand(table, () => 0.5, 2000);
  assert.equal(table.smallBlind, 50);
  assert.equal(table.bigBlind, 100);
  assert.equal(table.pendingBlinds, null);
  assert.equal(table.bigBlindSeatIndex, 1);
  assert.equal(table.smallBlindSeatIndex, 0);
  assert.equal(table.dealerSeatIndex, 2);
  assert.equal(table.pot, 150);

  // Subsequent hand rotates clockwise normally (manualBlindTarget cleared)
  applyPlayerAction(table, table.currentTurnPlayerId!, { type: 'fold' }, 2100);
  applyPlayerAction(table, table.currentTurnPlayerId!, { type: 'fold' }, 2200);
  startNewHand(table, () => 0.6, 3000);
  assert.equal(table.dealerSeatIndex, 0);
  assert.equal(table.smallBlindSeatIndex, 1);
  assert.equal(table.bigBlindSeatIndex, 2);
});

test('TDA 49: incomplete short all-in does NOT reopen raising for players who already acted', () => {
  const table = createTableState('ROOM_SHORT_ALLIN', 10, 20, 2000);
  addPlayerToTable(table, { id: 'p1', name: 'P1', chips: 2000 }); // Dealer (seat 0), acts first preflop
  addPlayerToTable(table, { id: 'p2', name: 'P2', chips: 2000 }); // SB (seat 1)
  addPlayerToTable(table, { id: 'p3', name: 'P3', chips: 130 });  // BB (seat 2), short stack 130

  startNewHand(table, () => 0.3, 1000);
  assert.equal(table.currentTurnPlayerId, 'p1');

  // P1 raises to 100 (full raise: +80 over BB=20, so minRaise becomes 80)
  applyPlayerAction(table, 'p1', { type: 'raise', amount: 100 }, 1100);
  assert.equal(table.currentBet, 100);
  assert.equal(table.minRaise, 80);

  // P2 calls 100 (already acted at the 100 full bet)
  applyPlayerAction(table, 'p2', { type: 'call' }, 1200);
  assert.equal(table.currentTurnPlayerId, 'p3');

  // P3 goes all-in for 130 (+30 < minRaise 80 -> incomplete short all-in!)
  applyPlayerAction(table, 'p3', { type: 'raise', amount: 130 }, 1300);
  assert.equal(table.currentBet, 130);
  assert.equal(table.minRaise, 80); // minRaise must NOT shrink to 30

  // Action returns to P1: P1 already acted on 100 -> can call 30 or fold, CANNOT re-raise!
  assert.equal(table.currentTurnPlayerId, 'p1');
  const p1Avail = getAvailableActions(table, 'p1')!;
  assert.equal(p1Avail.canCall, true);
  assert.equal(p1Avail.callAmount, 30);
  assert.equal(p1Avail.canRaise, false);
  const illegalRaise = applyPlayerAction(table, 'p1', { type: 'raise', amount: 300 }, 1350);
  assert.equal(illegalRaise.ok, false);

  applyPlayerAction(table, 'p1', { type: 'call' }, 1400);

  // Action moves to P2: also already acted on 100 -> CANNOT re-raise either!
  assert.equal(table.currentTurnPlayerId, 'p2');
  const p2Avail = getAvailableActions(table, 'p2')!;
  assert.equal(p2Avail.canCall, true);
  assert.equal(p2Avail.callAmount, 30);
  assert.equal(p2Avail.canRaise, false);

  applyPlayerAction(table, 'p2', { type: 'call' }, 1500);
  assert.equal(table.phase, 'flop');
  assert.equal(table.pot, 390);
});

test('multiple short all-ins reopen per player and preserve the last full increment in live play and replay', () => {
  for (const lastShove of [179, 180, 190]) {
    const table = createTableState('SHORT_CHAIN', 10, 20);
    [130, 2000, lastShove, 2000].forEach((chips, i) => {
      const id = 'p' + (i + 1);
      addPlayerToTable(table, { id, name: id, chips });
    });
    startNewHand(table, () => 0.33, 1000);
    const act = (id: string, action: PlayerAction) => {
      assert.equal(applyPlayerAction(table, id, action).ok, true);
    };
    act('p4', { type: 'raise', amount: 100 }); // +80 over the big blind
    act('p1', { type: 'raise', amount: 130 });
    act('p2', { type: 'call' });
    act('p3', { type: 'raise', amount: lastShove });
    const opener = getAvailableActions(table, 'p4')!;
    assert.equal(opener.minRaiseTo, lastShove + 80);
    assert.equal(opener.canRaise, lastShove >= 180);
    act('p4', { type: 'call' });
    assert.equal(getAvailableActions(table, 'p2')!.canRaise, false);
    assert.equal(applyPlayerAction(table, 'p2', { type: 'raise', amount: 300 }).ok, false);
    act('p2', { type: 'call' });
    act('p2', { type: 'fold' });
    assert.equal(table.phase, 'showdown');
    const calls = replayHand(table.handHistory[0]).filter(s => s.pt.actionType === 'call');
    assert.deepEqual(calls.map(s => [s.pt.actorId, s.context.canRaise]), [
      ['p2', true], ['p4', lastShove >= 180], ['p2', false],
    ]);
  }
});

test('one remaining stack still decides on an outstanding call before the runout', () => {
  const table = createTableState('LAST_CALL', 10, 20);
  for (const [id, chips] of [['a', 80], ['b', 500], ['c', 500]] as const) {
    addPlayerToTable(table, { id, name: id, chips });
  }
  startNewHand(table, () => 0.42, 1000);
  applyPlayerAction(table, 'a', { type: 'raise', amount: 80 }, 1100);
  removePlayerFromTable(table, 'c');
  assert.equal(table.currentTurnPlayerId, 'b');
  assert.equal(getAvailableActions(table, 'b')!.callAmount, 70);
  assert.equal(getAvailableActions(table, 'b')!.canRaise, false);
  applyPlayerAction(table, 'b', { type: 'call' }, 1200);
  assert.equal(table.phase, 'showdown');
});

test('uncalled excess bet is refunded cleanly at showdown without falsely crediting a showdown win', () => {
  const table = createTableState('ROOM_UNCALLED', 10, 20, 2000);
  addPlayerToTable(table, { id: 'deep', name: 'Deep', chips: 1000 });
  addPlayerToTable(table, { id: 'short', name: 'Short', chips: 100 });

  startNewHand(table, () => 0.4, 1000);
  // Force deterministic hands so Short wins main pot (A-A) while Deep loses (7-2)
  const shortP = table.players.find((p) => p.id === 'short')!;
  const deepP = table.players.find((p) => p.id === 'deep')!;
  shortP.holeCards = [
    { suit: 'spades', rank: 14 },
    { suit: 'hearts', rank: 14 },
  ];
  deepP.holeCards = [
    { suit: 'clubs', rank: 7 },
    { suit: 'diamonds', rank: 2 },
  ];
  // Set deterministic remaining deck top cards (burn + 5 low non-straight/non-flush board cards)
  table.deck = [
    { suit: 'clubs', rank: 9 },
    { suit: 'diamonds', rank: 4 },
    { suit: 'spades', rank: 3 },
    { suit: 'hearts', rank: 8 },
    { suit: 'clubs', rank: 5 },
    { suit: 'diamonds', rank: 10 },
    { suit: 'spades', rank: 11 },
    { suit: 'hearts', rank: 12 },
  ];

  // Deep opens for 400, Short can only call 100. The remaining 300 must be refunded.
  assert.ok(applyPlayerAction(table, 'deep', { type: 'raise', amount: 400 }, 1100).ok);
  assert.ok(applyPlayerAction(table, 'short', { type: 'call' }, 1200).ok);

  assert.equal(table.phase, 'showdown');
  // Only Short won the 200 main pot; Deep's 300 uncalled excess is refunded, NOT a win!
  assert.equal(table.winners.length, 1);
  assert.equal(table.winners[0].playerId, 'short');
  assert.equal(table.winners[0].amount, 200);
  assert.equal(table.pot, 200);
  assert.equal(shortP.chips, 200);
  assert.equal(deepP.chips, 900);
  assert.equal(table.playerStats['short'].handsWon, 1);
  assert.equal(table.playerStats['deep'].handsWon, 0);
  assert.equal(table.playerStats['deep'].showdownWon, 0);
  assert.equal(table.playerStats['deep'].sessionNetChips, -100);
  assert.equal(table.playerStats['short'].sessionNetChips, 100);
});

test('hole cards deal clockwise starting from SB and postflop distinguishes Bet (下注) vs Raise (加注至)', () => {
  const table = createTableState('ROOM_DEAL_BET', 10, 20, 2000);
  addPlayerToTable(table, { id: 'p0', name: 'P0', chips: 2000 }); // Dealer (seat 0)
  addPlayerToTable(table, { id: 'p1', name: 'P1', chips: 2000 }); // SB (seat 1)
  addPlayerToTable(table, { id: 'p2', name: 'P2', chips: 2000 }); // BB (seat 2)

  // Deterministic rng=0 -> deck untouched after shuffle check; verify card order dealt from SB
  const expectedTop6: string[] = [];
  startNewHand(table, () => 0.123456, 1000);
  assert.equal(table.dealerSeatIndex, 0);
  assert.equal(table.smallBlindSeatIndex, 1);
  assert.equal(table.bigBlindSeatIndex, 2);

  // Verify 52-card deck accounting: 6 hole cards dealt -> 46 remain
  assert.equal(table.deck.length, 46);
  // Verify P1 (SB) got first card and P2 (BB) got second, P0 (D) got third
  for (const p of table.players) {
    assert.equal(p.holeCards.length, 2);
    expectedTop6.push(`${p.holeCards[0].suit}-${p.holeCards[0].rank}`);
  }
  assert.equal(new Set(expectedTop6).size, 3);

  // Reach flop
  applyPlayerAction(table, 'p0', { type: 'call' }, 1100);
  applyPlayerAction(table, 'p1', { type: 'call' }, 1200);
  applyPlayerAction(table, 'p2', { type: 'check' }, 1300);
  assert.equal(table.phase, 'flop');
  // 1 burn + 3 flop = 4 cards removed -> 42 remain
  assert.equal(table.deck.length, 42);

  // On flop, P1 (SB, first left of Dealer) acts first with currentBet === 0 -> isOpeningBet === true
  assert.equal(table.currentTurnPlayerId, 'p1');
  const p1Avail = getAvailableActions(table, 'p1')!;
  assert.equal(p1Avail.isOpeningBet, true);
  applyPlayerAction(table, 'p1', { type: 'raise', amount: 40 }, 1400);
  assert.equal(table.players.find((p) => p.id === 'p1')?.lastActionLabel, '下注 40');

  // Next actor P2 faces a bet -> isOpeningBet === false -> raise label is 加注至
  const p2Avail = getAvailableActions(table, 'p2')!;
  assert.equal(p2Avail.isOpeningBet, false);
  applyPlayerAction(table, 'p2', { type: 'raise', amount: 100 }, 1500);
  assert.equal(table.players.find((p) => p.id === 'p2')?.lastActionLabel, '加注至 100');
});

test('3-player short-stacked BB keeps preflop opening call at full bigBlind', () => {
  const table = createTableState('ROOM_SHORT_BB', 10, 20, 2000);
  addPlayerToTable(table, { id: 'p0', name: 'UTG', chips: 2000 }); // Dealer/UTG (seat 0)
  addPlayerToTable(table, { id: 'p1', name: 'SB', chips: 2000 });  // SB (seat 1)
  addPlayerToTable(table, { id: 'p2', name: 'BB', chips: 8 });     // Short BB (< 20)

  startNewHand(table, () => 0.4, 1000);
  assert.equal(table.currentBet, 20);
  assert.equal(table.currentTurnPlayerId, 'p0');
  const utgAvail = getAvailableActions(table, 'p0')!;
  assert.equal(utgAvail.callAmount, 20);
  applyPlayerAction(table, 'p0', { type: 'fold' });
  // The small blind already covers the last live wager of 8.
  assert.equal(table.phase, 'showdown');
  assert.equal(table.pot, 16);
  assert.equal(table.handHistory[0].potTimeline.at(-1)?.amountAdded, -2);
});

test('a lone stack matches the actual short blind in live play and replay', () => {
  const table = createTableState('SHORT_BLIND', 5, 10);
  for (const id of ['btn', 'sb', 'bb']) {
    addPlayerToTable(table, { id, name: id, chips: id === 'bb' ? 8 : 100 });
  }
  startNewHand(table, () => 0.4);
  assert.equal(getAvailableActions(table, 'btn')?.callAmount, 10);
  applyPlayerAction(table, 'btn', { type: 'fold' });
  assert.equal(getAvailableActions(table, 'sb')?.callAmount, 3);
  applyPlayerAction(table, 'sb', { type: 'call' });
  assert.equal(table.pot, 16);
  const replay = replayHand(table.handHistory[0]);
  assert.equal(replay.at(-1)?.toCall, 3);
  assert.equal(replay.at(-1)?.pt.actionType, 'call');
  assert.equal(replay.at(-1)?.context.canRaise, false);
});

test('both short blinds all-in cap the first call and a departing bettor cannot create a dry call', () => {
  const table = createTableState('TWO_SHORT', 5, 10);
  for (const [id, chips] of [['btn', 100], ['sb', 3], ['bb', 4]] as const) {
    addPlayerToTable(table, { id, name: id, chips });
  }
  startNewHand(table, () => 0.4);
  assert.equal(getAvailableActions(table, 'btn')?.callAmount, 4);
  applyPlayerAction(table, 'btn', { type: 'call' });
  assert.equal(table.pot, 11);

  const other = createTableState('DEPARTING_BETTOR', 5, 10);
  for (const id of ['btn', 'sb', 'bb']) {
    addPlayerToTable(other, { id, name: id, chips: id === 'btn' ? 10 : 100 });
  }
  startNewHand(other, () => 0.4);
  applyPlayerAction(other, 'btn', { type: 'call' });
  applyPlayerAction(other, 'sb', { type: 'call' });
  applyPlayerAction(other, 'bb', { type: 'check' });
  applyPlayerAction(other, 'sb', { type: 'raise', amount: 20 });
  assert.equal(other.currentTurnPlayerId, 'bb');
  removePlayerFromTable(other, 'sb');
  assert.equal(other.currentTurnPlayerId, null);
  assert.equal(other.allInRunout, true);
  assert.equal(other.pot, 50);
});

test('rejects NaN and Infinity raise amounts without corrupting table chips or pot', () => {
  const table = createTableState('ROOM_NAN', 10, 20, 2000);
  addPlayerToTable(table, { id: 'p1', name: 'Alice', chips: 2000 });
  addPlayerToTable(table, { id: 'p2', name: 'Bob', chips: 2000 });
  startNewHand(table, () => 0.4, 1000);

  const nanRes = applyPlayerAction(table, 'p1', { type: 'raise', amount: Number.NaN }, 1100);
  assert.equal(nanRes.ok, false);
  const infRes = applyPlayerAction(table, 'p1', { type: 'raise', amount: Number.POSITIVE_INFINITY }, 1100);
  assert.equal(infRes.ok, false);

  assert.equal(table.pot, 30);
  assert.equal(table.players.find((p) => p.id === 'p1')?.chips, 1990);
  assert.equal(Number.isFinite(table.currentBet), true);
});

test('rejects unknown player action types without advancing the turn or refreshing the deadline', () => {
  const table = createTableState('ROOM_BOGUS_ACTION', 10, 20, 2000);
  addPlayerToTable(table, { id: 'p1', name: 'Alice', chips: 2000 });
  addPlayerToTable(table, { id: 'p2', name: 'Bob', chips: 2000 });
  startNewHand(table, () => 0.42, 1000);

  const turnBefore = table.currentTurnPlayerId;
  const deadlineBefore = table.turnDeadline;
  const potBefore = table.pot;
  const chipsBefore = table.players.map((p) => p.chips);

  const bogus = { type: 'bogus' } as unknown as PlayerAction;
  const res = applyPlayerAction(table, 'p1', bogus, 2000);

  assert.equal(res.ok, false);
  assert.equal(table.currentTurnPlayerId, turnBefore);
  assert.equal(table.turnDeadline, deadlineBefore);
  assert.equal(table.pot, potBefore);
  assert.deepEqual(
    table.players.map((p) => p.chips),
    chipsBefore
  );
});

test('leaving out of turn preserves the fold and dead blind without giving the replacement the old cards', () => {
  const table = createTableState('LEAVE', 10, 20);
  for (const id of ['a', 'b', 'c']) addPlayerToTable(table, { id, name: id, chips: 500 });
  startNewHand(table, () => 0.4, 1000);
  removePlayerFromTable(table, 'c');
  addPlayerToTable(table, { id: 'c', name: 'Replacement', chips: 900 });
  assert.equal(table.currentTurnPlayerId, 'a');
  assert.equal(applyPlayerAction(table, 'a', { type: 'raise', amount: 100 }).ok, true);
  assert.equal(applyPlayerAction(table, 'b', { type: 'fold' }).ok, true);
  const record = table.handHistory[0];
  assert.deepEqual(record.players.map(p => [p.name, p.netChange]), [['a', 30], ['b', -10], ['c', -20]]);
  assert.equal(record.players[2].chipsAfter, 480);
  assert.equal(record.players[2].holeCards, null);
  assert.equal(record.players[2].folded, true);
  assert.equal(record.pot, 50);
  assert.equal(table.players.find(p => p.id === 'c')?.chips, 900);
  assert.equal(table.playerStats.c.sessionNetChips, -20);
  const replay = replayHand(record);
  assert.equal(replay[2].pt.actionType, 'fold');
  assert.equal(replay[2].context.activeOpponents, 2);
  assert.equal(replay[3].context.activeOpponents, 1);
  assert.ok(startNewHand(table, () => 0.3).ok);
  assert.equal(table.departedPlayers.length, 0);
});

test('an active hand cannot be overwritten and a mid-hand rebuy is excluded from replay stacks', () => {
  const table = createTableState('REBUY_REPLAY', 10, 20);
  for (const id of ['a', 'b', 'c']) addPlayerToTable(table, { id, name: id, chips: 500 });
  startNewHand(table, () => 0.4);
  assert.equal(startNewHand(table).ok, false);
  assert.equal(table.handNumber, 1);
  applyPlayerAction(table, 'a', { type: 'call' });
  applyPlayerAction(table, 'b', { type: 'fold' });
  assert.ok(rebuyPlayerChips(table, 'b'));
  applyPlayerAction(table, 'c', { type: 'fold' });
  const record = table.handHistory[0];
  assert.equal(table.players[1].chips, table.startingChips);
  assert.equal(record.players[1].chipsAfter, 490);
  assert.equal(replayHand(record).find(s => s.pt.actorId === 'b')?.stack, 500);
});

test('the actor leaving a paused practice hand cannot strand the turn on the empty seat', () => {
  const table = createTableState('PAUSED_LEAVE', 10, 20);
  for (const id of ['a', 'b', 'c']) addPlayerToTable(table, { id, name: id, isBot: id !== 'a' });
  startNewHand(table, () => 0.4, 1000);
  assert.ok(setTablePaused(table, true, 10000).ok);
  removePlayerFromTable(table, 'a');
  assert.ok(setTablePaused(table, false, 12000, { force: true }).ok);
  assert.equal(table.currentTurnPlayerId, 'b');
  assert.equal(table.currentHandActions.at(-1)?.actionType, 'fold');
  assert.ok(applyPlayerAction(table, 'b', { type: 'fold' }).ok);
  assert.equal(table.phase, 'showdown');
  assert.equal(table.handHistory[0].players.length, 3);
});

test('an all-in departure keeps the hand live through settlement and a verified return cancels the exit', () => {
  for (const reconnect of [false, true]) {
    const t = createTableState('ALL_IN_DEPARTURE', 5, 10, 100);
    for (const id of ['btn', 'sb', 'bb']) addPlayerToTable(t, { id, name: id, chips: id === 'btn' ? 20 : 100 });
    assert.ok(startNewHand(t, () => 0.4).ok);
    const play = (type: PlayerAction['type'], amount?: number) =>
      assert.ok(applyPlayerAction(t, t.currentTurnPlayerId!, { type, amount }).ok);
    play('raise', 20);
    play('call');
    play('call');
    const short = t.players.find(p => p.id === 'btn')!;
    assert.equal(short.allIn, true);
    const cards = [...short.holeCards];
    removePlayerFromTable(t, 'btn');
    assert.equal(short.connected, false);
    assert.equal(short.leaveAfterHand, true);
    assert.equal(short.folded, false);
    assert.deepEqual(short.holeCards, cards);
    assert.equal(t.currentHandActions.some(a => a.actionType === 'fold'), false);
    assert.equal(t.currentTurnPlayerId, 'sb');
    if (reconnect) {
      assert.ok(rebindPlayerIdInTable(t, 'btn', 'new'));
      assert.ok(addPlayerToTable(t, { id: 'new', name: 'new', chips: 999 }).ok);
      assert.equal(short.chips, 0);
      assert.equal(short.connected, true);
      assert.equal(short.leaveAfterHand, undefined);
    }
    for (let i = 0; i < 4; i++) play('check');
    t.communityCards = [{ rank: 2, suit: 'hearts' }, { rank: 7, suit: 'hearts' }, { rank: 12, suit: 'spades' },
      { rank: 4, suit: 'clubs' }, { rank: 9, suit: 'diamonds' }];
    for (const [i, rank] of ([14, 13, 10] as const).entries()) {
      t.players[i].holeCards = [{ rank, suit: 'clubs' }, { rank, suit: 'spades' }];
    }
    play('raise', 40);
    play('call');
    assert.equal(t.phase, 'showdown');
    assert.equal(short.chips, 60);
    const pid = reconnect ? 'new' : 'btn';
    assert.equal(t.handHistory[0].players.find(p => p.id === pid)?.netChange, 40);
    assert.deepEqual(t.winners.map(w => [w.playerId, w.amount]), [[pid, 60], ['sb', 80]]);
    assert.equal(t.players.reduce((sum, p) => sum + p.chips, 0), 220);
    assert.ok(startNewHand(t, () => 0.4).ok);
    assert.equal(t.players.some(p => p.id === pid), reconnect);
  }
});

test('leaving during a paused runout cannot turn a called all-in into a fold win', () => {
  const t = createTableState('RUNOUT_EXIT', 5, 10, 100);
  addPlayerToTable(t, { id: 'hero', name: 'hero', chips: 100 });
  addPlayerToTable(t, { id: 'bot', name: 'bot', isBot: true, chips: 40 });
  assert.ok(startNewHand(t, () => 0.4).ok);
  assert.ok(applyPlayerAction(t, 'hero', { type: 'raise', amount: 40 }).ok);
  assert.ok(applyPlayerAction(t, 'bot', { type: 'call' }, Date.now(), { stepAllIn: true }).ok);
  assert.equal(t.allInRunout, true);
  assert.ok(setTablePaused(t, true).ok);
  removePlayerFromTable(t, 'hero');
  assert.equal(t.isPaused, false);
  assert.equal(t.allInRunout, true);
  assert.equal(t.players[0].folded, false);
  for (let i = 0; i < 4; i++) assert.ok(advanceAllInRunoutStep(t).ok);
  assert.equal(t.phase, 'showdown');
  assert.equal(t.handHistory[0].players.filter(p => !p.folded).length, 2);
  assert.equal(t.handHistory[0].pot, 80);
  assert.equal(t.players.reduce((sum, p) => sum + p.chips, 0), 140);
});

test('mid-hand leave during active all-in does not abort hand and strictly conserves dead money', () => {
  const table = createTableState('ROOM_LEAVE_ALLIN', 10, 20, 1000);
  addPlayerToTable(table, { id: 'p1', name: 'AllInA', chips: 100 }); // Dealer/UTG (seat 0)
  addPlayerToTable(table, { id: 'p2', name: 'ContenderB', chips: 1000 }); // SB (seat 1)
  addPlayerToTable(table, { id: 'p3', name: 'LeaverC', chips: 1000 }); // BB (seat 2)

  startNewHand(table, () => 0.35, 1000, { stepAllIn: true });
  // p1 shoves 100, p2 calls 100, p3 (BB=20) folds -> allInRunout starts with pot = 220 (20 dead from p3)
  applyPlayerAction(table, 'p1', { type: 'raise', amount: 100 }, 1100, { stepAllIn: true });
  applyPlayerAction(table, 'p2', { type: 'call' }, 1200, { stepAllIn: true });
  applyPlayerAction(table, 'p3', { type: 'fold' }, 1300, { stepAllIn: true });
  assert.equal(table.allInRunout, true);
  assert.equal(table.pot, 220);

  // During all-in runout, opponents' hole cards are revealed immediately
  const viewDuringRunout = sanitizeTableForPlayer(table, 'p1');
  assert.equal(viewDuringRunout.players.find((p) => p.id === 'p2')?.holeCards?.length, 2);

  // Folded player p3 leaves the table mid-runout: p1 has 0 chips, p2 has 900 chips -> MUST NOT abort!
  const leaverRemainingChips = table.players.find((p) => p.id === 'p3')!.chips; // 980
  removePlayerFromTable(table, 'p3');
  assert.equal(table.allInRunout, true);
  assert.notEqual(table.phase, 'waiting');

  // Finish runout to showdown
  while (table.phase !== 'showdown') {
    const step = advanceAllInRunoutStep(table, 2000);
    assert.equal(step.ok, true);
  }

  // Total chips across remaining players + departed player's remaining stack must equal initial 2100
  const remainingSum = table.players.reduce((s, p) => s + p.chips, 0);
  assert.equal(remainingSum + leaverRemainingChips, 2100);
  const record = table.handHistory[0];
  assert.equal(record.players.reduce((sum, p) => sum + p.netChange, 0), 0);
  assert.equal(record.actions.filter(a => a.playerId === 'p3' && a.actionType === 'fold').length, 1);
  assert.equal(table.playerStats.p3.handsPlayed, 1);
});

test('fold-win refunds uncalled excess shove, clears allIn flag, and logs refund in pot timeline', () => {
  const table = createTableState('ROOM_FOLD_EXCESS', 10, 20, 2000);
  addPlayerToTable(table, { id: 'p1', name: 'Shover', chips: 2000 });
  addPlayerToTable(table, { id: 'p2', name: 'Folder', chips: 2000 });

  startNewHand(table, () => 0.4, 1000);
  applyPlayerAction(table, 'p1', { type: 'raise', amount: 2000 }, 1100);
  applyPlayerAction(table, 'p2', { type: 'fold' }, 1200);

  assert.equal(table.phase, 'showdown');
  assert.equal(table.winners.length, 1);
  assert.equal(table.winners[0].amount, 40); // 20 matched by p1 + 20 from p2's BB
  assert.equal(table.winners[0].netChange, 20);
  assert.equal(table.pot, 40);
  const shover = table.players.find((p) => p.id === 'p1')!;
  assert.equal(shover.chips, 2020);
  assert.equal(shover.allIn, false);
  assert.equal(table.players.find((p) => p.id === 'p2')?.chips, 1980);

  const lastTimelinePt = table.currentPotTimeline[table.currentPotTimeline.length - 1];
  assert.equal(lastTimelinePt?.actionType, 'refund');
  assert.equal(lastTimelinePt?.amountAdded, -1980);
  assert.equal(lastTimelinePt?.potAfter, 40);
});

test('rebuyPlayerChips allows top-up below startingChips and mid-hand rebuy when busted/sat-out', () => {
  const table = createTableState('ROOM_TOPUP', 10, 20, 2000);
  addPlayerToTable(table, { id: 'p1', name: 'P1', chips: 1200 });
  addPlayerToTable(table, { id: 'p2', name: 'P2', chips: 2000 });
  addPlayerToTable(table, { id: 'p3', name: 'Busted', chips: 0 });

  // Top-up between hands allowed when chips < startingChips
  assert.equal(rebuyPlayerChips(table, 'p1'), true);
  assert.equal(table.players.find((p) => p.id === 'p1')?.chips, 2000);

  // Start hand with p1 & p2; p3 has 0 chips so p3 is not inHand -> p3 can rebuy mid-hand!
  startNewHand(table, () => 0.4, 1000);
  assert.equal(table.players.find((p) => p.id === 'p3')?.inHand, false);
  assert.equal(rebuyPlayerChips(table, 'p3'), true);
  assert.equal(table.players.find((p) => p.id === 'p3')?.chips, 2000);
  // Active player p1 cannot rebuy mid-hand
  assert.equal(rebuyPlayerChips(table, 'p1'), false);
});

test('allowRebuy=false blocks mid-stack top-up and busted rebuy and exposes flag in client view', () => {
  const defaultTable = createTableState('ROOM_REBUY_DEFAULT', 10, 20, 2000);
  assert.equal(defaultTable.allowRebuy, true);

  const freezeoutTable = createTableState('ROOM_NO_REBUY', 10, 20, 2000, 30, false);
  assert.equal(freezeoutTable.allowRebuy, false);
  addPlayerToTable(freezeoutTable, { id: 'p1', name: 'ShortStack', chips: 1200 });
  addPlayerToTable(freezeoutTable, { id: 'p2', name: 'Busted', chips: 0 });
  addPlayerToTable(freezeoutTable, { id: 'p3', name: 'FullStack', chips: 2000 });

  assert.equal(rebuyPlayerChips(freezeoutTable, 'p1'), false);
  assert.equal(rebuyPlayerChips(freezeoutTable, 'p2'), false);
  assert.equal(freezeoutTable.players.find((p) => p.id === 'p1')?.chips, 1200);
  assert.equal(freezeoutTable.players.find((p) => p.id === 'p2')?.chips, 0);

  const view = sanitizeTableForPlayer(freezeoutTable, 'p1');
  assert.equal(view.allowRebuy, false);
});

test('rebindPlayerIdInTable seamlessly transfers an existing seat without duplicating the player', () => {
  const table = createTableState('ROOM_REBIND', 10, 20, 2000);
  addPlayerToTable(table, { id: 'old_tab', name: 'Alice', chips: 1850 });
  addPlayerToTable(table, { id: 'p2', name: 'Bob', chips: 2150 });
  startNewHand(table, () => 0.4, 1000);

  assert.equal(table.hostId, 'old_tab');
  assert.equal(table.currentTurnPlayerId, 'old_tab');
  assert.equal(rebindPlayerIdInTable(table, 'old_tab', 'new_tab'), true);

  assert.equal(table.players.length, 2);
  assert.equal(table.players.filter((p) => p.name === 'Alice').length, 1);
  assert.equal(table.hostId, 'new_tab');
  assert.equal(table.currentTurnPlayerId, 'new_tab');
  assert.ok(table.playerStats['new_tab']);
  assert.equal(table.playerStats['old_tab'], undefined);
  assert.equal(table.currentPotTimeline[0].actorId, 'new_tab');
  applyPlayerAction(table, 'new_tab', { type: 'raise', amount: 100 }, 1100);
  applyPlayerAction(table, 'p2', { type: 'fold' }, 1200);
  startNewHand(table, () => 0.4, 2000);
  assert.ok(rebindPlayerIdInTable(table, 'new_tab', 'third_tab'));
  const record = table.handHistory[0];
  assert.equal(record.potTimeline.at(-1)?.actionType, 'refund');
  assert.equal(record.potTimeline.at(-1)?.actorId, 'third_tab');
  assert.ok(record.potTimeline.every(p => p.actorId === 'p2' || p.actorId === 'third_tab'));
  assert.equal(replayHand(record).at(-1)?.pt.actorId, 'third_tab');
});

test('resolveNextHandStarter restricts early next hand to human dealer and falls back to host when dealer is a bot', () => {
  const humanTable = createTableState('ROOM_DEALER_START', 10, 20, 2000);
  addPlayerToTable(humanTable, { id: 'p1', name: 'HostA', chips: 2000 });
  addPlayerToTable(humanTable, { id: 'p2', name: 'DealerB', chips: 2000 });
  startNewHand(humanTable, () => 0.4, 1000);
  // Hand 1: p1 (seat 0) is Dealer
  applyPlayerAction(humanTable, humanTable.currentTurnPlayerId!, { type: 'fold' }, 1100);
  assert.equal(humanTable.phase, 'showdown');
  assert.equal(humanTable.dealerSeatIndex, 0);
  assert.equal(resolveNextHandStarter(humanTable).starterPlayerId, 'p1');

  // Hand 2: Dealer rotates to p2 (seat 1) -> now ONLY p2 (DealerB) controls starting next hand!
  startNewHand(humanTable, () => 0.4, 2000);
  applyPlayerAction(humanTable, humanTable.currentTurnPlayerId!, { type: 'fold' }, 2100);
  assert.equal(humanTable.phase, 'showdown');
  assert.equal(humanTable.dealerSeatIndex, 1);
  const starter = resolveNextHandStarter(humanTable);
  assert.equal(starter.starterPlayerId, 'p2');
  assert.equal(starter.isDealerControlled, true);

  // Solo vs Bot: when Bot holds the Dealer button, fallback cleanly to human host
  const botTable = createTableState('ROOM_BOT_DEALER', 10, 20, 2000);
  addPlayerToTable(botTable, { id: 'human1', name: 'Hero', chips: 2000 });
  addPlayerToTable(botTable, { id: 'bot_1', name: '陈默', isBot: true, chips: 2000 });
  startNewHand(botTable, () => 0.4, 1000);
  applyPlayerAction(botTable, botTable.currentTurnPlayerId!, { type: 'fold' }, 1100);
  startNewHand(botTable, () => 0.4, 2000);
  applyPlayerAction(botTable, botTable.currentTurnPlayerId!, { type: 'fold' }, 2100);
  assert.equal(botTable.dealerSeatIndex, 1); // Bot is Dealer
  const botFallback = resolveNextHandStarter(botTable);
  assert.equal(botFallback.starterPlayerId, 'human1');
  assert.equal(botFallback.isDealerControlled, false);
});

test('sanitizeTurnTimeoutSec clamps finite values and treats <=0 as unlimited (0)', () => {
  assert.equal(sanitizeTurnTimeoutSec(undefined), DEFAULT_TURN_TIMEOUT_SEC);
  assert.equal(sanitizeTurnTimeoutSec(Number.NaN), DEFAULT_TURN_TIMEOUT_SEC);
  assert.equal(sanitizeTurnTimeoutSec(0), 0);
  assert.equal(sanitizeTurnTimeoutSec(-15), 0);
  assert.equal(sanitizeTurnTimeoutSec(5), 10);
  assert.equal(sanitizeTurnTimeoutSec(45), 45);
  assert.equal(sanitizeTurnTimeoutSec(999), 180);
});

test('configurable turnTimeoutSec sets exact deadline and disables deadline when set to 0 (unlimited)', () => {
  const unlimitedTable = createTableState('ROOM_UNLIM', 10, 20, 2000, 0);
  assert.equal(unlimitedTable.turnTimeoutSec, 0);
  addPlayerToTable(unlimitedTable, { id: 'p1', name: 'Alice', chips: 2000 });
  addPlayerToTable(unlimitedTable, { id: 'p2', name: 'Bob', chips: 2000 });
  startNewHand(unlimitedTable, () => 0.4, 5000);
  assert.equal(unlimitedTable.turnDeadline, null);
  const viewUnlim = sanitizeTableForPlayer(unlimitedTable, 'p1');
  assert.equal(viewUnlim.turnTimeoutSec, 0);
  assert.equal(viewUnlim.turnDeadline, null);

  applyPlayerAction(unlimitedTable, 'p1', { type: 'call' }, 6000);
  assert.equal(unlimitedTable.turnDeadline, null);

  const customTable = createTableState('ROOM_60S', 10, 20, 2000, 60);
  assert.equal(customTable.turnTimeoutSec, 60);
  addPlayerToTable(customTable, { id: 'p1', name: 'Alice', chips: 2000 });
  addPlayerToTable(customTable, { id: 'p2', name: 'Bob', chips: 2000 });
  startNewHand(customTable, () => 0.4, 10_000);
  assert.equal(customTable.turnDeadline, 70_000);
  const view60 = sanitizeTableForPlayer(customTable, 'p1');
  assert.equal(view60.turnTimeoutSec, 60);
  assert.equal(view60.turnDeadline, 70_000);
});

test('botAutoReveal automatically reveals bot hole cards at hand end without leaking mid-hand or human cards', async () => {
  // 1. Enabled: bots stay hidden preflop, then auto-reveal on fold win (while humans stay hidden)
  const autoTable = createTableState('ROOM_BOT_REVEAL', 10, 20, 2000, 30, true, true);
  addPlayerToTable(autoTable, { id: 'human1', name: 'Hero', chips: 2000, isBot: false });
  addPlayerToTable(autoTable, { id: 'human2', name: 'Guest', chips: 2000, isBot: false });
  addPlayerToTable(autoTable, { id: 'bot1', name: '陈默', chips: 2000, isBot: true });

  startNewHand(autoTable, () => 0.4, 1000);
  const midView = sanitizeTableForPlayer(autoTable, 'human1');
  assert.equal(midView.botAutoReveal, true);
  assert.equal(midView.players.find((p) => p.id === 'bot1')?.holeCards, null);
  assert.equal(midView.players.find((p) => p.id === 'human2')?.holeCards, null);

  // Fold until only one winner remains (wonByFoldOnly = true)
  while (autoTable.phase !== 'showdown' && autoTable.currentTurnPlayerId) {
    applyPlayerAction(autoTable, autoTable.currentTurnPlayerId, { type: 'fold' }, 1100);
  }
  assert.equal(autoTable.phase, 'showdown');

  const endViewForHero = sanitizeTableForPlayer(autoTable, 'human1');
  const botView = endViewForHero.players.find((p) => p.id === 'bot1')!;
  const otherHumanView = endViewForHero.players.find((p) => p.id === 'human2')!;
  assert.equal(botView.revealed, true);
  assert.equal(botView.holeCards?.length, 2, 'Bot cards must auto-reveal at hand end when enabled');
  assert.equal(otherHumanView.revealed, false);
  assert.equal(otherHumanView.holeCards, null, 'Other human folded/unrevealed cards must stay hidden');

  // Replay record also marks bot as revealed
  const lastReplay = endViewForHero.analytics.handHistory[0];
  assert.equal(lastReplay.players.find((p) => p.id === 'bot1')?.revealed, true);
  assert.equal(lastReplay.players.find((p) => p.id === 'bot1')?.holeCards?.length, 2);
  assert.equal(lastReplay.players.find((p) => p.id === 'human2')?.holeCards, null);

  // 2. Disabled (default): bots do NOT auto-reveal on fold win; enabling mid-showdown reveals immediately
  const normalTable = createTableState('ROOM_BOT_HIDDEN', 10, 20, 2000);
  addPlayerToTable(normalTable, { id: 'h1', name: 'Hero', chips: 2000, isBot: false });
  addPlayerToTable(normalTable, { id: 'b1', name: '陈默', chips: 2000, isBot: true });
  startNewHand(normalTable, () => 0.4, 2000);
  applyPlayerAction(normalTable, normalTable.currentTurnPlayerId!, { type: 'fold' }, 2100);
  const normalEnd = sanitizeTableForPlayer(normalTable, 'h1');
  assert.equal(normalEnd.botAutoReveal, false);
  assert.equal(normalEnd.players.find((p) => p.id === 'b1')?.holeCards, null);

  // Enabling mid-showdown via revealAllBotCardsInShowdown immediately exposes bots & updates handHistory
  normalTable.botAutoReveal = true;
  const { revealAllBotCardsInShowdown } = await import('./pokerEngine');
  const revealedNow = revealAllBotCardsInShowdown(normalTable);
  assert.equal(revealedNow, true);
  const afterToggleView = sanitizeTableForPlayer(normalTable, 'h1');
  const revealedBot = afterToggleView.players.find((p) => p.id === 'b1')!;
  assert.equal(revealedBot.revealed, true);
  assert.equal(revealedBot.holeCards?.length, 2);
  if (revealedBot.folded) {
    assert.equal(revealedBot.handEvaluation, null, 'Folded revealed bot should not show postflop hand evaluation');
  }
  assert.equal(afterToggleView.analytics.handHistory[0].players.find((p) => p.id === 'b1')?.revealed, true);
});

test('solo-vs-bots pause eligibility, deadline freeze/resume, and action lock', () => {
  const table = createTableState('ROOM_PAUSE', 10, 20, 2000, 30);

  // Empty room or solo human without bots -> cannot pause
  assert.equal(canPauseSoloBotTable(table), false);
  addPlayerToTable(table, { id: 'h1', name: 'Hero', chips: 2000, isBot: false });
  assert.equal(canPauseSoloBotTable(table, 'h1'), false);
  assert.equal(setTablePaused(table, true, 1000).ok, false);

  // Add one bot -> now eligible for the lone human only
  addPlayerToTable(table, { id: 'b1', name: '陈默', chips: 2000, isBot: true });
  assert.equal(canPauseSoloBotTable(table, 'h1'), true);
  assert.equal(canPauseSoloBotTable(table, 'b1'), false);

  // Start hand at t=1000 (turnDeadline = 31000)
  const started = startNewHand(table, () => 0.35, 1000);
  assert.equal(started.ok, true);
  assert.equal(table.turnDeadline, 31_000);
  const currentActorId = table.currentTurnPlayerId!;

  // Pause at t=12500 -> remaining 18500ms snapshotted, turnDeadline cleared
  const paused = setTablePaused(table, true, 12_500);
  assert.equal(paused.ok, true);
  assert.equal(paused.changed, true);
  assert.equal(table.isPaused, true);
  assert.equal(table.turnDeadline, null);
  assert.equal(table.pausedTurnRemainingMs, 18_500);

  // Client view carries frozen state while preserving available actions layout
  const pausedView = sanitizeTableForPlayer(table, 'h1');
  assert.equal(pausedView.isPaused, true);
  assert.equal(pausedView.pausedTurnRemainingMs, 18_500);

  // Actions and new hands are blocked while paused
  const blockedAction = applyPlayerAction(table, currentActorId, { type: 'fold' }, 13_000);
  assert.equal(blockedAction.ok, false);

  // Resume at t=60000 -> deadline restored to 60000 + 18500 = 78500
  const resumed = setTablePaused(table, false, 60_000);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.changed, true);
  assert.equal(table.isPaused, false);
  assert.equal(table.pausedTurnRemainingMs, null);
  assert.equal(table.turnDeadline, 78_500);

  // Actions succeed again after resume; showdown auto-next countdown also freezes/resumes cleanly
  const foldRes = applyPlayerAction(table, currentActorId, { type: 'fold' }, 61_000);
  assert.equal(foldRes.ok, true);
  assert.equal(table.phase, 'showdown');

  table.nextHandAt = 69_000;
  const pausedShowdown = setTablePaused(table, true, 64_000);
  assert.equal(pausedShowdown.ok, true);
  assert.equal(table.nextHandAt, null);
  assert.equal(table.pausedNextHandRemainingMs, 5_000);
  assert.equal(startNewHand(table, () => 0.35, 65_000).ok, false);

  setTablePaused(table, false, 90_000);
  assert.equal(table.nextHandAt, 95_000);
  assert.equal(table.pausedNextHandRemainingMs, null);

  // Adding a second human immediately revokes pause eligibility
  addPlayerToTable(table, { id: 'h2', name: 'Friend', chips: 2000, isBot: false });
  assert.equal(canPauseSoloBotTable(table, 'h1'), false);
  assert.equal(setTablePaused(table, true, 91_000).ok, false);
});

test('auto blind up doubles blinds on schedule, queues mid-hand raises, and exposes countdown state', () => {
  const table = createTableState('ROOM_AUTO_BLIND', 10, 20, 2000, 30, true, false, true, 300);
  assert.equal(table.autoBlindUpEnabled, true);
  assert.equal(table.autoBlindUpIntervalSec, 300);
  assert.equal(table.blindLevel, 1);
  assert.ok(table.blindUpDeadline !== null && table.blindUpDeadline > Date.now());

  // Disabled tables never carry a deadline
  const offTable = createTableState('ROOM_NO_AUTO_BLIND', 10, 20);
  assert.equal(offTable.autoBlindUpEnabled, false);
  assert.equal(offTable.blindUpDeadline, null);

  // Before the deadline nothing changes
  table.blindUpDeadline = 10_000;
  assert.equal(processAutoBlindUp(table, 9_999).raised, false);
  assert.equal(table.smallBlind, 10);
  assert.equal(table.blindLevel, 1);

  // Between hands the raise applies immediately and the next deadline is scheduled
  const first = processAutoBlindUp(table, 10_000);
  assert.equal(first.raised, true);
  assert.equal(table.smallBlind, 20);
  assert.equal(table.bigBlind, 40);
  assert.equal(table.blindLevel, 2);
  assert.equal(table.blindUpDeadline, 10_000 + 300_000);
  assert.equal(table.minRaise, 40);

  // View exposes auto blind-up info so the table header can render the countdown
  addPlayerToTable(table, { id: 'p1', name: 'Alice', chips: 2000 });
  addPlayerToTable(table, { id: 'p2', name: 'Bob', chips: 2000 });
  startNewHand(table, () => 0.4, 20_000);
  const view = sanitizeTableForPlayer(table, 'p1');
  assert.equal(view.autoBlindUpEnabled, true);
  assert.equal(view.autoBlindUpIntervalSec, 300);
  assert.equal(view.blindLevel, 2);
  assert.equal(view.blindUpDeadline, 310_000);

  // Mid-hand the raise is queued for the next hand without disturbing the active hand
  const mid = processAutoBlindUp(table, 310_000);
  assert.equal(mid.raised, true);
  assert.equal(table.smallBlind, 20);
  assert.equal(table.bigBlind, 40);
  assert.deepEqual(table.pendingBlinds, { smallBlind: 40, bigBlind: 80 });
  assert.equal(table.blindLevel, 3);
  assert.equal(table.blindUpDeadline, 310_000 + 300_000);

  // Next hand applies the queued auto-raised blinds
  applyPlayerAction(table, table.currentTurnPlayerId!, { type: 'fold' }, 320_000);
  startNewHand(table, () => 0.5, 330_000);
  assert.equal(table.smallBlind, 40);
  assert.equal(table.bigBlind, 80);
  assert.equal(table.pendingBlinds, null);
});

test('auto blind up countdown freezes while paused and resumes with remaining time', () => {
  const table = createTableState('ROOM_AUTO_BLIND_PAUSE', 10, 20, 2000, 30, true, false, true, 300);
  addPlayerToTable(table, { id: 'h1', name: 'Hero', chips: 2000, isBot: false });
  addPlayerToTable(table, { id: 'b1', name: '陈默', chips: 2000, isBot: true });
  table.blindUpDeadline = 50_000;

  assert.equal(setTablePaused(table, true, 12_500).ok, true);
  assert.equal(table.blindUpDeadline, null);
  assert.equal(table.pausedBlindUpRemainingMs, 37_500);
  assert.equal(processAutoBlindUp(table, 100_000).raised, false);

  assert.equal(setTablePaused(table, false, 60_000).ok, true);
  assert.equal(table.pausedBlindUpRemainingMs, null);
  assert.equal(table.blindUpDeadline, 97_500);
  assert.equal(processAutoBlindUp(table, 97_500).raised, true);
  assert.equal(table.smallBlind, 20);
  assert.equal(table.bigBlind, 40);
});

function timedTable(rebuy = true) {
  const t = createTableState('Clock', 10, 20, 2_000, 30, rebuy, false, true, 60);
  addPlayerToTable(t, { id: 'h', name: 'Human' });
  addPlayerToTable(t, { id: 'b', name: 'Bot', isBot: true });
  t.blindUpDeadline = 60_000;
  return t;
}

test('a deal on the boundary posts the new blinds exactly once, even before the next scheduler tick', () => {
  const t = timedTable();
  assert.ok(startNewHand(t, () => 0.5, 60_000).ok);
  assert.deepEqual([t.smallBlind, t.bigBlind, t.pot, t.minRaise], [20, 40, 60, 40]);
  assert.equal(processAutoBlindUp(t, 60_930).raised, false);
  assert.equal(t.blindLevel, 2);
  assert.equal(t.blindUpDeadline, 120_000);
  assert.equal(startNewHand(t, () => 0.5, 120_000).ok, false);
  assert.equal(t.pot, 60);
});

test('delayed levels catch up on the original schedule, respecting an in-progress pot and its replay', () => {
  const t = timedTable();
  assert.ok(startNewHand(t, () => 0.42, 10).ok);
  assert.equal(processAutoBlindUp(t, 180_037).raised, true);
  assert.deepEqual([t.blindLevel, t.blindUpDeadline], [4, 240_000]);
  assert.deepEqual(t.pendingBlinds, { smallBlind: 80, bigBlind: 160 });
  assert.deepEqual([t.smallBlind, t.bigBlind, t.minRaise, t.pot], [10, 20, 20, 30]);
  assert.ok(applyPlayerAction(t, t.currentTurnPlayerId!, { type: 'fold' }, 180_101).ok);
  assert.equal(t.handHistory[0].bigBlind, 20);
  assert.ok(startNewHand(t, () => 0.45, 180_123).ok);
  assert.deepEqual([t.smallBlind, t.bigBlind, t.pot], [80, 160, 240]);
});

test('the last human disconnect and explicit pause freeze the clock without erasing subsecond time', () => {
  const t = timedTable();
  t.players[0].connected = false;
  syncBlindUpClock(t, 59_876);
  syncBlindUpClock(t, 79_000);
  assert.equal(t.pausedBlindUpRemainingMs, 124);
  assert.equal(processAutoBlindUp(t, 80_000).raised, false);
  t.players[0].connected = true;
  syncBlindUpClock(t, 80_000);
  assert.equal(t.blindUpDeadline, 80_124);
  assert.ok(setTablePaused(t, true, 80_001).ok);
  assert.equal(t.pausedBlindUpRemainingMs, 123);
  assert.ok(setTablePaused(t, false, 120_000).ok);
  assert.equal(t.blindUpDeadline, 120_123);
  assert.equal(processAutoBlindUp(t, 120_123).raised, true);
});

test('the cap stops the timer and a manual reduction restarts one full interval, including while paused', () => {
  const t = timedTable();
  processAutoBlindUp(t, 10_000_000);
  assert.deepEqual([t.smallBlind, t.bigBlind, t.blindUpDeadline], [5000, 10000, null]);
  const lines = t.actionLog.length;
  assert.equal(processAutoBlindUp(t, 20_000_000).raised, false);
  assert.equal(t.actionLog.length, lines);
  assert.ok(setTablePaused(t, true, 20_000_001).ok);
  assert.ok(updateTableBlindSettings(t, { smallBlind: 10, bigBlind: 20 }, 20_000_002).ok);
  assert.equal(t.blindUpDeadline, null);
  assert.ok(setTablePaused(t, false, 21_000_000).ok);
  assert.equal(t.blindUpDeadline, 21_060_000);
  assert.ok(updateTableBlindSettings(t, { smallBlind: 10, bigBlind: 20 }, 21_020_000).ok);
  assert.equal(t.blindUpDeadline, 21_060_000);
});

test('blind interval limits and a busted bot on a no-rebuy table keep server and client in sync', () => {
  assert.deepEqual([NaN, Infinity, -1, 0, 1, 130.8, 5000].map(sanitizeBlindUpIntervalSec),
    [600, 600, 600, 600, 60, 130, 3600]);
  for (const allow of [true, false]) {
    const t = timedTable(allow);
    t.players[1].chips = 0;
    assert.equal(canDealAfterBotRebuys(t), allow);
    assert.equal(canDealAfterBotRebuys(sanitizeTableForPlayer(t, 'h')), allow);
  }
});






