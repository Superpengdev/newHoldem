import { MAX_TABLE_PLAYERS, type CallScenarios, type CallShowdown, type SidePotInfo, type StreetPhase, type TablePlayer } from './types';

type Contribution = Pick<TablePlayer, 'id' | 'folded' | 'totalContributed'>;
type Wager = Contribution & Pick<TablePlayer, 'seatIndex' | 'currentBet' | 'chips'>;

export function oddChipOrder(seat: number, button: number) {
  return seat + (seat <= button ? MAX_TABLE_PLAYERS : 0);
}

/** A folded contribution adds money but never creates a new split or an odd chip. */
export function itemizePots(players: Contribution[]): SidePotInfo[] {
  const live = players.filter(p => !p.folded);
  const levels = [...new Set(live.map(p => p.totalContributed))].sort((a, b) => a - b);
  const pots: SidePotInfo[] = [];
  let previous = 0;
  for (const level of levels) {
    const cap = level === levels.at(-1) ? Infinity : level;
    const amount = players.reduce((sum, p) => sum + Math.max(0, Math.min(p.totalContributed, cap) - previous), 0);
    previous = level;
    if (!amount) continue;
    const eligiblePlayerIds = live.filter(p => p.totalContributed >= level).map(p => p.id).sort();
    pots.push({ amount, eligiblePlayerIds, isMain: pots.length === 0 });
  }
  return pots;
}

export interface PendingResponses {
  count: number;
  fold: CallShowdown;
  call: CallShowdown;
}

interface CallProjection {
  contestablePot: number;
  opponentIds: string[];
  callShowdown?: CallShowdown;
  responses?: PendingResponses;
}

export function potTotal(showdown: CallShowdown) {
  return showdown.pots.reduce((sum, p) => sum + p.amount, 0);
}

/** Hold ranges and random draws fixed. The two continuations are not bounds on EV. */
export function compareResponses(
  responses: PendingResponses, estimate: (pots: CallShowdown) => number | undefined, toCall: number, bigBlind: number,
): CallScenarios | undefined {
  const scenario = (pots: CallShowdown) => {
    const share = estimate(pots);
    return share == null ? undefined : Math.round(100 * (share * potTotal(pots) - toCall) / bigBlind) / 100;
  };
  const allFoldBB = scenario(responses.fold), allCallBB = scenario(responses.call);
  if (allFoldBB == null || allCallBB == null) return;
  return { count: responses.count, allFoldBB, allCallBB };
}

/** Price a hypothetical call from public wagers alone, before observing any later action. */
export function projectCall(
  players: Wager[], id: string, button: number, street: StreetPhase, bet: number, toCall: number, pot: number,
  includeResponses = false,
): CallProjection {
  const hero = players.find(p => p.id === id);
  const live = players.filter(p => !p.folded).sort((a, b) =>
    oddChipOrder(a.seatIndex, button) - oddChipOrder(b.seatIndex, button));
  const opponents = live.filter(p => p.id !== id);
  const opponentIds = opponents.map(p => p.id);
  if (!hero || hero.folded || !toCall || !opponents.length) return { contestablePot: pot, opponentIds };

  const cap = hero.totalContributed + toCall;
  const excess = players.reduce((sum, p) => sum + Math.max(0, p.totalContributed - cap), 0);
  const fallback = { contestablePot: Math.max(0, pot - excess), opponentIds };
  // Before the river, even the all-call continuation must leave at most
  // one player able to bet. Others may still have chips *before* calling.
  const canStillBet = opponents.filter(p => p.currentBet + p.chips > bet).length + Number(hero.chips > toCall);
  if (street !== 'river' && canStillBet > 1) return fallback;
  // Legacy histories may lack earlier contributions. Do not invent a breakdown.
  if (players.reduce((sum, p) => sum + p.totalContributed, 0) !== pot) return fallback;

  const pending = opponents.filter(p => p.chips > 0 && p.currentBet < bet);
  const project = (response?: 'fold' | 'call'): CallShowdown => {
    const projected = players.map(p => {
      if (p === hero) return { ...p, totalContributed: cap };
      if (!pending.includes(p)) return p;
      if (response === 'fold') return { ...p, folded: true };
      return { ...p, totalContributed: p.totalContributed + Math.min(p.chips, bet - p.currentBet) };
    });
    const pots = itemizePots(projected).filter(p => p.eligiblePlayerIds.includes(id)).map(p => ({
      amount: p.amount,
      opponents: opponentIds.flatMap((opp, i) => p.eligiblePlayerIds.includes(opp) ? [i] : []),
    }));
    return { heroIndex: live.indexOf(hero), pots };
  };
  if (pending.length) {
    if (!includeResponses) return fallback;
    // Keep the original indices even for hypothetical folds. Their cards
    // still block other hands but their owners cannot collect a pot.
    return { ...fallback, responses: { count: pending.length, fold: project('fold'), call: project('call') } };
  }
  const callShowdown = project();
  const { pots } = callShowdown;
  if (!pots.length || pots[0].opponents.length !== opponents.length || !pots.at(-1)!.opponents.length) return fallback;
  return { contestablePot: potTotal(callShowdown) - toCall, opponentIds, callShowdown };
}
