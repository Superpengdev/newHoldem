import type {
  AchievementDatesMap,
  AchievementId,
  EquippedAchievementPref,
} from './achievements';
import { evaluateBestHand } from './handEvaluator';
import { itemizePots, oddChipOrder } from './showdown';
import { MAX_TABLE_PLAYERS } from './types';
import type {
  AvailableActions,
  Card,
  ClientPlayerView,
  ClientTableView,
  HandReplayAction,
  HandReplayRecord,
  ManualBlindTarget,
  NextBlindPreview,
  PlayerAction,
  PotTimelinePoint,
  Rank,
  SidePotInfo,
  StreetPhase,
  Suit,
  TablePlayer,
  TableState,
  WinnerInfo,
} from './types';

export const STARTING_CHIPS = 2000;
export const DEFAULT_SMALL_BLIND = 10;
export const DEFAULT_BIG_BLIND = 20;
export const DEFAULT_TURN_TIMEOUT_SEC = 30;
export const MIN_TURN_TIMEOUT_SEC = 10;
export const MAX_TURN_TIMEOUT_SEC = 180;
export const TURN_TIMEOUT_MS = DEFAULT_TURN_TIMEOUT_SEC * 1000;
export const AUTO_NEXT_HAND_DELAY_MS = 8000;
export const MAX_HAND_HISTORY = 50;
export const DEFAULT_BLIND_UP_INTERVAL_SEC = 600;
export const MIN_BLIND_UP_INTERVAL_SEC = 60;
export const MAX_BLIND_UP_INTERVAL_SEC = 3600;
export const MAX_SMALL_BLIND = 5000;
export const MAX_BIG_BLIND = 10000;

/**
 * Sanitizes per-turn countdown seconds.
 * 0 disables turn countdown completely (unlimited thinking time, no auto-fold).
 */
export function sanitizeTurnTimeoutSec(raw?: number | null): number {
  if (raw === 0) return 0;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_TURN_TIMEOUT_SEC;
  }
  const floored = Math.floor(raw);
  if (floored <= 0) return 0;
  return Math.max(MIN_TURN_TIMEOUT_SEC, Math.min(MAX_TURN_TIMEOUT_SEC, floored));
}

/**
 * Sanitizes the auto blind-up interval (in seconds).
 */
export function sanitizeBlindUpIntervalSec(raw?: number | null): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_BLIND_UP_INTERVAL_SEC;
  }
  return Math.max(
    MIN_BLIND_UP_INTERVAL_SEC,
    Math.min(MAX_BLIND_UP_INTERVAL_SEC, Math.floor(raw))
  );
}

function computeTurnDeadline(state: TableState, now: number): number | null {
  if (state.turnTimeoutSec <= 0) return null;
  return now + state.turnTimeoutSec * 1000;
}

const SUITS: Suit[] = ['spades', 'hearts', 'diamonds', 'clubs'];
const RANKS: Rank[] = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];

export interface EngineOptions {
  stepAllIn?: boolean;
}

