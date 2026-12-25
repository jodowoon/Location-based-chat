// DB 를 다루는 가장 얇은 층. 같은 SQL 을 SQLite(기본, 서버 한 대)와 PostgreSQL(서버 여러 대)이 함께 쓴다.
// SQL 은 두 곳에서 모두 통하는 문법으로만 쓰고, 값 자리는 $1, $2 … 로 적는다.

export type Param = string | number | null;

export interface Conn {
  get<T = any>(sql: string, ...params: Param[]): Promise<T | undefined>;
  all<T = any>(sql: string, ...params: Param[]): Promise<T[]>;
  /** 바뀐 줄 수를 돌려준다 */
  run(sql: string, ...params: Param[]): Promise<number>;
}

export interface Driver extends Conn {
  dialect: 'sqlite' | 'postgres';
  /** 모두 적히거나 하나도 적히지 않는다. 안에서는 받은 c 로만 묻고 적는다 */
  tx<T>(fn: (c: Conn) => Promise<T>): Promise<T>;
  /** 문장 여러 개를 한 번에 (구조 만들기용) */
  exec(sql: string): Promise<void>;
  /** 잠시 뒤 다시 하면 되는 오류인가 (다른 프로세스가 오래 쓰는 중 등) */
  isBusy(e: unknown): boolean;
  close(): Promise<void>;
}

/** IN (…) 자리에 넣을 $2, $3, … 을 만든다 */
export const slots = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `$${from + i}`).join(', ');
