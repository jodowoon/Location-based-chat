// 계정에 중요한 일이 생기면 본인의 기기 모두에 알린다. 남이 들어온 것이라면 본인이 가장 먼저 알아야 한다.
import * as push from '../push';
import { toUser, userRoom, type S } from './io';

/** from 을 주면 그 일을 방금 한 화면에는 띄우지 않는다 */
export function warn(uid: string, text: string, from?: S): void {
  (from ? from.to(userRoom(uid)) : toUser(uid)).emit('notice', { text, security: true });
  void push.pushToUser(uid, { title: '곁 보안 알림', body: text, plain: text, tag: 'security', url: '/?open=devices' }, { always: true });
}
