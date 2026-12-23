import { memo } from 'react';
import type { ClientPlayerView } from '../shared/types';
import { ChipStackVisual2D } from './ChipStack2D';

interface MobileSeatsProps {
  players: ClientPlayerView[];
  myPlayerId: string;
  positions: ReadonlyMap<string, string>;
  turnId: string | null;
  waiting: boolean;
}

// 从正下方顺时针排座。上下两段弧线避开公共牌左右两端，下沿始终保留中间的座位。
function railPosition(index: number, count: number) {
  const side = Math.floor((count - 1) / 4);
  const bottom = index <= side || index >= count - side;
  const size = bottom ? 2 * side + 1 : count - 2 * side - 1;
  const slot = bottom ? (side - index + count) % count : index - side - 1;
  const step = Math.min(41, 82 / Math.max(1, size - 1));
  const offset = (slot - (size - 1) / 2) * step;
  const depth = `max(var(--rail-inset), 6% + var(--rail-bend) * ${(offset / 41) ** 2})`;
  return { left: `${50 + offset}%`, top: bottom ? `calc(100% - ${depth})` : depth };
}

export const MobileSeats = memo(function MobileSeats({
  players,
  myPlayerId,
  positions,
  turnId,
  waiting,
}: MobileSeatsProps) {
  return (
    <div className="mobile-seats hidden" aria-hidden="true" data-full={players.length > 10}>
      {players.map((player, index) => {
        const self = player.id === myPlayerId;
        const name = player.isBot ? player.name.replace(/^陪练 Bot (\d+)$/, 'B$1') : player.name;
        const position = positions.get(player.id);
        const label = position === 'BTN' ? 'D' : position === 'BTN/SB' ? 'D/SB' : position;
        return (
          <div
            key={player.id}
            className="rail-seat"
            style={railPosition(index, players.length)}
            data-self={self}
            data-turn={player.id === turnId}
            data-inactive={!waiting && (player.folded || !player.inHand)}
          >
            {player.chips > 0 && (
              <span className="rail-stack">
                <ChipStackVisual2D amount={player.chips} maxLayers={4} />
              </span>
            )}
            <span className="rail-player">
              <span>{self ? '我' : name}</span>
              <b className="font-mono-num">{label ?? `#${player.seatIndex + 1}`}</b>
            </span>
          </div>
        );
      })}
    </div>
  );
});
