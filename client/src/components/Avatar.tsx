import type { CSSProperties } from 'react';
import type { PublicUser } from '../../../shared/types';
import { initial, tint } from '../util';

interface Props {
  user: Pick<PublicUser, 'id' | 'nickname' | 'avatar'>;
  size?: number;
  online?: boolean;
  /** 0~1. 주면 둘레에 남은 시간 고리를 그린다 (대화방이 사라지기까지) */
  ring?: number;
  /** 단체방은 사람과 구분되게 네모난 얼굴 */
  square?: boolean;
}

export default function Avatar({ user, size = 48, online, ring, square }: Props) {
  const pad = ring === undefined ? 0 : 4;
  const outer = size + pad * 2;
  const r = outer / 2 - 1.5;
  const circ = 2 * Math.PI * r;
  const frac = Math.max(0, Math.min(1, ring ?? 0));

  return (
    <span className={`avatar${square ? ' square' : ''}`} style={{ width: outer, height: outer, '--h': tint(user.id) } as CSSProperties}>
      {ring !== undefined && (
        <svg className={`avatar-ring${frac < 1 / 24 ? ' low' : ''}`} width={outer} height={outer} aria-hidden="true">
          <circle className="track" cx={outer / 2} cy={outer / 2} r={r} />
          <circle
            className="left"
            cx={outer / 2}
            cy={outer / 2}
            r={r}
            strokeDasharray={circ}
            strokeDashoffset={circ * (1 - frac)}
            transform={`rotate(-90 ${outer / 2} ${outer / 2})`}
          />
        </svg>
      )}
      <span className="avatar-face" style={{ width: size, height: size, fontSize: size * 0.42 }}>
        {user.avatar ? <img src={user.avatar} alt="" draggable={false} /> : initial(user.nickname)}
      </span>
      {online && <span className="avatar-on" />}
    </span>
  );
}
