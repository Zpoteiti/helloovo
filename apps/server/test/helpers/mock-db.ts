import { PgDialect } from "drizzle-orm/pg-core";

const camelOf = (col: string) =>
  col.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());

/** Minimal select-only DB stub for tests returning fixed or hoisted rows. */
export function createSimpleSelectDb(getRows: (table?: unknown) => unknown[]) {
  return {
    select: () => {
      let table: unknown = null;
      const exec = (limit?: number) => {
        const rows = getRows(table);
        return limit !== undefined ? rows.slice(0, limit) : rows;
      };
      const chain: Record<string, unknown> = {
        from: (t: unknown) => {
          table = t;
          return chain;
        },
        innerJoin: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        groupBy: async () => [],
        limit: (n: number) => Promise.resolve(exec(n)),
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve(exec()).then(resolve, reject),
      };
      return chain;
    },
  };
}

export interface PgMockDbOptions {
  rowsForTable: (table: unknown) => Array<Record<string, unknown>>;
  joinRows?: (table: unknown, joinedTables: unknown[]) => Array<Record<string, unknown>> | null;
  onBeforeUpdate?: (table: unknown) => Array<Record<string, unknown>> | null;
  fallbackProjectionValue?: (row: Record<string, unknown>, alias: string) => unknown;
}

/** Shared Drizzle PgDialect-backed in-memory DB mock for ownership-transfer route tests. */
export function createPgMockDb(opts: PgMockDbOptions) {
  const dialect = new PgDialect();

  const evalAtom = (row: Record<string, unknown>, raw: string, params: unknown[]): boolean => {
    const atom = raw.trim().replace(/^\(+|\)+$/g, "").trim();
    const isNullMatch = /^(?:"[^"]+"\.)?"([^"]+)"\s+is\s+null$/i.exec(atom);
    if (isNullMatch) {
      const val = row[camelOf(isNullMatch[1]!)];
      return val === null || val === undefined;
    }
    const lowerEqMatch = /^lower\((?:"[^"]+"\.)?"([^"]+)"\)\s*=\s*\$(\d+)$/i.exec(atom);
    if (lowerEqMatch) {
      const val = row[camelOf(lowerEqMatch[1]!)];
      const expected = params[Number(lowerEqMatch[2]) - 1];
      return String(val ?? "").toLowerCase() === String(expected ?? "").toLowerCase();
    }
    const inMatch = /^(?:"[^"]+"\.)?"([^"]+)"\s+in\s*\(([^)]+)\)?$/i.exec(atom);
    if (inMatch) {
      const val = row[camelOf(inMatch[1]!)];
      const placeholders = [...inMatch[2]!.matchAll(/\$(\d+)/g)].map((m) => params[Number(m[1]) - 1]);
      return placeholders.includes(val);
    }
    const inSingleMatch = /^(?:"[^"]+"\.)?"([^"]+)"\s+in\s+\$(\d+)$/i.exec(atom);
    if (inSingleMatch) {
      const val = row[camelOf(inSingleMatch[1]!)];
      const expected = params[Number(inSingleMatch[2]) - 1];
      return Array.isArray(expected) ? expected.includes(val) : val === expected;
    }
    const neMatch = /^(?:"[^"]+"\.)?"([^"]+)"\s*<>\s*\$(\d+)$/i.exec(atom);
    if (neMatch) {
      return row[camelOf(neMatch[1]!)] !== params[Number(neMatch[2]) - 1];
    }
    const cmp = /^(?:"[^"]+"\.)?"([^"]+)"\s*(=|<|<=)\s*\$(\d+)$/i.exec(atom);
    if (cmp) {
      const value = row[camelOf(cmp[1]!)];
      const expected = params[Number(cmp[3]) - 1];
      if (value instanceof Date) {
        const ms = expected instanceof Date ? expected.getTime() : Date.parse(String(expected));
        if (cmp[2] === "<") return value.getTime() < ms;
        if (cmp[2] === "<=") return value.getTime() <= ms;
        return value.getTime() === ms;
      }
      if (cmp[2] === "=") return value === expected;
      if (value == null) return false;
    }
    throw new Error(`Unhandled SQL atom in mock: ${atom} (params=${JSON.stringify(params)})`);
  };

  const evalCond = (row: Record<string, unknown>, cond: unknown): boolean => {
    if (!cond) return true;
    const { sql, params } = dialect.sqlToQuery(cond as never);
    return sql.split(/\s+and\s+/i).every((part) => evalAtom(row, part, params));
  };

  const queries = {
    select: (projection?: Record<string, unknown>) => {
      let table: unknown = null;
      const joinedTables: unknown[] = [];
      let whereCond: unknown = null;
      let maxRows: number | undefined;
      const chain: Record<string, unknown> = {
        from: (t: unknown) => {
          table = t;
          return chain;
        },
        innerJoin: (jt: unknown) => {
          joinedTables.push(jt);
          return chain;
        },
        leftJoin: () => chain,
        for: () => chain,
        where: (c: unknown) => {
          whereCond = c;
          return chain;
        },
        limit: (n: number) => {
          maxRows = n;
          return chain;
        },
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
          const joined =
            joinedTables.length > 0 ? opts.joinRows?.(table, joinedTables) : null;
          const rows = joined ?? opts.rowsForTable(table);
          const filtered = rows.filter((r) => evalCond(r, whereCond));
          const limited = maxRows !== undefined ? filtered.slice(0, maxRows) : filtered;
          const out = projection
            ? limited.map((row) => {
                const projected: Record<string, unknown> = {};
                for (const [alias, col] of Object.entries(projection)) {
                  const name = (col as { name?: string })?.name;
                  projected[alias] = name
                    ? row[camelOf(name)]
                    : opts.fallbackProjectionValue?.(row, alias);
                }
                return projected;
              })
            : limited;
          return Promise.resolve(out).then(resolve, reject);
        },
      };
      return chain;
    },
    update: (table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: (cond: unknown) => {
          const apply = () => {
            const override = opts.onBeforeUpdate?.(table);
            if (override !== null && override !== undefined) return override;
            const matched: Array<Record<string, unknown>> = [];
            for (const row of opts.rowsForTable(table)) {
              if (evalCond(row, cond)) {
                Object.assign(row, patch);
                matched.push({ ...row });
              }
            }
            return matched;
          };
          return {
            returning: async () => apply(),
            then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
              Promise.resolve(apply()).then(resolve, reject),
          };
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: (cond: unknown) => {
        const rows = opts.rowsForTable(table);
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (evalCond(rows[i]!, cond)) rows.splice(i, 1);
        }
        return Promise.resolve();
      },
    }),
  };
  const db = {
    ...queries,
    transaction: async <T>(fn: (tx: typeof queries) => Promise<T>): Promise<T> => fn(db),
  };

  return db;
}
