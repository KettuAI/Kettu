// New data about entries goes into a table of its own beside `entries`, never into a new column.
// `entries` is STRICT, so SQLite reads all of it to check it when it gains a column: up to a minute
// for each GB, and no session opens before the migrations are done. An empty table is made at once,
// however much is stored.
//
//   const ENTRY_COSTS = entryTable('entry_costs', { tokens: 'INTEGER' })
//
// 1. `create` is a migration of its own. It fills nothing, which would read every entry as well.
// 2. What writes an entry runs `put` for it in the same transaction. The row goes when its entry
//    does, so a thread written whole needs its rows written again with its entries.
// 3. What reads an entry adds `join`. Null means that the entry has no row yet, being older than
//    the table: work the value out from the entry, in code, since SQL cannot read compressed ones.
// 4. Entries from before get their rows in small batches once the app is up, if they need them, as
//    `DiffCompactor` goes through them. So does any other change to what `entries` already holds.

/** What a column of such a table holds. It is never null, so that null can say there is no row. */
type EntryColumn = 'INTEGER' | 'REAL' | 'TEXT' | 'BLOB'

export interface EntryTable {
  /** The migration that makes the empty table. */
  create: string
  /** Sets an entry's row: its session, its position, then the columns in their order. */
  put: string
  /** Adds the columns to a query on `entries`, or on the alias it has there. */
  join(entries?: string): string
}

export function entryTable(
  name: string,
  columns: Readonly<Record<string, EntryColumn>>,
): EntryTable {
  const names = Object.keys(columns)
  return {
    create: `
  CREATE TABLE ${name} (
    session_id TEXT NOT NULL,
    pos        INTEGER NOT NULL,
    ${names.map((column) => `${column} ${columns[column]} NOT NULL,`).join('\n    ')}
    PRIMARY KEY (session_id, pos),
    FOREIGN KEY (session_id, pos) REFERENCES entries (session_id, pos) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
`,
    put: `
      INSERT INTO ${name} (session_id, pos, ${names.join(', ')})
      VALUES (?, ?, ${names.map(() => '?').join(', ')})
      ON CONFLICT (session_id, pos) DO UPDATE SET
        ${names.map((column) => `${column} = excluded.${column}`).join(', ')}`,
    join: (entries = 'entries') =>
      `LEFT JOIN ${name} ON ${name}.session_id = ${entries}.session_id AND ${name}.pos = ${entries}.pos`,
  }
}
