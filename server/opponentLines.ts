import { MAX_TABLE_PLAYERS, type HandReplayAction, type OpponentLine, type StreetPhase } from '../src/shared/types';
import { normalizeToGtoPosition } from '../src/shared/gtoPreflopRanges';

// Use only public actions before the decision. In particular the final list
// of folded players in a replay is not the list of live opponents now.
export function opponentLines(
  positions: Map<string, string>, hero: string, actions: HandReplayAction[], street: StreetPhase,
  bigBlind: number, startingChips: ReadonlyMap<string, number> | number, opponentIds?: string[],
) {
  const lines = new Map<string, OpponentLine>();
  const effectiveDepth = (id: string) => {
    if (typeof startingChips === 'number') return startingChips;
    let other = 0;
    for (const seat of lines.keys()) {
      if (seat !== id) other = Math.max(other, startingChips.get(seat) ?? 0);
    }
    return Math.min(startingChips.get(id) ?? other, other) / bigBlind;
  };
  for (const [id, position] of positions) {
    lines.set(id, {
      facingBB: [],
      position: normalizeToGtoPosition(position), headsUp: positions.size === 2, preflop: [],
    });
  }
  let raises = 0;
  let opener: OpponentLine['position'] | undefined;
  let current: StreetPhase = 'preflop';
  const paid = new Map<string, number>();
  // A short big blind does not turn a full-blind all-in call into an open.
  let bet = positions.size > 2 ? bigBlind : 0;
  for (const { playerId, actionType, street: round, amountAdded, potAfter } of actions) {
    if (current !== round) {
      current = round;
      paid.clear();
      bet = 0;
    }
    const total = (paid.get(playerId) ?? 0) + amountAdded;
    const action = actionType === 'allin' && total <= bet ? 'call' : actionType;
    const previous = bet;
    paid.set(playerId, total);
    bet = Math.max(bet, total);
    if (action === 'fold') lines.delete(playerId);
    const line = lines.get(playerId);
    if (round === 'preflop') {
      // Freeze each range at its first voluntary decision. A later fold by
      // a deep player must not turn an earlier deep open into a short shove.
      if (line && line.depthBB == null && action !== 'blind') line.depthBB = effectiveDepth(playerId);
      if (action === 'raise' || action === 'bet' || action === 'allin') {
        if (line && action === 'allin') line.shoveBB = total / bigBlind;
        if (!raises) opener = line?.position;
        line?.facingBB?.push(Math.max(1, previous / bigBlind));
        line?.preflop.push(raises === 0 ? 'open' : raises === 1 ? 'threeBet' : 'fourBet');
        raises++;
      } else if (action === 'call' && raises > 0) {
        line?.facingBB?.push(Math.max(1, previous / bigBlind));
        line?.preflop.push(raises === 1 ? 'flat' : raises === 2 ? 'call3' : 'call4');
      }
    } else if (line && round !== street && (round === 'flop' || round === 'turn')) {
      if (amountAdded > 0 && action !== 'refund') {
        // Express the wager as a fraction of the pot it was made into.
        // A raise adds only its increment after matching the outstanding bet.
        // A caller faces that same size, discounted by any intervening calls.
        const increment = total > previous ? total - previous : amountAdded;
        let potAtPrice = total > previous ? potAfter - increment : potAfter - 2 * increment;
        if (total < previous) {
          // An all-in call cannot win the unmatched portion of this street.
          for (const amount of paid.values()) potAtPrice -= Math.max(0, amount - total);
        }
        const size = Math.min(5, increment / Math.max(1, potAtPrice));
        if (round === 'flop') {
          line.flopSize = size;
          if (total > previous && previous > 0) line.flopRaised = true;
        } else {
          line.turnSize = size;
          if (total > previous && previous > 0) line.turnRaised = true;
        }
      }
      if (action === 'bet' || action === 'raise' || action === 'allin') line[round] = 'bet';
      else if (action === 'call' || action === 'check') line[round] = action;
    }
  }
  for (const [id, line] of lines) {
    line.opener = opener;
    line.depthBB ??= effectiveDepth(id);
  }
  const heroLine = lines.get(hero);
  lines.delete(hero);
  // Side pots refer to these indices. Never reorder a range when an earlier seat folds.
  const ordered = opponentIds?.map(id => lines.get(id) ?? { position: 'BTN' as const, preflop: [] });
  return { heroLine, opponentLines: ordered ?? Array.from(lines.values()) };
}

export function parseOpponentLines(raw: unknown, street: StreetPhase): OpponentLine[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const action = (v: unknown) => v === 'bet' || v === 'call' || v === 'check' ? v : undefined;
  const finite = (n: unknown, max: number) =>
    typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.min(max, n)) : undefined;
  return raw.slice(0, MAX_TABLE_PLAYERS - 1).map((line): OpponentLine => ({
    position: normalizeToGtoPosition(typeof line?.position === 'string' ? line.position : 'BTN'),
    headsUp: line?.headsUp === true,
    depthBB: finite(line?.depthBB, 10_000_000),
    shoveBB: finite(line?.shoveBB, 10_000_000),
    // The request body is bounded by the server. Truncating at six actions
    // would give the API a different range from the worker and replay.
    facingBB: Array.isArray(line?.facingBB) ? line.facingBB.map((n: unknown) => finite(n, 10_000_000) ?? 1) : undefined,
    opener: typeof line?.opener === 'string' ? normalizeToGtoPosition(line.opener) : undefined,
    flopSize: finite(line?.flopSize, 5), turnSize: finite(line?.turnSize, 5),
    flopRaised: line?.flopRaised === true, turnRaised: line?.turnRaised === true,
    preflop: Array.isArray(line?.preflop) ? line.preflop.filter((a: unknown) =>
      a === 'open' || a === 'threeBet' || a === 'fourBet' || a === 'flat' || a === 'call3' || a === 'call4') : [],
    flop: street === 'turn' || street === 'river' ? action(line?.flop) : undefined,
    turn: street === 'river' ? action(line?.turn) : undefined,
  }));
}
