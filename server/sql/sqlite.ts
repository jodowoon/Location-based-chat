// SQLite. 작업 프로세스들이 같은 파일을 함께 쓴다(WAL: 읽기는 동시에, 쓰기는 차례로).
import Database from 'better-sqlite3';
import type { Conn, Driver, Param } from './driver';

interface Prepared {
  stmt: Database.Statement;
  /** SQL 에 나온 차례대로의 값 번호 ($2 가 두 번 나오면 두 번) */
  order: number[];
}

export interface SqliteDriver extends Driver {
  dialect: 'sqlite';
  raw: Database.Database;
}

export function openSqlite(file: string): SqliteDriver {
  const raw = new Database(file);
  raw.pragma('journal_mode = WAL');
  raw.pragma('synchronous = NORMAL');
  raw.pragma('foreign_keys = ON');
  raw.pragma('busy_timeout = 5000');
  raw.pragma('cache_size = -32000');
  // 지운 대화가 파일의 빈자리에 남지 않게 그 자리를 0 으로 덮는다
  raw.pragma('secure_delete = ON');

  const cache = new Map<string, Prepared>();
  function prepare(sql: string): Prepared {
    let p = cache.get(sql);
    if (!p) {
      const order: number[] = [];
      const text = sql.replace(/\$(\d+)/g, (_m, n: string) => (order.push(Number(n) - 1), '?'));
      p = { stmt: raw.prepare(text), order };
      if (cache.size > 600) cache.clear();
      cache.set(sql, p);
    }
    return p;
  }

  const direct: Conn = {
    async get<T>(sql: string, ...params: Param[]) {
      const { stmt, order } = prepare(sql);
      return stmt.get(...order.map((i) => params[i])) as T | undefined;
    },
    async all<T>(sql: string, ...params: Param[]) {
      const { stmt, order } = prepare(sql);
      return stmt.all(...order.map((i) => params[i])) as T[];
    },
    async run(sql: string, ...params: Param[]) {
      const { stmt, order } = prepare(sql);
      return stmt.run(...order.map((i) => params[i])).changes;
    },
  };

  // 한 프로세스에 연결이 하나뿐이라, 묶음(tx)이 도는 사이에 다른 요청의 쓰기가 끼어들면 그 묶음에 섞여 버린다
  // (묶음이 취소되면 남의 쓰기까지 사라진다). 그래서 묶음이 끝날 때까지 다른 요청은 문 앞에서 기다린다.
  let gate: Promise<void> | null = null;

  return {
    dialect: 'sqlite',
    raw,
    async get(sql, ...params) {
      while (gate) await gate;
      return direct.get(sql, ...params);
    },
    async all(sql, ...params) {
      while (gate) await gate;
      return direct.all(sql, ...params);
    },
    async run(sql, ...params) {
      while (gate) await gate;
      return direct.run(sql, ...params);
    },
    async tx(fn) {
      while (gate) await gate;
      let open!: () => void;
      gate = new Promise((r) => (open = r));
      try {
        // 시작할 때 쓰기 차례를 잡는다. 읽고 나서 쓰는 묶음을 그냥 시작하면, 그 사이 다른 프로세스가 쓴 경우
        // 기다려 주지 않고 바로 "database is locked" 로 실패한다
        raw.exec('BEGIN IMMEDIATE');
        try {
          const out = await fn(direct);
          raw.exec('COMMIT');
          return out;
        } catch (e) {
          if (raw.inTransaction) raw.exec('ROLLBACK');
          throw e;
        }
      } finally {
        gate = null;
        open();
      }
    },
    async exec(sql) {
      raw.exec(sql);
    },
    isBusy: (e) => String((e as { code?: string })?.code).startsWith('SQLITE_BUSY'),
    async close() {
      raw.close();
    },
  };
}
