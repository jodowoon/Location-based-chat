// 시험에서만 쓰는 뒷단: 진짜 서버를 설치하지 않고도 "서버 여러 대" 구성을 돌려 볼 수 있게 한다.
//   PostgreSQL: PGlite(PostgreSQL 을 WASM 으로 옮긴 것)를 PostgreSQL 통신 규약으로 연다
//   Redis: 우리가 쓰는 만큼(구독과 알림)만 흉내 낸 작은 서버
//   S3: 넣기·꺼내기·지우기·목록만 되는 작은 저장소
// 따로 뜬 프로세스에서 돌아야 시험하는 쪽의 시간 재기가 밀리지 않는다.
import http from 'node:http';
import net from 'node:net';
import { PGlite } from '@electric-sql/pglite';

const [pgPort, pgPort2, redisPort, s3Port] = process.argv.slice(2).map(Number);

if (pgPort) {
  for (const port of [pgPort, pgPort2]) {
    servePostgres(await PGlite.create(), port);
  }
}

/**
 * PGlite 하나를 여러 연결이 나눠 쓰게 한다. 진짜 PostgreSQL 과 같은 결과가 나오도록 연결마다 한 묶음(Sync 까지)을 통째로 실행하고,
 * 트랜잭션을 연 연결이 끝낼 때까지 다른 연결은 기다린다.
 */
function servePostgres(db: PGlite, port: number) {
  const message = (type: string, body: Buffer) => {
    const head = Buffer.alloc(5);
    head.write(type);
    head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, body]);
  };
  const hello = Buffer.concat([
    message('R', Buffer.alloc(4)), // 암호를 묻지 않는다
    message('S', Buffer.from('server_version\0' + '17.0\0')),
    message('S', Buffer.from('client_encoding\0UTF8\0')),
    message('Z', Buffer.from('I')),
  ]);
  let owner: net.Socket | null = null;
  let running = false;
  const queue: { sock: net.Socket; batch: Buffer }[] = [];

  async function pump() {
    if (running) return;
    const at = queue.findIndex((q) => !owner || q.sock === owner);
    if (at < 0) return;
    running = true;
    const { sock, batch } = queue.splice(at, 1)[0];
    try {
      const out = Buffer.from(await db.execProtocolRaw(new Uint8Array(batch), { syncToFs: false }));
      owner = out.length && out.at(-1) !== 0x49 /* 'I': 트랜잭션 밖 */ ? sock : null;
      if (!sock.destroyed) sock.write(out);
      else if (owner) queue.unshift({ sock, batch: message('Q', Buffer.from('ROLLBACK\0')) });
    } catch (e) {
      console.error('[시험용 PostgreSQL]', e);
      sock.destroy();
    }
    running = false;
    void pump();
  }

  net
    .createServer((sock) => {
      let buf = Buffer.alloc(0);
      let started = false;
      let batch: Buffer[] = [];
      sock.on('data', (d) => {
        buf = Buffer.concat([buf, d as Buffer]);
        for (;;) {
          const skip = started ? 1 : 0; // 첫 인사에는 종류 글자가 없다
          if (buf.length < 4 + skip) return;
          const len = buf.readInt32BE(skip) + skip;
          if (buf.length < len) return;
          const msg = Buffer.from(buf.subarray(0, len));
          buf = buf.subarray(len);
          if (!started) {
            started = true;
            sock.write(hello);
            continue;
          }
          const type = String.fromCharCode(msg[0]);
          if (type === 'X') return void sock.end();
          batch.push(msg);
          if (type !== 'S' && type !== 'Q') continue;
          queue.push({ sock, batch: Buffer.concat(batch) });
          batch = [];
          void pump();
        }
      });
      const gone = () => {
        // 트랜잭션을 연 채 끊겼으면 되돌린다
        if (owner === sock) queue.unshift({ sock, batch: message('Q', Buffer.from('ROLLBACK\0')) });
        void pump();
      };
      sock.on('close', gone);
      sock.on('error', () => undefined);
    })
    .listen(port, '127.0.0.1');
}

