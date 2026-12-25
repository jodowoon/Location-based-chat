// 작업 프로세스끼리 소식(다른 프로세스에 붙은 사람에게 갈 대화, 위치, 접속 상태)을 주고받는 통로.
// 주 프로세스가 이 컴퓨터 안에서만 닿는 소켓을 열고 작업 프로세스들이 붙는다. 한 프로세스가 보낸 것은 나머지 모두에게 그대로 간다.
//
// node:cluster 의 프로세스 통로(process.send)를 쓰지 않는 이유:
// 그 통로는 새로 들어온 연결을 작업 프로세스에 넘겨주는 데도 쓰인다. 대화·위치 전달이 같은 통로에 몰리면
// 연결 넘겨주기가 멈추고, 그 뒤에 줄 선 전달이 그 프로세스에는 영영 가지 않는 것을 부하 시험에서 확인했다
// (그 프로세스에 붙은 사람만 다른 사람의 대화를 받지 못한다). 통로를 나누면 주 프로세스가 내용을 풀어 볼 필요도 없어 더 가볍다.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ClusterAdapterWithHeartbeat, type Adapter, type ClusterMessage, type ClusterResponse } from 'socket.io-adapter';

/** 앞 4바이트가 길이인 묶음을 잘라 낸다 */
class Frames {
  private buf: Buffer = Buffer.alloc(0);

  /** 받은 조각을 더하고, 완성된 묶음마다 fn 을 부른다. whole 은 길이까지 포함한 묶음, body 는 내용만 */
  push(chunk: Buffer, fn: (whole: Buffer, body: Buffer) => void): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    let at = 0;
    while (this.buf.length - at >= 4) {
      const size = this.buf.readUInt32BE(at);
      if (this.buf.length - at < 4 + size) break;
      fn(this.buf.subarray(at, at + 4 + size), this.buf.subarray(at + 4, at + 4 + size));
      at += 4 + size;
    }
    if (at) this.buf = this.buf.subarray(at);
  }
}

/** 느린 프로세스 하나 때문에 주 프로세스 메모리가 끝없이 늘지 않게 한다 */
const MAX_BACKLOG = 256 * 1024 * 1024;

// ───────── 주 프로세스 쪽

/** 통로를 열고 그 주소를 돌려준다. 작업 프로세스에는 환경 변수 BUS_PATH 로 넘긴다 */
export function startHub(): Promise<string> {
  const file = process.platform === 'win32' ? `\\\\.\\pipe\\gyeot-${process.pid}` : path.join(os.tmpdir(), `gyeot-${process.pid}.sock`);
  if (process.platform !== 'win32') fs.rmSync(file, { force: true });
  const peers = new Set<net.Socket>();

  const server = net.createServer((sock) => {
    const frames = new Frames();
    peers.add(sock);
    sock.on('data', (chunk: Buffer) => {
      frames.push(chunk, (whole) => {
        for (const p of peers) {
          if (p === sock) continue;
          if (p.writableLength > MAX_BACKLOG) p.destroy(); // 그 프로세스는 끊긴 것을 알고 스스로 끝나며, 다시 띄워진다
          else p.write(whole);
        }
      });
    });
    const drop = () => peers.delete(sock);
    sock.on('close', drop);
    sock.on('error', drop);
  });

  if (process.platform !== 'win32') process.on('exit', () => fs.rmSync(file, { force: true }));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(file, () => resolve(file));
  });
}

// ───────── 작업 프로세스 쪽

const adapters = new Set<BusAdapter>();
let link: net.Socket | null = null;

function connect(): net.Socket {
  const file = process.env.BUS_PATH;
  if (!file) throw new Error('BUS_PATH 가 없습니다. 작업 프로세스는 주 프로세스가 띄워야 합니다.');
  const sock = net.connect(file);
  const frames = new Frames();
  sock.on('data', (chunk: Buffer) => {
    frames.push(chunk, (_whole, body) => {
      let message: ClusterMessage;
      try {
        message = JSON.parse(body.toString('utf8'));
      } catch {
        return;
      }
      for (const a of adapters) a.onMessage(message);
    });
  });
  // 통로가 끊기면 다른 프로세스와 어긋난 채로 일하게 된다. 끝내면 주 프로세스가 다시 띄운다
  sock.on('close', () => process.exit(process.connected ? 1 : 0));
  sock.on('error', () => undefined);
  return sock;
}

function send(message: object): void {
  link ??= connect(); // 붙기 전에 쓴 것은 붙은 뒤에 차례로 나간다
  const json = JSON.stringify(message);
  const buf = Buffer.allocUnsafe(4 + Buffer.byteLength(json));
  buf.writeUInt32BE(buf.length - 4, 0);
  buf.write(json, 4);
  link.write(buf);
}

class BusAdapter extends ClusterAdapterWithHeartbeat {
  constructor(nsp: any, opts: object = {}) {
    super(nsp, opts);
    adapters.add(this);
    this.init();
  }

  override doPublish(message: ClusterMessage): Promise<string> {
    send(message);
    return Promise.resolve(''); // 끊긴 사이의 대화를 다시 보내 주는 기능(연결 상태 복구)은 쓰지 않는다
  }

  // 답은 요청한 프로세스만 알아본다(나머지는 모르는 요청 번호라 넘긴다)
  override doPublishResponse(_requesterUid: string, response: ClusterResponse): Promise<void> {
    send(response);
    return Promise.resolve();
  }

  override close(): void {
    adapters.delete(this);
    super.close();
  }
}

export function createAdapter(opts: object = {}) {
  // socket.io 가 new 로 부르므로 화살표 함수가 아니어야 한다
  return function (nsp: any) {
    return new BusAdapter(nsp, opts);
  } as unknown as typeof Adapter;
}
