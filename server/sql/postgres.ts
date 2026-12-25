// PostgreSQL. 서버를 여러 대로 늘릴 때 쓴다 (DATABASE_URL 을 주면 켜진다).
import pg from 'pg';
import type { Conn, Driver, Param } from './driver';

// 시각(밀리초)과 개수는 BIGINT 다. 기본값은 글자로 주므로 숫자로 바꾼다 (2^53 을 넘는 값은 쓰지 않는다)
pg.types.setTypeParser(20, Number);

export function openPostgres(url: string, poolSize: number): Driver {
  const pool = new pg.Pool({ connectionString: url, max: poolSize, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000 });
  pool.on('error', (e) => console.error('[postgres]', e.message)); // 놀던 연결이 끊긴 것. 다음 요청은 새 연결로 간다

  const over = (q: pg.Pool | pg.PoolClient): Conn => ({
    get: async (sql, ...params: Param[]) => (await q.query(sql, params)).rows[0],
    all: async (sql, ...params: Param[]) => (await q.query(sql, params)).rows,
    run: async (sql, ...params: Param[]) => (await q.query(sql, params)).rowCount ?? 0,
  });

  return {
    dialect: 'postgres',
    ...over(pool),
    async tx(fn) {
      const client = await pool.connect();
      let broken: Error | undefined;
      // 빌려 간 연결이 끊기면 여기로 알려 온다. 듣는 곳이 없으면 프로세스가 통째로 죽는다
      const onError = (e: Error) => (broken = e);
      client.on('error', onError);
      try {
        await client.query('BEGIN');
        const out = await fn(over(client));
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch((err: Error) => (broken = err));
        throw e;
      } finally {
        client.off('error', onError);
        client.release(broken);
      }
    },
    async exec(sql) {
      await pool.query(sql);
    },
    // 서로 기다리다 풀린 경우(40P01), 동시에 고쳐 밀려난 경우(40001), DB 가 다시 켜지는 중이거나 연결이 끊긴 경우
    isBusy: (e) => {
      const { code = '', message = '' } = (e ?? {}) as { code?: string; message?: string };
      return /^(40P01|40001|57P0|08|53300|ECONN|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)/.test(code) || /connection terminated|connection timeout|timeout exceeded/i.test(message);
    },
    close: () => pool.end(),
  };
}