// ── Redis

interface Conn {
  sock: net.Socket;
  buf: Buffer;
  channels: Set<string>;
}
const conns = new Set<Conn>();
const bulk = (b: Buffer | string) => {
  const v = typeof b === 'string' ? Buffer.from(b) : b;
  return Buffer.concat([Buffer.from(`$${v.length}\r\n`), v, Buffer.from('\r\n')]);
};

function takeCommand(c: Conn): Buffer[] | null {
  let at = 0;
  const line = () => {
    const end = c.buf.indexOf('\r\n', at);
    if (end < 0) return null;
    const s = c.buf.toString('latin1', at, end);
    at = end + 2;
    return s;
  };
  const head = line();
  if (head === null) return null;
  const args: Buffer[] = [];
  for (let i = 0; i < Number(head.slice(1)); i++) {
    const h = line();
    if (h === null) return null;
    const len = Number(h.slice(1));
    if (c.buf.length < at + len + 2) return null;
    args.push(Buffer.from(c.buf.subarray(at, at + len)));
    at += len + 2;
  }
  c.buf = c.buf.subarray(at);
  return args;
}

function answer(c: Conn, args: Buffer[]) {
  const name = String(args[0]).toUpperCase();
  if (name === 'SUBSCRIBE') {
    for (const ch of args.slice(1)) {
      c.channels.add(String(ch));
      c.sock.write(Buffer.concat([Buffer.from('*3\r\n'), bulk('subscribe'), bulk(ch), Buffer.from(`:${c.channels.size}\r\n`)]));
    }
  } else if (name === 'PUBLISH') {
    const to = [...conns].filter((x) => x.channels.has(String(args[1])));
    for (const x of to) x.sock.write(Buffer.concat([Buffer.from('*3\r\n'), bulk('message'), bulk(args[1]), bulk(args[2])]));
    c.sock.write(`:${to.length}\r\n`);
  } else if (name === 'INFO') c.sock.write(bulk('redis_version:7.0.0\r\nloading:0\r\n'));
  else if (name === 'PING') c.sock.write('+PONG\r\n');
  else if (name === 'CLIENT' || name === 'SELECT' || name === 'QUIT') c.sock.write('+OK\r\n');
  else c.sock.write(`-ERR unknown command '${name}'\r\n`);
}

if (redisPort) {
  net
    .createServer((sock) => {
      const c: Conn = { sock, buf: Buffer.alloc(0), channels: new Set() };
      conns.add(c);
      sock.on('data', (d) => {
        c.buf = Buffer.concat([c.buf, d as Buffer]);
        for (let args = takeCommand(c); args; args = takeCommand(c)) answer(c, args);
      });
      sock.on('close', () => conns.delete(c));
      sock.on('error', () => conns.delete(c));
    })
    .listen(redisPort, '127.0.0.1');
}

// ── S3

const objects = new Map<string, Buffer>();
if (s3Port) {
  http
    .createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (!/^AWS4-HMAC-SHA256 /.test(req.headers.authorization ?? '')) {
        res.writeHead(403).end();
        return;
      }
      const key = decodeURIComponent(url.pathname);
      if (req.method === 'PUT') {
        const parts: Buffer[] = [];
        req.on('data', (d) => parts.push(d));
        req.on('end', () => {
          objects.set(key, Buffer.concat(parts));
          res.writeHead(200).end();
        });
      } else if (req.method === 'DELETE') {
        objects.delete(key);
        res.writeHead(204).end();
      } else if (url.searchParams.has('list-type')) {
        const prefix = `${key}/${url.searchParams.get('prefix') ?? ''}`;
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(key.length + 1));
        res.writeHead(200).end(`<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`);
      } else {
        const body = objects.get(key);
        res.writeHead(body ? 200 : 404).end(body);
      }
    })
    .listen(s3Port, '127.0.0.1');
}

setTimeout(() => console.log('ready'), 100);
