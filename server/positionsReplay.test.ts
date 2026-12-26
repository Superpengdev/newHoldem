import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addPlayerToTable, applyPlayerAction, computeSidePots, createTableState, getAvailableActions, removePlayerFromTable,
  sanitizeTableForPlayer, startNewHand,
} from '../src/shared/pokerEngine';
import { buildGtoSpotWorkbench, buildSpotAnalysisRequestPayload } from '../src/shared/gtoWorkbench';
import { replayHand } from '../src/shared/handReplay';
import type { Card, PlayerAction, TableState } from '../src/shared/types';
import { resolveGtoPosition } from './botAi';
import { generateHandReview } from './handReview';
import { localTask, runLocal } from './localDecision';
import { solveGtoSpotServer, validateSpotRequest } from './gtoSolver';

function table(stacks: number[]) {
  const t = createTableState('SHOWDOWN', 5, 10, 200);
  stacks.forEach((chips, i) => addPlayerToTable(t, { id: String(i), name: String(i), chips, isBot: true }));
  assert.ok(startNewHand(t, () => 0.4, 1000).ok);
  return t;
}

function act(t: TableState, type: PlayerAction['type'], amount?: number) {
  assert.ok(applyPlayerAction(t, t.currentTurnPlayerId!, { type, amount }).ok);
}

function review(t: TableState, heroId: string) {
  const report = generateHandReview({ record: t.handHistory[0], heroId })!;
  const decision = report.streets.flatMap(s => s.heroDecisions).at(-1)!;
  return {
    report, decision, req: buildSpotAnalysisRequestPayload(report, decision),
    local: buildGtoSpotWorkbench({ report, decision }),
  };
}

test('four and five handed tables use the same opening position in play, review and opponent ranges', () => {
  for (const [count, expected] of [[4, 'CO'], [5, 'HJ']] as const) {
    const t = table(Array(count).fill(200));
    const first = t.currentTurnPlayerId!;
    assert.equal(resolveGtoPosition(t, Number(first)), expected);
    act(t, 'raise', 30);
    while (!t.handHistory.length) act(t, 'fold');
    const { req } = review(t, first);
    assert.equal(req.heroPosition, expected);
    assert.equal(req.heroLine?.position, expected);
    assert.equal(review(t, '0').req.opponentLines?.find(l => l.preflop.includes('open'))?.position, expected);
  }
});

function sidePotRiver() {
  const t = table([200, 200, 20]);
  act(t, 'raise', 40);
  act(t, 'call');
  act(t, 'call');
  for (let i = 0; i < 4; i++) act(t, 'check');
  return t;
}

test('different outright winners of the main and side pots do not earn a split', () => {
  const t = sidePotRiver();
  t.communityCards = [
    { rank: 2, suit: 'hearts' }, { rank: 7, suit: 'hearts' }, { rank: 12, suit: 'spades' },
    { rank: 4, suit: 'clubs' }, { rank: 9, suit: 'diamonds' },
  ];
  for (const [i, rank] of ([10, 13, 14] as const).entries()) {
    t.players[i].holeCards = [{ rank, suit: 'clubs' }, { rank, suit: 'spades' }];
  }
  act(t, 'raise', 60);
  const live = runLocal(localTask(t, '0', 0.5));
  act(t, 'call');
  assert.deepEqual(t.winners.map(w => [w.playerId, w.amount, w.splitPot]), [['1', 160, false], ['2', 60, false]]);
  assert.equal(review(t, '1').report.outcome, 'win');
  assert.equal(review(t, '2').report.outcome, 'win');
  for (const w of t.handHistory[0].winners) delete w.splitPot;
  assert.equal(review(t, '1').report.outcome, 'win');
  assert.equal(review(t, '2').report.outcome, 'win');
  assert.equal(review(t, '0').decision.evidence.showdownEquity, live.strategy?.equity);
});

test('settled pot eligibility survives a departure and seat reuse during the showdown display', () => {
  const t = sidePotRiver();
  act(t, 'raise', 60);
  act(t, 'call');
  const pots = computeSidePots(t);
  assert.deepEqual(pots.map(p => p.amount), [60, 160]);
  removePlayerFromTable(t, '2');
  addPlayerToTable(t, { id: 'replacement', name: 'Replacement', chips: 900 });
  assert.deepEqual(computeSidePots(t), pots);
  assert.deepEqual(sanitizeTableForPlayer(t, 'replacement').sidePots, pots);
  assert.ok(startNewHand(t, () => 0.2).ok);
  assert.equal(computeSidePots(t).reduce((sum, p) => sum + p.amount, 0), t.pot);
});

test('legacy labels and nonsequential timeline steps reconstruct the same public preflop actions', () => {
  const t = table([100, 100, 100]);
  act(t, 'raise', 100);
  act(t, 'call');
  act(t, 'call');
  const original = review(t, '2').decision;
  const record = t.handHistory[0];
  for (const a of record.actions) delete a.actionType;
  assert.deepEqual(review(t, '2').decision, original);
  record.actions = [];
  for (const p of record.potTimeline) {
    p.step += 12;
    p.actionType = '';
  }
  const legacy = review(t, '2').decision;
  assert.deepEqual(legacy.evidence.opponentLines, original.evidence.opponentLines);
  assert.equal(legacy.evidence.showdownEquity, original.evidence.showdownEquity);
  assert.equal(legacy.recommendedAction, original.recommendedAction);
});

test('the API preserves long legal betting histories and the effective depth of a large stack', async () => {
  const t = table([1000, 1000]);
  for (let i = 0; i < 14; i++) act(t, 'raise', getAvailableActions(t, t.currentTurnPlayerId!)!.minRaiseTo);
  act(t, 'call');
  for (let i = 0; i < 4; i++) act(t, 'check');
  act(t, 'raise', 200);
  const hero = t.currentTurnPlayerId!;
  const live = runLocal(localTask(t, hero, 0.4));
  act(t, 'call');
  const { req, local, decision } = review(t, hero);
  const parsed = validateSpotRequest(req);
  assert.ok(parsed.ok);
  assert.equal(req.opponentLines![0].preflop.length, 7);
  assert.deepEqual(parsed.req.opponentLines![0].preflop, req.opponentLines![0].preflop);
  assert.deepEqual(parsed.req.opponentLines![0].facingBB, req.opponentLines![0].facingBB);
  assert.equal(live.strategy?.equity, decision.evidence.showdownEquity);
  const server = await solveGtoSpotServer(req);
  assert.ok(server.ok);
  assert.equal(server.data.heroActionEvBB, local.heroActionEvBB);

  const deep = validateSpotRequest({ ...req, facingBetBB: 7000,
    opponentLines: [{ ...req.opponentLines![0], depthBB: 8000, shoveBB: 7000 }] });
  assert.ok(deep.ok);
  assert.equal(deep.req.facingBetBB, 7000);
  assert.equal(deep.req.opponentLines![0].depthBB, 8000);
  assert.equal(deep.req.opponentLines![0].shoveBB, 7000);
});
