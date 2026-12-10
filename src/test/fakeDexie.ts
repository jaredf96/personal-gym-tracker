// An in-memory stand-in for the Dexie tables, for tests that run the engine and
// the real query layer (src/db/repo.ts) without IndexedDB. It implements only
// the calls those modules make, and keeps Dexie's ordering: a table and an
// equals() match list rows by primary key, aboveOrEqual() lists them by the
// indexed field.
//
// A test file swaps it in for the database module:
//
//   vi.mock("../../db/db", async () => {
//     const { fakeDb } = await import("../../test/fakeDexie");
//     return { db: fakeDb, REFERENCE_TABLES: [] };
//   });

type Row = Record<string, unknown>;

function compareKeys(a: unknown, b: unknown): number {
  if (a === b) return 0;
  return (a as string | number) < (b as string | number) ? -1 : 1;
}

class FakeCollection {
  constructor(private readonly rows: Row[]) {}

  filter(keep: (row: never) => boolean): FakeCollection {
    return new FakeCollection(this.rows.filter(keep as (row: Row) => boolean));
  }

  async toArray(): Promise<Row[]> {
    return [...this.rows];
  }

  async sortBy(field: string): Promise<Row[]> {
    return [...this.rows].sort((a, b) => compareKeys(a[field], b[field]));
  }

  async count(): Promise<number> {
    return this.rows.length;
  }
}

class FakeTable {
  private readonly rows = new Map<string, Row>();

  constructor(private readonly keyPath: string) {}

  private byPrimaryKey(): Row[] {
    return [...this.rows.entries()]
      .sort(([a], [b]) => compareKeys(a, b))
      .map(([, row]) => row);
  }

  clear(): void {
    this.rows.clear();
  }

  async put(row: Row): Promise<void> {
    this.rows.set(String(row[this.keyPath]), row);
  }

  async get(key: string): Promise<Row | undefined> {
    return this.rows.get(key);
  }

  async bulkGet(keys: string[]): Promise<(Row | undefined)[]> {
    return keys.map((key) => this.rows.get(key));
  }

  async toArray(): Promise<Row[]> {
    return this.byPrimaryKey();
  }

  filter(keep: (row: never) => boolean): FakeCollection {
    return new FakeCollection(this.byPrimaryKey()).filter(keep);
  }

  where(field: string) {
    return {
      equals: (value: unknown) =>
        new FakeCollection(this.byPrimaryKey().filter((row) => row[field] === value)),
      aboveOrEqual: (value: string | number) =>
        new FakeCollection(
          this.byPrimaryKey()
            .filter((row) => compareKeys(row[field], value) >= 0)
            // Array sort is stable, so ties stay in primary-key order.
            .sort((a, b) => compareKeys(a[field], b[field]))
        ),
    };
  }
}

// Same tables and primary keys as the schema in src/db/db.ts.
const PRIMARY_KEYS = {
  exercises: "id",
  workoutTemplates: "id",
  templateExercises: "id",
  workoutSessions: "id",
  setEntries: "id",
  cardioLogs: "id",
  bodyMetrics: "id",
  readinessLogs: "id",
  settings: "id",
  aiReports: "id",
  volumeTargets: "muscle",
  progressionRules: "rule",
  weeklySchedule: "id",
  programMeta: "id",
} as const;

export type FakeTableName = keyof typeof PRIMARY_KEYS;

const TABLE_NAMES = Object.keys(PRIMARY_KEYS) as FakeTableName[];

export const fakeDb = Object.fromEntries(
  TABLE_NAMES.map((name) => [name, new FakeTable(PRIMARY_KEYS[name])])
) as Record<FakeTableName, FakeTable>;

/** Empty every table. Call it before each test. */
export function resetFakeDb(): void {
  for (const name of TABLE_NAMES) fakeDb[name].clear();
}

/** Put rows into the named tables. */
export async function seed(rows: Partial<Record<FakeTableName, object[]>>): Promise<void> {
  for (const name of TABLE_NAMES) {
    for (const row of rows[name] ?? []) await fakeDb[name].put(row as Row);
  }
}
