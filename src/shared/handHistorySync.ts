import type {
  ClientTableView,
  HandHistorySyncPayload,
  HandReplayRecord,
  TableState,
} from './types';

export const WS_HAND_HISTORY_SYNC_PARAM = 'historySync';
export const WS_HAND_HISTORY_SYNC_VALUE = '1';

export interface HandHistorySyncCursor {
  roomInstanceId: number;
  playerId: string;
  handNumbers: readonly number[];
  signatures: ReadonlyMap<number, string>;
  strictlyAscending: boolean;
}

export type HandHistorySyncPlan =
  | { kind: 'full'; nextCursor: HandHistorySyncCursor }
  | { kind: 'unchanged'; nextCursor: HandHistorySyncCursor }
  | {
      kind: 'patch';
      changedRecords: HandReplayRecord[];
      maxRecords: number;
      nextCursor: HandHistorySyncCursor;
    };

export function withHandHistorySyncParam(wsUrl: string): string {
  try {
    const parsed = new URL(wsUrl);
    parsed.searchParams.set(WS_HAND_HISTORY_SYNC_PARAM, WS_HAND_HISTORY_SYNC_VALUE);
    return parsed.toString();
  } catch {
    const sep = wsUrl.includes('?') ? '&' : '?';
    return `${wsUrl}${sep}${WS_HAND_HISTORY_SYNC_PARAM}=${WS_HAND_HISTORY_SYNC_VALUE}`;
  }
}

export function clientSupportsHandHistorySync(requestUrl: string | undefined): boolean {
  if (!requestUrl) return false;
  try {
    const parsed = new URL(requestUrl, 'http://localhost');
    return parsed.searchParams.get(WS_HAND_HISTORY_SYNC_PARAM) === WS_HAND_HISTORY_SYNC_VALUE;
  } catch {
    return false;
  }
}

export function computeHandRecordSignature(record: HandReplayRecord): string {
  // Server-only. Comparing lengths misses same-size card, action and payout edits.
  return JSON.stringify(record);
}

function indexHistory(records: readonly HandReplayRecord[]) {
  const nextHandNumbers: number[] = [];
  const nextSignatures = new Map<number, string>();
  let strictlyAscending = true;
  let lastSeenHandNumber = -Infinity;

  for (const rec of records) {
    if (rec.handNumber <= lastSeenHandNumber) {
      strictlyAscending = false;
    }
    lastSeenHandNumber = rec.handNumber;
    nextHandNumbers.push(rec.handNumber);
    nextSignatures.set(rec.handNumber, computeHandRecordSignature(rec));
  }
  return { records, handNumbers: nextHandNumbers, signatures: nextSignatures, strictlyAscending };
}

// Share only the comparison index. Snapshots sent over the wire must still
// be redacted for the individual viewer. Room deletion releases the cache.
const indexes = new WeakMap<TableState, ReturnType<typeof indexHistory> & { revision: number }>();

export function prepareHandHistorySync(state: TableState) {
  const cached = indexes.get(state);
  if (cached && cached.revision === state.handHistoryRevision && cached.records === state.handHistory) {
    return cached;
  }
  const index = { ...indexHistory(state.handHistory), revision: state.handHistoryRevision };
  indexes.set(state, index);
  return index;
}

/** Fall back to full snapshots on room/viewer changes and non-sliding deletions. */
export function planHandHistorySync(
  cursor: HandHistorySyncCursor | null,
  roomInstanceId: number,
  playerId: string,
  history: readonly HandReplayRecord[] | ReturnType<typeof indexHistory>,
  maxRecords: number
): HandHistorySyncPlan {
  const { records, handNumbers: nextHandNumbers, signatures: nextSignatures, strictlyAscending } =
    'records' in history ? history : indexHistory(history);

  const nextCursor: HandHistorySyncCursor = {
    roomInstanceId,
    playerId,
    handNumbers: nextHandNumbers,
    signatures: nextSignatures,
    strictlyAscending,
  };

  if (
    !cursor ||
    cursor.roomInstanceId !== roomInstanceId ||
    cursor.playerId !== playerId ||
    !cursor.strictlyAscending ||
    !strictlyAscending
  ) {
    return { kind: 'full', nextCursor };
  }

  if (records.length === 0) {
    return cursor.handNumbers.length === 0
      ? { kind: 'unchanged', nextCursor }
      : { kind: 'full', nextCursor };
  }

  if (maxRecords <= 0 || records.length > maxRecords) {
    return { kind: 'full', nextCursor };
  }
  if (cursor.signatures === nextSignatures) {
    return { kind: 'unchanged', nextCursor: cursor };
  }

  const oldestKeptHandNumber = records[0].handNumber;
  for (const prevHandNumber of cursor.handNumbers) {
    if (prevHandNumber < oldestKeptHandNumber) {
      // Only a full sliding-window buffer may silently drop older leading entries on patch.
      if (records.length < maxRecords) {
        return { kind: 'full', nextCursor };
      }
      continue;
    }
    if (!nextSignatures.has(prevHandNumber)) {
      return { kind: 'full', nextCursor };
    }
  }

  const changedRecords: HandReplayRecord[] = [];
  for (const rec of records) {
    if (cursor.signatures.get(rec.handNumber) !== nextSignatures.get(rec.handNumber)) {
      changedRecords.push(rec);
    }
  }

  if (changedRecords.length === 0) {
    return cursor.handNumbers.length === nextHandNumbers.length
      ? { kind: 'unchanged', nextCursor }
      : { kind: 'full', nextCursor };
  }

  if (changedRecords.length >= records.length) {
    return { kind: 'full', nextCursor };
  }

  return {
    kind: 'patch',
    changedRecords,
    maxRecords,
    nextCursor,
  };
}

/**
 * Rehydrates an incoming `table_state` payload on the client.
 * - Omitted `sync`: full snapshot (also covers older servers).
 * - `unchanged`: preserves the previous `handHistory` array reference to avoid redundant memos.
 * - `patch`: upserts changed/new records by `handNumber` and trims to `maxRecords`.
 */
export function applyIncomingTableState(
  prev: ClientTableView | null,
  incoming: ClientTableView,
  sync?: HandHistorySyncPayload
): ClientTableView {
  if (!sync) {
    return incoming;
  }

  const hasSameRoom = Boolean(prev && prev.roomId === incoming.roomId && prev.viewerId === incoming.viewerId);
  const sameRoomHistory = hasSameRoom && prev ? prev.analytics.handHistory : [];

  if (sync.mode === 'unchanged') {
    if (!hasSameRoom) {
      return incoming;
    }
    return {
      ...incoming,
      analytics: {
        ...incoming.analytics,
        handHistory: sameRoomHistory,
      },
    };
  }

  const byHandNumber = new Map<number, HandReplayRecord>();
  for (const rec of sameRoomHistory) {
    byHandNumber.set(rec.handNumber, rec);
  }
  for (const rec of sync.records) {
    byHandNumber.set(rec.handNumber, rec);
  }
  const merged = Array.from(byHandNumber.values()).sort(
    (a, b) => a.handNumber - b.handNumber
  );
  const cap = Math.max(0, sync.maxRecords);
  const trimmed =
    cap === 0
      ? []
      : merged.length > cap
        ? merged.slice(merged.length - cap)
        : merged;

  return {
    ...incoming,
    analytics: {
      ...incoming.analytics,
      handHistory: trimmed,
    },
  };
}