export function createDeck(rng: () => number = Math.random): Card[] {
  const deck: Card[] = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({ suit, rank });
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

export function createTableState(
  roomId: string,
  smallBlind: number = DEFAULT_SMALL_BLIND,
  bigBlind: number = DEFAULT_BIG_BLIND,
  startingChips: number = STARTING_CHIPS,
  turnTimeoutSec: number = DEFAULT_TURN_TIMEOUT_SEC,
  allowRebuy: boolean = true,
  botAutoReveal: boolean = false,
  autoBlindUpEnabled: boolean = false,
  blindUpIntervalSec: number = DEFAULT_BLIND_UP_INTERVAL_SEC
): TableState {
  const safeStarting = Math.max(bigBlind * 5, Math.floor(startingChips || STARTING_CHIPS));
  const safeTurnTimeoutSec = sanitizeTurnTimeoutSec(turnTimeoutSec);
  const safeBlindUpIntervalSec = sanitizeBlindUpIntervalSec(blindUpIntervalSec);
  const autoBlindUp = Boolean(autoBlindUpEnabled);
  return {
    roomId,
    hostId: null,
    phase: 'waiting',
    handNumber: 0,
    smallBlind,
    bigBlind,
    startingChips: safeStarting,
    allowRebuy: allowRebuy !== false,
    botAutoReveal: Boolean(botAutoReveal),
    dealerSeatIndex: -1,
    smallBlindSeatIndex: null,
    bigBlindSeatIndex: null,
    manualBlindTarget: null,
    pendingBlinds: null,
    currentTurnPlayerId: null,
    turnTimeoutSec: safeTurnTimeoutSec,
    turnDeadline: null,
    allInRunout: false,
    nextHandAt: null,
    autoNextHandEnabled: true,
    autoBlindUpEnabled: autoBlindUp,
    autoBlindUpIntervalSec: safeBlindUpIntervalSec,
    blindLevel: 1,
    blindUpDeadline: autoBlindUp && !blindsCapped(smallBlind, bigBlind)
      ? Date.now() + safeBlindUpIntervalSec * 1000 : null,
    pausedBlindUpRemainingMs: null,
    isPaused: false,
    pausedTurnRemainingMs: null,
    pausedNextHandRemainingMs: null,
    pot: 0,
    departedPlayers: [],
    currentBet: 0,
    minRaise: bigBlind,
    communityCards: [],
    deck: [],
    players: [],
    winners: [],
    actionLog: [],
    currentPotTimeline: [],
    currentHandActions: [],
    handHistory: [],
    handHistoryRevision: 0,
    playerStats: {},
    currentHandVpipIds: [],
    currentHandRecorded: false,
  };
}

function getSortedPlayers(state: TableState): TablePlayer[] {
  return [...state.players].sort((a, b) => a.seatIndex - b.seatIndex);
}

/** Positions stay tied to the original deal even if a seat is later vacated or reused. */
export function getHandParticipants(state: TableState): TablePlayer[] {
  return state.players.filter(p => p.inHand).concat(state.departedPlayers);
}

function findNextSeatPlayer(
  players: TablePlayer[],
  afterSeatIndex: number,
  predicate: (p: TablePlayer) => boolean
): TablePlayer | null {
  const sorted = [...players].sort((a, b) => a.seatIndex - b.seatIndex);
  if (sorted.length === 0) return null;
  const afterList = sorted.filter((p) => p.seatIndex > afterSeatIndex && predicate(p));
  if (afterList.length > 0) return afterList[0];
  const wrapList = sorted.filter((p) => predicate(p));
  return wrapList[0] ?? null;
}

function findPreviousSeatPlayer(
  players: TablePlayer[],
  beforeSeatIndex: number,
  predicate: (p: TablePlayer) => boolean
): TablePlayer | null {
  const sorted = [...players].sort((a, b) => b.seatIndex - a.seatIndex);
  if (sorted.length === 0) return null;
  const beforeList = sorted.filter((p) => p.seatIndex < beforeSeatIndex && predicate(p));
  if (beforeList.length > 0) return beforeList[0];
  const wrapList = sorted.filter((p) => predicate(p));
  return wrapList[0] ?? null;
}

/**
 * Computes the Dealer / Small Blind / Big Blind seat indices for the next hand,
 * honoring any manually pinned blind/dealer position if that player is eligible.
 */
export function resolveNextHandSeats(state: TableState): NextBlindPreview {
  const eligible = getSortedPlayers(state).filter((p) => p.chips > 0);
  if (eligible.length < 2) {
    return {
      dealerSeatIndex: null,
      smallBlindSeatIndex: null,
      bigBlindSeatIndex: null,
    };
  }

  const target = state.manualBlindTarget;
  const matched = target
    ? eligible.find((p) => p.seatIndex === target.seatIndex) ?? null
    : null;

  let dealer: TablePlayer;
  let sb: TablePlayer;
  let bb: TablePlayer;

  if (matched && target) {
    if (target.role === 'dealer') {
      dealer = matched;
      sb =
        eligible.length === 2
          ? dealer
          : findNextSeatPlayer(eligible, dealer.seatIndex, () => true)!;
      bb = findNextSeatPlayer(eligible, sb.seatIndex, () => true)!;
    } else if (target.role === 'sb') {
      sb = matched;
      if (eligible.length === 2) {
        dealer = sb;
        bb = findNextSeatPlayer(eligible, sb.seatIndex, () => true)!;
      } else {
        dealer = findPreviousSeatPlayer(eligible, sb.seatIndex, () => true)!;
        bb = findNextSeatPlayer(eligible, sb.seatIndex, () => true)!;
      }
    } else {
      // target.role === 'bb'
      bb = matched;
      if (eligible.length === 2) {
        sb = findNextSeatPlayer(eligible, bb.seatIndex, () => true)!;
        dealer = sb;
      } else {
        sb = findPreviousSeatPlayer(eligible, bb.seatIndex, () => true)!;
        dealer = findPreviousSeatPlayer(eligible, sb.seatIndex, () => true)!;
      }
    }
  } else {
    dealer = findNextSeatPlayer(eligible, state.dealerSeatIndex, () => true)!;
    sb =
      eligible.length === 2
        ? dealer
        : findNextSeatPlayer(eligible, dealer.seatIndex, () => true)!;
    bb = findNextSeatPlayer(eligible, sb.seatIndex, () => true)!;
  }

  return {
    dealerSeatIndex: dealer.seatIndex,
    smallBlindSeatIndex: sb.seatIndex,
    bigBlindSeatIndex: bb.seatIndex,
  };
}

/**
 * Determines which human player is authorized to start / trigger the next hand early.
 * - Whoever currently holds the Dealer button (庄位: `dealerSeatIndex` in showdown, or
 *   `previewDealerSeatIndex` in waiting) decides whether to start the next hand early.
 * - If the Dealer seat is occupied by a Bot (or offline/absent), falls back to the room host
 *   (or first seated human) so solo-vs-bot practice tables never stall.
 */
export function resolveNextHandStarter(
  state: {
    phase: TableState['phase'];
    hostId: string | null;
    dealerSeatIndex: number;
    players: Array<{ id: string; name: string; seatIndex: number; isBot: boolean; connected: boolean }>;
  },
  previewDealerSeatIndex?: number | null
): {
  starterPlayerId: string | null;
  starterPlayerName: string | null;
  isDealerControlled: boolean;
} {
  const effectiveDealerSeat =
    state.phase === 'waiting'
      ? (previewDealerSeatIndex ?? (state.dealerSeatIndex >= 0 ? state.dealerSeatIndex : null))
      : state.dealerSeatIndex >= 0
        ? state.dealerSeatIndex
        : (previewDealerSeatIndex ?? null);

  if (effectiveDealerSeat !== null && effectiveDealerSeat >= 0) {
    const dealer = state.players.find((p) => p.seatIndex === effectiveDealerSeat);
    if (dealer && !dealer.isBot && dealer.connected) {
      return {
        starterPlayerId: dealer.id,
        starterPlayerName: dealer.name,
        isDealerControlled: true,
      };
    }
  }

  if (state.hostId) {
    const host = state.players.find((p) => p.id === state.hostId && !p.isBot && p.connected);
    if (host) {
      return {
        starterPlayerId: host.id,
        starterPlayerName: host.name,
        isDealerControlled: false,
      };
    }
  }

  const firstConnectedHuman = state.players.find((p) => !p.isBot && p.connected);
  if (firstConnectedHuman) {
    return {
      starterPlayerId: firstConnectedHuman.id,
      starterPlayerName: firstConnectedHuman.name,
      isDealerControlled: false,
    };
  }

  return {
    starterPlayerId: null,
    starterPlayerName: null,
    isDealerControlled: false,
  };
}

export function updateTableBlindSettings(
  state: TableState,
  params: {
    smallBlind?: number;
    bigBlind?: number;
    manualBlindTarget?: ManualBlindTarget | null;
  },
  now: number = Date.now()
): { ok: boolean; queued?: boolean; error?: string } {
  const hasBlindChange =
    params.smallBlind !== undefined || params.bigBlind !== undefined;

  const previous = state.pendingBlinds ?? state;
  let nextSb = previous.smallBlind;
  let nextBb = previous.bigBlind;

  if (hasBlindChange) {
    if (params.smallBlind !== undefined) {
      nextSb = Math.floor(Number(params.smallBlind));
    }
    if (params.bigBlind !== undefined) {
      nextBb = Math.floor(Number(params.bigBlind));
    }
    if (
      !Number.isFinite(nextSb) ||
      !Number.isFinite(nextBb) ||
      nextSb < 1 ||
      nextSb > MAX_SMALL_BLIND ||
      nextBb <= nextSb ||
      nextBb > MAX_BIG_BLIND
    ) {
      return {
        ok: false,
        error: '小盲须在 1–5000 之间，且大盲须大于小盲（上限 10000）',
      };
    }
  }

  let nextTarget: ManualBlindTarget | null | undefined = undefined;
  if (params.manualBlindTarget !== undefined) {
    if (params.manualBlindTarget === null) {
      nextTarget = null;
    } else {
      const role = params.manualBlindTarget.role;
      const seatIndex = Math.floor(Number(params.manualBlindTarget.seatIndex));
      if (role !== 'dealer' && role !== 'sb' && role !== 'bb') {
        return { ok: false, error: '无效的盲位角色设置' };
      }
      const targetPlayer = state.players.find((p) => p.seatIndex === seatIndex);
      if (!targetPlayer || targetPlayer.chips <= 0) {
        return { ok: false, error: '所选玩家暂无有效筹码，无法指定为盲位' };
      }
      nextTarget = { role, seatIndex };
    }
  }

  const isBetweenHands = state.phase === 'waiting' || state.phase === 'showdown';
  // The settings dialog also submits the existing amounts when only a seat
  // changed. Only an actual blind edit starts a new interval.
  const resetClock = state.autoBlindUpEnabled &&
    (nextSb !== previous.smallBlind || nextBb !== previous.bigBlind);
  if (resetClock) {
    state.blindUpDeadline = null;
    state.pausedBlindUpRemainingMs = null;
  }

  if (isBetweenHands) {
    if (hasBlindChange) {
      state.smallBlind = nextSb;
      state.bigBlind = nextBb;
      state.minRaise = nextBb;
      state.pendingBlinds = null;
      pushLog(state, `盲注级别已调整为 ${nextSb}/${nextBb}`);
    }
    if (nextTarget !== undefined) {
      state.manualBlindTarget = nextTarget;
      if (nextTarget === null) {
        pushLog(state, '下局盲位已恢复自动顺时针轮转');
      } else {
        const p = state.players.find((pl) => pl.seatIndex === nextTarget!.seatIndex);
        const roleName =
          nextTarget.role === 'sb'
            ? '小盲位 (SB)'
            : nextTarget.role === 'bb'
              ? '大盲位 (BB)'
              : '庄位 (D)';
        pushLog(state, `已指定 ${p?.name ?? '玩家'} 担任下局${roleName}`);
      }
    }
    if (resetClock) syncBlindUpClock(state, now);
    return { ok: true, queued: false };
  }

  // Mid-hand: queue safely for the next hand without breaking active pot/raise rules
  if (hasBlindChange) {
    if (nextSb === state.smallBlind && nextBb === state.bigBlind) {
      state.pendingBlinds = null;
    } else {
      state.pendingBlinds = { smallBlind: nextSb, bigBlind: nextBb };
      pushLog(state, `已预约下局盲注调整为 ${nextSb}/${nextBb}`);
    }
  }
  if (nextTarget !== undefined) {
    state.manualBlindTarget = nextTarget;
    if (nextTarget === null) {
      pushLog(state, '已预约下局恢复自动盲位轮转');
    } else {
      const p = state.players.find((pl) => pl.seatIndex === nextTarget!.seatIndex);
      const roleName =
        nextTarget.role === 'sb'
          ? '小盲位 (SB)'
          : nextTarget.role === 'bb'
            ? '大盲位 (BB)'
            : '庄位 (D)';
      pushLog(state, `已预约 ${p?.name ?? '玩家'} 担任下局${roleName}`);
    }
  }
  if (resetClock) syncBlindUpClock(state, now);
  return { ok: true, queued: true };
}

function blindsCapped(smallBlind: number, bigBlind: number): boolean {
  return smallBlind >= MAX_SMALL_BLIND && bigBlind >= MAX_BIG_BLIND;
}

/** An empty room and a paused room both keep their exact unspent time. */
export function syncBlindUpClock(state: TableState, now = Date.now()): void {
  const { smallBlind, bigBlind } = state.pendingBlinds ?? state;
  if (!state.autoBlindUpEnabled || blindsCapped(smallBlind, bigBlind)) {
    state.blindUpDeadline = null;
    state.pausedBlindUpRemainingMs = null;
    return;
  }
  const running = !state.isPaused && state.players.some(p => !p.isBot && p.connected);
  if (!running) {
    if (state.blindUpDeadline !== null) {
      state.pausedBlindUpRemainingMs = Math.max(0, state.blindUpDeadline - now);
      state.blindUpDeadline = null;
    }
  } else if (state.blindUpDeadline === null) {
    state.blindUpDeadline = now + (state.pausedBlindUpRemainingMs ??
      sanitizeBlindUpIntervalSec(state.autoBlindUpIntervalSec) * 1000);
    state.pausedBlindUpRemainingMs = null;
  }
}

/**
 * Advances the auto blind-up clock when its deadline has passed.
 * Between hands the new level applies immediately; mid-hand it is queued
 * via pendingBlinds so the active hand's pot rules stay intact.
 */
export function processAutoBlindUp(
  state: TableState,
  now: number = Date.now()
): { raised: boolean; smallBlind?: number; bigBlind?: number } {
  if (!state.autoBlindUpEnabled || state.isPaused || state.blindUpDeadline === null) {
    return { raised: false };
  }
  if (!Number.isFinite(now) || now < state.blindUpDeadline) {
    return { raised: false };
  }

  const intervalMs = sanitizeBlindUpIntervalSec(state.autoBlindUpIntervalSec) * 1000;
  const elapsed = 1 + Math.floor((now - state.blindUpDeadline) / intervalMs);
  let { smallBlind: nextSb, bigBlind: nextBb } = state.pendingBlinds ?? state;
  // Anchor to the scheduled deadline. A late tick cannot drift the entire
  // tournament clock or skip levels. Even a huge clock jump stops at the cap.
  let advanced = 0;
  while (advanced < elapsed && !blindsCapped(nextSb, nextBb)) {
    nextSb = Math.min(MAX_SMALL_BLIND, Math.max(1, nextSb * 2));
    nextBb = Math.min(MAX_BIG_BLIND, Math.max(nextBb * 2, nextSb + 1));
    advanced++;
  }
  state.blindUpDeadline = blindsCapped(nextSb, nextBb)
    ? null : state.blindUpDeadline + advanced * intervalMs;
  if (!advanced) return { raised: false };
  state.blindLevel += advanced;
  const isBetweenHands = state.phase === 'waiting' || state.phase === 'showdown';
  if (isBetweenHands) {
    state.smallBlind = nextSb;
    state.bigBlind = nextBb;
    state.minRaise = nextBb;
    state.pendingBlinds = null;
    pushLog(state, `⏫ 自动升盲：进入第 ${state.blindLevel} 级（${nextSb}/${nextBb}）`);
  } else {
    state.pendingBlinds = { smallBlind: nextSb, bigBlind: nextBb };
    pushLog(state, `⏫ 自动升盲：下局进入第 ${state.blindLevel} 级（${nextSb}/${nextBb}）`);
  }
  return { raised: true, smallBlind: nextSb, bigBlind: nextBb };
}

export function addPlayerToTable(
  state: TableState,
  params: {
    id: string;
    name: string;
    avatar?: string;
    achievements?: AchievementId[];
    achievementDates?: AchievementDatesMap;
    equippedAchievement?: EquippedAchievementPref;
    winStreak?: number;
    level?: number;
    isBot?: boolean;
    chips?: number;
  }
): { ok: boolean; error?: string } {
  const existing = state.players.find((p) => p.id === params.id);
  if (existing) {
    existing.connected = true;
    delete existing.leaveAfterHand;
    existing.name = params.name;
    if (params.avatar) {
      existing.avatar = params.avatar;
    }
    if (params.achievements) {
      existing.achievements = params.achievements;
    }
    if (params.achievementDates) {
      existing.achievementDates = params.achievementDates;
    }
    if (params.equippedAchievement !== undefined) {
      existing.equippedAchievement = params.equippedAchievement;
    }
    if (typeof params.winStreak === 'number') {
      existing.winStreak = params.winStreak;
    }
    if (typeof params.level === 'number' && params.level >= 1) {
      existing.level = Math.floor(params.level);
    }
    return { ok: true };
  }

  // Standard 52-card deck supports up to 22 players (22*2 + 5 community + 3 burn = 52)
  if (state.players.length >= MAX_TABLE_PLAYERS) {
    return { ok: false, error: '当前牌桌人数已达标准扑克牌组上限（22 人）' };
  }

  const usedSeats = new Set(state.players.map((p) => p.seatIndex));
  let seatIndex = 0;
  while (usedSeats.has(seatIndex)) {
    seatIndex++;
  }

  const now = Date.now();
  const player: TablePlayer = {
    id: params.id,
    name: params.name,
    avatar: params.avatar ?? 'default',
    achievements: params.achievements ?? [],
    achievementDates: params.achievementDates ?? {},
    equippedAchievement: params.equippedAchievement,
    winStreak: params.winStreak ?? 0,
    level: typeof params.level === 'number' && params.level >= 1 ? Math.floor(params.level) : 1,
    seatIndex,
    isBot: Boolean(params.isBot),
    connected: true,
    chips: params.chips ?? state.startingChips,
    holeCards: [],
    inHand: false,
    folded: false,
    allIn: false,
    revealed: false,
    joinedAt: now,
    currentBet: 0,
    totalContributed: 0,
    actedThisRound: false,
  };

  state.players.push(player);
  if (!state.playerStats[player.id]) {
    state.playerStats[player.id] = {
      playerId: player.id,
      playerName: player.name,
      handsPlayed: 0,
      vpipHands: 0,
      handsWon: 0,
      showdownReached: 0,
      showdownWon: 0,
      sessionNetChips: 0,
    };
  }
  if (!state.hostId && !player.isBot) {
    state.hostId = player.id;
  }
  pushLog(state, `${player.name} 加入了牌桌`);
  return { ok: true };
}

/**
 * Seamlessly migrates an existing human seat from an older session playerId to a new playerId
 * (e.g., same logged-in account re-entering from a new tab or device), preventing duplicate seats.
 */
export function rebindPlayerIdInTable(
  state: TableState,
  oldPlayerId: string,
  newPlayerId: string
): boolean {
  if (!oldPlayerId || !newPlayerId) return false;
  if (oldPlayerId === newPlayerId) return true;
  const player = state.players.find((p) => p.id === oldPlayerId && !p.isBot);
  if (!player) return false;
  if (state.players.some((p) => p.id === newPlayerId)) return false;
  // A vacancy is still a participant in this hand. A rebind must never
  // collapse two distinct contributions or historical seats into one id.
  if (state.departedPlayers.some(p => p.id === newPlayerId) ||
      state.handHistory.some(h => h.players.some(p => p.id === oldPlayerId) &&
        h.players.some(p => p.id === newPlayerId))) return false;

  player.id = newPlayerId;
  for (const departed of state.departedPlayers) {
    if (departed.id === oldPlayerId) departed.id = newPlayerId;
  }
  if (state.hostId === oldPlayerId) {
    state.hostId = newPlayerId;
  }
  if (state.currentTurnPlayerId === oldPlayerId) {
    state.currentTurnPlayerId = newPlayerId;
  }
  state.currentHandVpipIds = state.currentHandVpipIds.map((id) =>
    id === oldPlayerId ? newPlayerId : id
  );
  if (state.playerStats[oldPlayerId]) {
    const existingNew = state.playerStats[newPlayerId];
    const oldStats = state.playerStats[oldPlayerId];
    state.playerStats[newPlayerId] = existingNew
      ? {
          ...oldStats,
          playerId: newPlayerId,
          handsPlayed: oldStats.handsPlayed + existingNew.handsPlayed,
          vpipHands: oldStats.vpipHands + existingNew.vpipHands,
          handsWon: oldStats.handsWon + existingNew.handsWon,
          showdownReached: oldStats.showdownReached + existingNew.showdownReached,
          showdownWon: oldStats.showdownWon + existingNew.showdownWon,
          sessionNetChips: oldStats.sessionNetChips + existingNew.sessionNetChips,
        }
      : { ...oldStats, playerId: newPlayerId };
    delete state.playerStats[oldPlayerId];
  }
  for (const act of state.currentHandActions) {
    if (act.playerId === oldPlayerId) act.playerId = newPlayerId;
  }
  for (const point of state.currentPotTimeline) {
    if (point.actorId === oldPlayerId) point.actorId = newPlayerId;
  }
  for (const w of state.winners) {
    if (w.playerId === oldPlayerId) w.playerId = newPlayerId;
  }
  for (const h of state.handHistory) {
    for (const hp of h.players) {
      if (hp.id === oldPlayerId) hp.id = newPlayerId;
    }
    for (const ha of h.actions) {
      if (ha.playerId === oldPlayerId) ha.playerId = newPlayerId;
    }
    for (const point of h.potTimeline) {
      if (point.actorId === oldPlayerId) point.actorId = newPlayerId;
    }
    for (const hw of h.winners) {
      if (hw.playerId === oldPlayerId) hw.playerId = newPlayerId;
    }
  }
  state.handHistoryRevision++;
  return true;
}

export function mustSettleBeforeLeaving(state: TableState, player: TablePlayer): boolean {
  return state.phase !== 'waiting' && state.phase !== 'showdown' && player.inHand && !player.folded &&
    (player.allIn || state.allInRunout);
}

export function removePlayerFromTable(state: TableState, playerId: string): void {
  const idx = state.players.findIndex((p) => p.id === playerId);
  if (idx === -1) return;
  const removed = state.players[idx];

  // A hand that can no longer act cannot be folded by a disconnect, a
  // deliberate exit or the host removing a bot. Keep its cards and seat.
  if (mustSettleBeforeLeaving(state, removed)) {
    removed.connected = false;
    removed.leaveAfterHand = true;
    if (state.isPaused && !state.players.some(p => !p.isBot && p.connected)) {
      setTablePaused(state, false, Date.now(), { force: true });
    }
    return;
  }

  // Other departures force a fold even out of turn or while paused.
  const wasActiveHand = state.phase !== 'waiting' && state.phase !== 'showdown';
  if (wasActiveHand && removed.inHand) {
    // The seat and its id may be reused before the hand ends.
    removed.holeCards = [];
    if (!removed.folded) {
      const now = Date.now();
      foldPlayer(state, removed, now, '离开弃牌');
      if (state.currentTurnPlayerId === playerId) {
        state.pausedTurnRemainingMs = null;
        advanceAfterAction(state, removed.seatIndex, now, { stepAllIn: true });
      } else {
        checkAndAdvanceAfterPassiveFold(state, { stepAllIn: true });
      }
    }
    // If the fold ended the hand it has already been recorded with this seat.
    if (state.phase !== 'waiting' && state.phase !== 'showdown') {
      state.departedPlayers.push(removed);
    }
  }

  const removedName = removed.name;
  state.players.splice(idx, 1);
  if (state.manualBlindTarget?.seatIndex === removed.seatIndex) {
    state.manualBlindTarget = null;
  }
  pushLog(state, `${removedName} 离开了牌桌`);

  if (state.hostId === playerId) {
    const nextHuman = getSortedPlayers(state).find((p) => !p.isBot && p.connected);
    state.hostId = nextHuman?.id ?? null;
  }

  if (state.phase !== 'waiting' && state.phase !== 'showdown') {
    const remainingContenders = state.players.filter((p) => p.inHand && !p.folded);
    if (remainingContenders.length === 1) {
      resolveFoldWin(state, Date.now());
    } else if (remainingContenders.length === 0) {
      state.phase = 'waiting';
      state.allInRunout = false;
      state.nextHandAt = null;
      state.currentTurnPlayerId = null;
      state.turnDeadline = null;
      state.pot = 0;
      state.departedPlayers = [];
    }
  } else if (state.phase === 'showdown') {
    const activePlayers = state.players.filter((p) => p.chips > 0);
    if (activePlayers.length < 2) {
      state.nextHandAt = null;
    }
  }
}

export function rebuyPlayerChips(state: TableState, playerId: string): boolean {
  if (state.allowRebuy === false) return false;
  const player = state.players.find((p) => p.id === playerId);
  if (!player) return false;
  if (player.inHand && !player.folded && state.phase !== 'waiting' && state.phase !== 'showdown') {
    return false;
  }
  if (player.chips >= state.startingChips) return false;
  player.chips = state.startingChips;
  player.lastActionLabel = '补充筹码';
  pushLog(state, `${player.name} 补充了筹码至 ${state.startingChips}`);
  return true;
}

function pushLog(state: TableState, message: string): void {
  state.actionLog.unshift(message);
  if (state.actionLog.length > 24) {
    state.actionLog.length = 24;
  }
}

function recordActionAndPot(
  state: TableState,
  params: {
    playerId: string;
    playerName: string;
    actionType: string;
    actionLabel: string;
    amountAdded: number;
    timestamp: number;
  }
): void {
  const actionItem: HandReplayAction = {
    street: state.phase,
    playerId: params.playerId,
    playerName: params.playerName,
    actionType: params.actionType,
    actionLabel: params.actionLabel,
    amountAdded: params.amountAdded,
    potAfter: state.pot,
    timestamp: params.timestamp,
  };
  state.currentHandActions.push(actionItem);

  if (params.amountAdded > 0) {
    const pt: PotTimelinePoint = {
      step: state.currentPotTimeline.length + 1,
      street: state.phase,
      actorId: params.playerId,
      actorName: params.playerName,
      actionType: params.actionType,
      actionLabel: params.actionLabel,
      amountAdded: params.amountAdded,
      potAfter: state.pot,
      timestamp: params.timestamp,
    };
    state.currentPotTimeline.push(pt);
  }
}

export function canStartHand(state: TableState): boolean {
  if (state.phase !== 'waiting' && state.phase !== 'showdown') {
    return false;
  }
  const eligible = state.players.filter((p) => p.chips > 0 && !p.leaveAfterHand);
  return eligible.length >= 2;
}

/** Used by the lobby controls and scheduler before the server tops up bots. */
export function canDealAfterBotRebuys(
  state: Pick<TableState | ClientTableView, 'phase' | 'players' | 'allowRebuy'>
): boolean {
  if (state.phase !== 'waiting' && state.phase !== 'showdown') return false;
  return state.players.filter(p =>
    !('leaveAfterHand' in p && p.leaveAfterHand) &&
    (p.chips > 0 || (p.isBot && state.allowRebuy !== false))
  ).length >= 2;
}

export function canPauseSoloBotTable(
  state: Pick<TableState, 'players'> | Pick<ClientTableView, 'players'>,
  actorId?: string
): boolean {
  const humans = state.players.filter((p) => !p.isBot);
  const bots = state.players.filter((p) => p.isBot);
  if (humans.length !== 1 || bots.length < 1) {
    return false;
  }
  if (actorId && humans[0].id !== actorId) {
    return false;
  }
  return true;
}

export function setTablePaused(
  state: TableState,
  paused: boolean,
  now: number = Date.now(),
  options?: { force?: boolean }
): { ok: boolean; changed: boolean; error?: string } {
  if (paused) {
    if (!options?.force && !canPauseSoloBotTable(state)) {
      return {
        ok: false,
        changed: false,
        error: '仅在除你以外全部为陪练时可使用暂停功能',
      };
    }
    if (state.isPaused) {
      return { ok: true, changed: false };
    }
    if (
      state.phase !== 'waiting' &&
      state.phase !== 'showdown' &&
      !state.allInRunout &&
      state.currentTurnPlayerId &&
      state.turnDeadline !== null
    ) {
      state.pausedTurnRemainingMs = Math.max(1000, state.turnDeadline - now);
      state.turnDeadline = null;
    } else {
      state.pausedTurnRemainingMs = null;
    }

    if (state.phase === 'showdown' && state.autoNextHandEnabled && state.nextHandAt !== null) {
      state.pausedNextHandRemainingMs = Math.max(500, state.nextHandAt - now);
      state.nextHandAt = null;
    } else {
      state.pausedNextHandRemainingMs = null;
    }

    processAutoBlindUp(state, now);
    state.isPaused = true;
    syncBlindUpClock(state, now);
    return { ok: true, changed: true };
  }

  if (!state.isPaused) {
    return { ok: true, changed: false };
  }

  state.isPaused = false;
  if (
    state.phase !== 'waiting' &&
    state.phase !== 'showdown' &&
    !state.allInRunout &&
    state.currentTurnPlayerId
  ) {
    if (state.pausedTurnRemainingMs !== null) {
      state.turnDeadline = now + Math.max(1000, state.pausedTurnRemainingMs);
    } else if (state.turnTimeoutSec > 0 && state.turnDeadline === null) {
      state.turnDeadline = computeTurnDeadline(state, now);
    }
  }
  state.pausedTurnRemainingMs = null;

  if (state.phase === 'showdown' && state.autoNextHandEnabled && state.pausedNextHandRemainingMs !== null) {
    state.nextHandAt = now + Math.max(500, state.pausedNextHandRemainingMs);
  }
  state.pausedNextHandRemainingMs = null;

  syncBlindUpClock(state, now);

  return { ok: true, changed: true };
}

export function startNewHand(
  state: TableState,
  rng: () => number = Math.random,
  now: number = Date.now(),
  options: EngineOptions = {}
): { ok: boolean; error?: string } {
  if (state.isPaused) {
    return { ok: false, error: '牌局已暂停，请先继续牌局' };
  }
  if (state.phase !== 'waiting' && state.phase !== 'showdown') {
    return { ok: false, error: '当前牌局尚未结束' };
  }
  // Standalone engine users may not have a room broadcast to release these seats.
  for (const p of state.players.filter(p => p.leaveAfterHand)) removePlayerFromTable(state, p.id);
  const eligible = getSortedPlayers(state).filter((p) => p.chips > 0);
  if (eligible.length < 2) {
    return { ok: false, error: '至少需要 2 名有筹码的玩家才能开始牌局' };
  }

  // A player can start the next hand between the deadline and the next
  // watchdog tick. Resolve that boundary before posting either blind.
  processAutoBlindUp(state, now);
  if (state.pendingBlinds) {
    state.smallBlind = state.pendingBlinds.smallBlind;
    state.bigBlind = state.pendingBlinds.bigBlind;
    state.pendingBlinds = null;
  }

  state.handNumber += 1;
  state.phase = 'preflop';
  state.allInRunout = false;
  state.nextHandAt = null;
  state.pausedTurnRemainingMs = null;
  state.pausedNextHandRemainingMs = null;
  state.pot = 0;
  state.departedPlayers = [];
  state.currentBet = 0;
  state.minRaise = state.bigBlind;
  state.communityCards = [];
  state.winners = [];
  state.currentPotTimeline = [];
  state.currentHandActions = [];
  state.currentHandVpipIds = [];
  state.currentHandRecorded = false;
  state.deck = createDeck(rng);

  for (const p of state.players) {
    p.holeCards = [];
    p.handStartingChips = p.chips;
    p.inHand = p.chips > 0;
    p.folded = !p.inHand;
    p.allIn = false;
    p.revealed = false;
    p.currentBet = 0;
    p.totalContributed = 0;
    p.actedThisRound = false;
    p.lastActionLabel = undefined;
  }

  // Resolve Dealer / SB / BB seats (respecting any one-shot manual blind target, then resuming clockwise rotation)
  const resolvedSeats = resolveNextHandSeats(state);
  state.manualBlindTarget = null;

  const dealer = state.players.find((p) => p.seatIndex === resolvedSeats.dealerSeatIndex)!;
  const sbPlayer = state.players.find((p) => p.seatIndex === resolvedSeats.smallBlindSeatIndex)!;
  const bbPlayer = state.players.find((p) => p.seatIndex === resolvedSeats.bigBlindSeatIndex)!;

  state.dealerSeatIndex = dealer.seatIndex;
  state.smallBlindSeatIndex = sbPlayer.seatIndex;
  state.bigBlindSeatIndex = bbPlayer.seatIndex;

  postBlind(state, sbPlayer, state.smallBlind, '小盲', now);
  postBlind(state, bbPlayer, state.bigBlind, '大盲', now);

  // The full big blind applies as long as two stacks can contest it.
  state.currentBet = state.bigBlind;

  // Deal 2 hole cards clockwise starting from Small Blind (first active seat left of Dealer)
  const inHandSorted = getSortedPlayers(state).filter((p) => p.inHand);
  const sbIdx = inHandSorted.findIndex((p) => p.seatIndex === sbPlayer.seatIndex);
  const dealOrder =
    sbIdx >= 0
      ? [...inHandSorted.slice(sbIdx), ...inHandSorted.slice(0, sbIdx)]
      : inHandSorted;

  for (let round = 0; round < 2; round++) {
    for (const p of dealOrder) {
      const card = state.deck.pop();
      if (card) p.holeCards.push(card);
    }
  }

  pushLog(state, `--- 第 ${state.handNumber} 局开始 (盲注 ${state.smallBlind}/${state.bigBlind}) ---`);

  // Determine first actor preflop
  const firstCandidate =
    eligible.length === 2
      ? sbPlayer
      : findNextSeatPlayer(state.players, bbPlayer.seatIndex, (p) => p.inHand && !p.folded && !p.allIn);

  if (updateCallTarget(state) && firstCandidate && !firstCandidate.allIn) {
    state.currentTurnPlayerId = firstCandidate.id;
    state.turnDeadline = computeTurnDeadline(state, now);
  } else {
    finishBetting(state, now, options);
  }

  return { ok: true };
}

function postBlind(
  state: TableState,
  player: TablePlayer,
  amount: number,
  label: string,
  now: number
): void {
  const actual = Math.min(player.chips, amount);
  player.chips -= actual;
  player.currentBet += actual;
  player.totalContributed += actual;
  state.pot += actual;
  if (player.chips === 0) {
    player.allIn = true;
    player.lastActionLabel = `${label}全下 ${actual}`;
  } else {
    player.lastActionLabel = `${label} ${actual}`;
  }
  recordActionAndPot(state, {
    playerId: player.id,
    playerName: player.name,
    actionType: 'blind',
    actionLabel: player.lastActionLabel,
    amountAdded: actual,
    timestamp: now,
  });
}

function countNonFoldedPlayers(state: TableState): number {
  return state.players.filter((p) => p.inHand && !p.folded).length;
}

// Once only one stack remains, it can only match an actual live wager.
// This can change after a fold, a departure or posting a short blind.
function updateCallTarget(state: TableState): boolean {
  const live = state.players.filter(p => p.inHand && !p.folded);
  const able = live.filter(p => !p.allIn);
  if (able.length >= 2) return true;
  state.currentBet = Math.max(0, ...live.map(p => p.currentBet));
  return able.length === 1 && able[0].currentBet < state.currentBet;
}

function finishBetting(state: TableState, now: number, options: EngineOptions): void {
  if (options.stepAllIn && state.phase !== 'river') {
    state.allInRunout = true;
    state.currentTurnPlayerId = null;
    state.turnDeadline = null;
  } else {
    runOutToShowdown(state, now);
  }
}

export function getAvailableActions(state: TableState, playerId: string): AvailableActions | null {
  if (
    state.phase === 'waiting' ||
    state.phase === 'showdown' ||
    state.allInRunout ||
    state.currentTurnPlayerId !== playerId
  ) {
    return null;
  }

  const player = state.players.find((p) => p.id === playerId);
  if (!player || !player.inHand || player.folded || player.allIn) {
    return null;
  }

  const toCall = Math.max(0, state.currentBet - player.currentBet);
  const canCheck = toCall === 0;
  const canCall = toCall > 0;
  const callAmount = Math.min(toCall, player.chips);

  const maxTotalBet = player.currentBet + player.chips;
  const isOpeningBet = state.currentBet === 0;
  // TDA 49: short all-ins accumulate relative to each player's last action.
  const isRaiseLocked = player.actedThisRound && toCall < state.minRaise;
  const minRaiseTarget = Math.min(
    maxTotalBet,
    isOpeningBet ? state.bigBlind : state.currentBet + state.minRaise
  );
  const canRaise = !isRaiseLocked && maxTotalBet > state.currentBet &&
    state.players.some(p => p.id !== playerId && p.inHand && !p.folded && !p.allIn &&
      p.currentBet + p.chips > state.currentBet);

  return {
    canFold: true,
    canCheck,
    canCall,
    callAmount,
    canRaise,
    isOpeningBet,
    minRaiseTo: minRaiseTarget,
    maxRaiseTo: maxTotalBet,
  };
}

function foldPlayer(state: TableState, player: TablePlayer, now: number, label: string): void {
  player.folded = true;
  player.actedThisRound = true;
  player.lastActionLabel = label;
  pushLog(state, `${player.name} ${label}`);
  recordActionAndPot(state, {
    playerId: player.id,
    playerName: player.name,
    actionType: 'fold',
    actionLabel: label,
    amountAdded: 0,
    timestamp: now,
  });
}

export function applyPlayerAction(
  state: TableState,
  playerId: string,
  action: PlayerAction,
  now: number = Date.now(),
  options: EngineOptions = {}
): { ok: boolean; error?: string; handFinished?: boolean } {
  if (state.isPaused) {
    return { ok: false, error: '牌局已暂停，请先继续牌局' };
  }
  const available = getAvailableActions(state, playerId);
  if (!available) {
    return { ok: false, error: '当前不是你的行动回合' };
  }

  const player = state.players.find((p) => p.id === playerId)!;

  if (action.type === 'fold') {
    foldPlayer(state, player, now, '弃牌');
  } else if (action.type === 'check') {
    if (!available.canCheck) {
      return { ok: false, error: '当前需要跟注或弃牌，不能让牌' };
    }
    player.actedThisRound = true;
    player.lastActionLabel = '让牌';
    pushLog(state, `${player.name} 让牌`);
    recordActionAndPot(state, {
      playerId: player.id,
      playerName: player.name,
      actionType: 'check',
      actionLabel: '让牌',
      amountAdded: 0,
      timestamp: now,
    });
  } else if (action.type === 'call') {
    if (!available.canCall) {
      player.actedThisRound = true;
      player.lastActionLabel = '让牌';
      pushLog(state, `${player.name} 让牌`);
      recordActionAndPot(state, {
        playerId: player.id,
        playerName: player.name,
        actionType: 'check',
        actionLabel: '让牌',
        amountAdded: 0,
        timestamp: now,
      });
    } else {
      const paid = available.callAmount;
      player.chips -= paid;
      player.currentBet += paid;
      player.totalContributed += paid;
      state.pot += paid;
      player.actedThisRound = true;
      if (state.phase === 'preflop' && !state.currentHandVpipIds.includes(player.id)) {
        state.currentHandVpipIds.push(player.id);
      }
      if (player.chips === 0) {
        player.allIn = true;
        player.lastActionLabel = `全下 ${player.currentBet}`;
        pushLog(state, `${player.name} 跟注全下 ${paid}`);
      } else {
        player.lastActionLabel = `跟注 ${paid}`;
        pushLog(state, `${player.name} 跟注 ${paid}`);
      }
      recordActionAndPot(state, {
        playerId: player.id,
        playerName: player.name,
        actionType: player.allIn ? 'allin' : 'call',
        actionLabel: player.lastActionLabel,
        amountAdded: paid,
        timestamp: now,
      });
    }
  } else if (action.type === 'raise') {
    if (!available.canRaise) {
      return { ok: false, error: '当前筹码不足以加注' };
    }
    if (
      action.amount !== undefined &&
      (typeof action.amount !== 'number' || !Number.isFinite(action.amount))
    ) {
      return { ok: false, error: '加注金额无效' };
    }
    const targetBet = Math.floor(action.amount ?? available.minRaiseTo);
    const clampedTarget = Math.max(
      available.minRaiseTo,
      Math.min(available.maxRaiseTo, targetBet)
    );
    const addedChips = clampedTarget - player.currentBet;
    if (!Number.isFinite(addedChips) || addedChips <= 0) {
      return { ok: false, error: '加注金额无效' };
    }

    const prevCurrentBet = state.currentBet;
    const isOpeningBet = prevCurrentBet === 0;

    player.chips -= addedChips;
    player.currentBet = clampedTarget;
    player.totalContributed += addedChips;
    state.pot += addedChips;
    player.actedThisRound = true;

    if (state.phase === 'preflop' && !state.currentHandVpipIds.includes(player.id)) {
      state.currentHandVpipIds.push(player.id);
    }

    // Only the increase over the immediately preceding wager sets a new minimum.
    state.minRaise = Math.max(state.minRaise, clampedTarget - prevCurrentBet);
    state.currentBet = clampedTarget;

    if (player.chips === 0) {
      player.allIn = true;
      player.lastActionLabel = `全下 ${clampedTarget}`;
      pushLog(state, `${player.name} 全下至 ${clampedTarget}`);
    } else if (isOpeningBet) {
      player.lastActionLabel = `下注 ${clampedTarget}`;
      pushLog(state, `${player.name} 下注 ${clampedTarget}`);
    } else {
      player.lastActionLabel = `加注至 ${clampedTarget}`;
      pushLog(state, `${player.name} 加注至 ${clampedTarget}`);
    }
    recordActionAndPot(state, {
      playerId: player.id,
      playerName: player.name,
      actionType: player.allIn ? 'allin' : isOpeningBet ? 'bet' : 'raise',
      actionLabel: player.lastActionLabel,
      amountAdded: addedChips,
      timestamp: now,
    });
  } else {
    // Runtime callers (e.g. WebSocket payloads) can send an unknown action type.
    // Reject it before advancing, otherwise the turn would silently pass (or be
    // re-armed to the same player) and the turn deadline would be refreshed.
    return { ok: false, error: '未知操作类型' };
  }

  return advanceAfterAction(state, player.seatIndex, now, options);
}

function checkAndAdvanceAfterPassiveFold(
  state: TableState,
  options: EngineOptions = {}
): void {
  const now = Date.now();
  if (countNonFoldedPlayers(state) <= 1) {
    resolveFoldWin(state, now);
    return;
  }

  if (!updateCallTarget(state)) finishBetting(state, now, options);
}

function advanceAfterAction(
  state: TableState,
  lastActorSeatIndex: number,
  now: number,
  options: EngineOptions = {}
): { ok: boolean; handFinished?: boolean } {
  // 1. Only one non-folded player left -> instant pot win
  if (countNonFoldedPlayers(state) <= 1) {
    resolveFoldWin(state, now);
    return { ok: true, handFinished: true };
  }

  // 2. Check if betting round is complete
  if (!updateCallTarget(state)) {
    finishBetting(state, now, options);
    return { ok: true, handFinished: !state.allInRunout };
  }

  const nextActor = findNextSeatPlayer(
    state.players,
    lastActorSeatIndex,
    (p) => p.inHand && !p.folded && !p.allIn && (!p.actedThisRound || p.currentBet < state.currentBet)
  );
  if (nextActor) {
    state.currentTurnPlayerId = nextActor.id;
    state.turnDeadline = computeTurnDeadline(state, now);
    return { ok: true, handFinished: false };
  }

  // Otherwise advance to next street
  advanceToNextStreet(state, now, options);
  return { ok: true, handFinished: state.phase === 'showdown' };
}

function resetStreetBets(state: TableState): void {
  for (const p of state.players) {
    p.currentBet = 0;
    p.actedThisRound = false;
    if (p.inHand && !p.folded && !p.allIn) {
      p.lastActionLabel = undefined;
    }
  }
  state.currentBet = 0;
  state.minRaise = state.bigBlind;
}

function advanceToNextStreet(
  state: TableState,
  now: number,
  options: EngineOptions = {}
): void {
  resetStreetBets(state);

  if (state.phase === 'preflop') {
    state.phase = 'flop';
    dealCommunityCards(state, 3);
    pushLog(state, '发出翻牌 (Flop)');
  } else if (state.phase === 'flop') {
    state.phase = 'turn';
    dealCommunityCards(state, 1);
    pushLog(state, '发出转牌 (Turn)');
  } else if (state.phase === 'turn') {
    state.phase = 'river';
    dealCommunityCards(state, 1);
    pushLog(state, '发出河牌 (River)');
  } else if (state.phase === 'river') {
    resolveShowdown(state, now);
    return;
  }

  const firstPostflopActor = findNextSeatPlayer(
    state.players,
    state.dealerSeatIndex,
    (p) => p.inHand && !p.folded && !p.allIn
  );

  if (!firstPostflopActor || !updateCallTarget(state)) {
    finishBetting(state, now, options);
    return;
  }

  state.currentTurnPlayerId = firstPostflopActor.id;
  state.turnDeadline = computeTurnDeadline(state, now);
}

/**
 * Advances exactly ONE community street during an active All-in automatic runout.
 */
export function advanceAllInRunoutStep(
  state: TableState,
  now: number = Date.now()
): { ok: boolean; street?: StreetPhase; finished: boolean } {
  if (state.isPaused) {
    return { ok: false, finished: false };
  }
  if (!state.allInRunout || state.phase === 'waiting' || state.phase === 'showdown') {
    return { ok: false, finished: state.phase === 'showdown' };
  }

  resetStreetBets(state);

  if (state.phase === 'preflop') {
    state.phase = 'flop';
    dealCommunityCards(state, 3);
    pushLog(state, 'All-in 自动发出翻牌 (Flop)');
    return { ok: true, street: 'flop', finished: false };
  }
  if (state.phase === 'flop') {
    state.phase = 'turn';
    dealCommunityCards(state, 1);
    pushLog(state, 'All-in 自动发出转牌 (Turn)');
    return { ok: true, street: 'turn', finished: false };
  }
  if (state.phase === 'turn') {
    state.phase = 'river';
    dealCommunityCards(state, 1);
    pushLog(state, 'All-in 自动发出河牌 (River)');
    return { ok: true, street: 'river', finished: false };
  }

  state.allInRunout = false;
  resolveShowdown(state, now);
  return { ok: true, street: 'showdown', finished: true };
}

/**
 * Allows a seated player to voluntarily reveal their hole cards at showdown / hand end.
 */
export function revealPlayerCards(
  state: TableState,
  playerId: string
): { ok: boolean; error?: string } {
  if (state.phase !== 'showdown') {
    return { ok: false, error: '仅可在牌局结束后亮牌' };
  }
  const player = state.players.find((p) => p.id === playerId);
  if (!player || player.holeCards.length !== 2) {
    return { ok: false, error: '当前没有可展示的底牌' };
  }
  if (player.revealed) {
    return { ok: true };
  }
  player.revealed = true;
  player.lastActionLabel = '亮牌';
  pushLog(state, `${player.name} 亮出了手牌`);

  const latestRecord = state.handHistory[state.handHistory.length - 1];
  if (latestRecord && latestRecord.handNumber === state.handNumber) {
    const snap = latestRecord.players.find((sp) => sp.id === playerId);
    if (snap) {
      snap.revealed = true;
      snap.holeCards = [...player.holeCards];
      state.handHistoryRevision++;
    }
  }
  return { ok: true };
}

/**
 * Reveals all in-hand bots' hole cards for the current finished showdown hand
 * (used when the host enables botAutoReveal while already at showdown).
 */
export function revealAllBotCardsInShowdown(state: TableState): boolean {
  if (state.phase !== 'showdown') return false;
  let changed = false;
  const latestRecord = state.handHistory[state.handHistory.length - 1];
  const matchesCurrentHand = Boolean(latestRecord && latestRecord.handNumber === state.handNumber);

  for (const p of state.players) {
    if (!p.isBot || !p.inHand || p.holeCards.length !== 2) continue;
    if (!p.revealed) {
      p.revealed = true;
      changed = true;
    }
    if (matchesCurrentHand && latestRecord) {
      const snap = latestRecord.players.find((sp) => sp.id === p.id);
      if (snap && !snap.revealed) {
        snap.revealed = true;
        snap.holeCards = [...p.holeCards];
        changed = true;
      }
    }
  }
  if (changed) state.handHistoryRevision++;
  return changed;
}

function dealCommunityCards(state: TableState, count: number): void {
  if (state.deck.length > count) {
    state.deck.pop();
  }
  for (let i = 0; i < count; i++) {
    const card = state.deck.pop();
    if (card) state.communityCards.push(card);
  }
}

function runOutToShowdown(state: TableState, now: number): void {
  while (state.communityCards.length < 5 && state.deck.length > 0) {
    const needed = state.communityCards.length === 0 ? 3 : 1;
    dealCommunityCards(state, Math.min(needed, 5 - state.communityCards.length));
  }
  resolveShowdown(state, now);
}

function finalizeHandReplayAndStats(state: TableState, now: number): void {
  if (state.currentHandRecorded) return;
  state.currentHandRecorded = true;

  const winnerMap = new Map(state.winners.map((w) => [w.playerId, w]));
  const nonFoldedCount = countNonFoldedPlayers(state);
  const wonByFoldOnly = nonFoldedCount <= 1;
  const participants = getHandParticipants(state).sort((a, b) => a.seatIndex - b.seatIndex);
  for (const p of participants) {
    const prev = state.playerStats[p.id] ?? {
      playerId: p.id,
      playerName: p.name,
      handsPlayed: 0,
      vpipHands: 0,
      handsWon: 0,
      showdownReached: 0,
      showdownWon: 0,
      sessionNetChips: 0,
    };
    prev.playerName = p.name;
    prev.handsPlayed += 1;
    if (state.currentHandVpipIds.includes(p.id)) {
      prev.vpipHands += 1;
    }
    const w = winnerMap.get(p.id);
    const won = Boolean(w);
    const handNet = (w?.amount ?? 0) - p.totalContributed;
    prev.sessionNetChips = (prev.sessionNetChips ?? 0) + handNet;
    if (won) {
      prev.handsWon += 1;
    }
    if (!wonByFoldOnly && !p.folded) {
      prev.showdownReached += 1;
      if (won) {
        prev.showdownWon += 1;
      }
    }
    state.playerStats[p.id] = prev;
  }

  if (state.botAutoReveal) {
    for (const p of state.players) {
      if (p.isBot && p.inHand && p.holeCards.length === 2) {
        p.revealed = true;
      }
    }
  }

  const record: HandReplayRecord = {
    handNumber: state.handNumber,
    timestamp: now,
    smallBlind: state.smallBlind,
    bigBlind: state.bigBlind,
    pot: state.pot,
    dealerSeatIndex: state.dealerSeatIndex,
    smallBlindSeatIndex: state.smallBlindSeatIndex,
    bigBlindSeatIndex: state.bigBlindSeatIndex,
    communityCards: [...state.communityCards],
    winners: [...state.winners],
    players: participants.map((p) => {
      const netChange = (winnerMap.get(p.id)?.amount ?? 0) - p.totalContributed;
      const autoPublic = !wonByFoldOnly && !p.folded;
      return {
        id: p.id,
        name: p.name,
        avatar: p.avatar,
        seatIndex: p.seatIndex,
        // A folded player may already have topped up for the next hand.
        chipsAfter: p.handStartingChips === undefined ? p.chips : p.handStartingChips + netChange,
        netChange,
        folded: p.folded,
        allIn: p.allIn,
        revealed: Boolean(p.revealed || autoPublic),
        holeCards: p.holeCards.length > 0 ? [...p.holeCards] : null,
      };
    }),
    actions: [...state.currentHandActions],
    potTimeline: [...state.currentPotTimeline],
  };

  state.handHistory.push(record);
  state.handHistoryRevision++;
  if (state.handHistory.length > MAX_HAND_HISTORY) {
    state.handHistory.splice(0, state.handHistory.length - MAX_HAND_HISTORY);
  }

  state.nextHandAt =
    state.autoNextHandEnabled && canStartHand(state)
      ? now + AUTO_NEXT_HAND_DELAY_MS
      : null;
}

function refundUncalledExcess(state: TableState, player: TablePlayer, now: number): void {
  const matched = Math.max(0, ...[...state.players, ...state.departedPlayers]
    .filter(p => p !== player).map(p => p.totalContributed));
  const excess = player.totalContributed - matched;
  if (excess <= 0) return;

  // An uncalled shove is a refund, not a contested win or an all-in achievement.
  player.chips += excess;
  player.totalContributed -= excess;
  player.allIn = false;
  state.pot -= excess;
  state.currentPotTimeline.push({
    step: state.currentPotTimeline.length + 1,
    street: state.currentPotTimeline.at(-1)?.street ?? 'preflop',
    actorId: player.id,
    actorName: player.name,
    actionType: 'refund',
    actionLabel: `退回超额 ${excess}`,
    amountAdded: -excess,
    potAfter: state.pot,
    timestamp: now,
  });
  pushLog(state, `${player.name} 退回未被跟注筹码 ${excess}`);
}

function resolveFoldWin(state: TableState, now: number = Date.now()): void {
  const winner = state.players.find((p) => p.inHand && !p.folded);
  state.phase = 'showdown';
  state.allInRunout = false;
  state.currentTurnPlayerId = null;
  state.turnDeadline = null;

  if (!winner) return;
  refundUncalledExcess(state, winner, now);

  const totalPot = state.pot;
  winner.chips += totalPot;
  const netChange = totalPot - winner.totalContributed;

  state.winners = [
    {
      playerId: winner.id,
      playerName: winner.name,
      amount: totalPot,
      handName: '对手全部弃牌',
      bestCards: [],
      netChange,
    },
  ];
  pushLog(state, `${winner.name} 赢得底池 ${totalPot}（对手弃牌）`);
  finalizeHandReplayAndStats(state, now);
}

function resolveShowdown(state: TableState, now: number = Date.now()): void {
  state.phase = 'showdown';
  state.allInRunout = false;
  state.currentTurnPlayerId = null;
  state.turnDeadline = null;

  const contenders = state.players.filter((p) => p.inHand && !p.folded);
  if (contenders.length === 0) return;

  const highest = contenders.reduce((a, b) => a.totalContributed >= b.totalContributed ? a : b);
  refundUncalledExcess(state, highest, now);

  const evals = new Map<string, ReturnType<typeof evaluateBestHand>>();
  for (const p of contenders) {
    evals.set(p.id, evaluateBestHand([...p.holeCards, ...state.communityCards]));
  }

  // TDA 21 and 23: distribute odd chips once per pot, clockwise from the
  // button. Different folded contributions do not create separate pots.
  const order = (p: TablePlayer) => oddChipOrder(p.seatIndex, state.dealerSeatIndex);
  const clockwise = [...contenders].sort((a, b) => order(a) - order(b));
  const payouts = new Map<string, number>();
  const splitWinners = new Set<string>();
  for (const pot of computeSidePots(state)) {
    const eligible = clockwise.filter(p => pot.eligiblePlayerIds.includes(p.id));
    const best = Math.max(...eligible.map(p => evals.get(p.id)!.score));
    const tied = eligible.filter(p => evals.get(p.id)!.score === best);
    const share = Math.floor(pot.amount / tied.length);
    const remainder = pot.amount % tied.length;
    tied.forEach((p, i) => {
      if (tied.length > 1) splitWinners.add(p.id);
      payouts.set(p.id, (payouts.get(p.id) ?? 0) + share + Number(i < remainder));
    });
  }

  const winners: WinnerInfo[] = [];
  for (const p of contenders) {
    const won = payouts.get(p.id) ?? 0;
    if (won > 0) {
      p.chips += won;
      const ev = evals.get(p.id)!;
      winners.push({
        playerId: p.id,
        playerName: p.name,
        amount: won,
        handName: ev.categoryName,
        bestCards: ev.bestCards,
        splitPot: splitWinners.has(p.id),
        netChange: won - p.totalContributed,
      });
      pushLog(state, `${p.name} 以【${ev.categoryName}】赢得 ${won}`);
    }
  }

  state.winners = winners;
  finalizeHandReplayAndStats(state, now);
}

/**
 * Computes itemized Main Pot + Side Pot(s) from current contributions and dead money.
 */
export function computeSidePots(state: TableState): SidePotInfo[] {
  if (state.pot <= 0) return [];
  // The roster can change while the final result is still on screen.
  // A settled player's investment equals their payout minus their net result.
  const record = state.handHistory.at(-1);
  if (state.phase === 'showdown' && state.currentHandRecorded && record?.handNumber === state.handNumber) {
    const payouts = new Map(record.winners.map(w => [w.playerId, w.amount]));
    return itemizePots(record.players.map(p => ({
      id: p.id, folded: p.folded, totalContributed: (payouts.get(p.id) ?? 0) - p.netChange,
    })));
  }
  return itemizePots(getHandParticipants(state));
}

export interface SanitizeTableOptions {
  includeHandHistory?: boolean;
}

/**
 * Produces a player-specific copy of a single completed hand replay record,
 * hiding unrevealed opponents' hole cards from the viewer.
 */
export function sanitizeHandReplayRecord(
  record: HandReplayRecord,
  viewerId: string
): HandReplayRecord {
  return {
    ...record,
    players: record.players.map((sp) => ({
      ...sp,
      holeCards: sp.id === viewerId || sp.revealed ? sp.holeCards : null,
    })),
  };
}

/**
 * Produces a player-specific view where opponents' hole cards remain hidden until showdown/all-in runout/reveal.
 */
export function sanitizeTableForPlayer(
  state: TableState,
  viewerId: string,
  options: SanitizeTableOptions = {}
): ClientTableView {
  const showAllContenders =
    (state.phase === 'showdown' || state.allInRunout) && countNonFoldedPlayers(state) >= 2;

  const players: ClientPlayerView[] = getSortedPlayers(state).map((p) => {
    const isSelf = p.id === viewerId;
    const revealCards =
      isSelf || Boolean(p.revealed) || (showAllContenders && p.inHand && !p.folded);
    const holeCards = revealCards && p.holeCards.length > 0 ? p.holeCards : null;
    const handEvaluation =
      holeCards && holeCards.length === 2 && !p.folded
        ? evaluateBestHand([...holeCards, ...state.communityCards])
        : null;

    return {
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      seatIndex: p.seatIndex,
      isBot: p.isBot,
      connected: p.connected,
      chips: p.chips,
      holeCards,
      cardCount: p.holeCards.length,
      inHand: p.inHand,
      folded: p.folded,
      allIn: p.allIn,
      revealed: Boolean(p.revealed),
      joinedAt: p.joinedAt,
      currentBet: p.currentBet,
      totalContributed: p.totalContributed,
      lastActionLabel: p.lastActionLabel,
      handEvaluation,
      achievements: p.achievements ?? [],
      achievementDates: p.achievementDates ?? {},
      equippedAchievement: p.equippedAchievement,
      winStreak: p.winStreak ?? 0,
      level: p.level ?? 1,
    };
  });

  const viewer = state.players.find((p) => p.id === viewerId);
  const myHandEvaluation =
    viewer && viewer.holeCards.length === 2 && !viewer.folded
      ? evaluateBestHand([...viewer.holeCards, ...state.communityCards])
      : null;

  const alreadyPublicContender = Boolean(
    viewer && showAllContenders && viewer.inHand && !viewer.folded
  );
  const canRevealMyCards = Boolean(
    state.phase === 'showdown' &&
      viewer &&
      viewer.holeCards.length === 2 &&
      !viewer.revealed &&
      !alreadyPublicContender
  );

  const sanitizedHistory: HandReplayRecord[] =
    options.includeHandHistory === false
      ? []
      : state.handHistory.map((h) => sanitizeHandReplayRecord(h, viewerId));

  return {
    roomId: state.roomId,
    viewerId,
    hostId: state.hostId,
    phase: state.phase,
    handNumber: state.handNumber,
    smallBlind: state.smallBlind,
    bigBlind: state.bigBlind,
    startingChips: state.startingChips,
    allowRebuy: state.allowRebuy,
    botAutoReveal: Boolean(state.botAutoReveal),
    dealerSeatIndex: state.dealerSeatIndex,
    smallBlindSeatIndex: state.smallBlindSeatIndex,
    bigBlindSeatIndex: state.bigBlindSeatIndex,
    manualBlindTarget: state.manualBlindTarget,
    pendingBlinds: state.pendingBlinds,
    previewNextBlinds: resolveNextHandSeats(state),
    currentTurnPlayerId: state.currentTurnPlayerId,
    turnTimeoutSec: state.turnTimeoutSec,
    turnDeadline: state.turnDeadline,
    allInRunout: state.allInRunout,
    nextHandAt: state.nextHandAt,
    autoNextHandEnabled: state.autoNextHandEnabled,
    autoBlindUpEnabled: state.autoBlindUpEnabled,
    autoBlindUpIntervalSec: state.autoBlindUpIntervalSec,
    blindLevel: state.blindLevel,
    blindUpDeadline: state.blindUpDeadline,
    pausedBlindUpRemainingMs: state.pausedBlindUpRemainingMs,
    isPaused: Boolean(state.isPaused),
    pausedTurnRemainingMs: state.pausedTurnRemainingMs ?? null,
    pausedNextHandRemainingMs: state.pausedNextHandRemainingMs ?? null,
    canRevealMyCards,
    pot: state.pot,
    sidePots: computeSidePots(state),
    currentBet: state.currentBet,
    minRaise: state.minRaise,
    communityCards: state.communityCards,
    players,
    winners: state.winners,
    actionLog: state.actionLog,
    analytics: {
      currentPotTimeline: state.currentPotTimeline,
      handHistory: sanitizedHistory,
      playerStats: state.playerStats,
    },
    myAvailableActions: getAvailableActions(state, viewerId),
    myHandEvaluation,
  };
}
