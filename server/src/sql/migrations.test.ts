import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LAST_UNMARKED_MIGRATION,
  loadMigrations,
  olderVersionsOf,
  undeclaredOlderVersions,
} from "./migrator.js";

describe("the older-versions declaration (ADR 0024, changed 2026-11-27)", () => {
  it("every migration after 0012 declares older-versions in both dialects, with the same value", () => {
    expect(
      undeclaredOlderVersions(loadMigrations("sqlite"), loadMigrations("postgres")),
      "add `-- older-versions: run` or `-- older-versions: refuse` to both files",
    ).toEqual([]);
  });

  it("leaves the migrations up to 0012 without a mark", () => {
    for (const dialect of ["sqlite", "postgres"] as const) {
      const unmarked = loadMigrations(dialect).filter((m) => m.version <= LAST_UNMARKED_MIGRATION);
      expect(unmarked).toHaveLength(LAST_UNMARKED_MIGRATION);
      expect(unmarked.map((m) => m.olderVersions)).toEqual(unmarked.map(() => null));
    }
  });
});

describe("undeclaredOlderVersions", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  /**
   * Both dialects' folders: 0001–0012 unmarked, as shipped, then the given later files by name.
   * Returns the problems the check finds in them.
   */
  const problemsOf = (later: {
    sqlite: Record<string, string>;
    postgres: Record<string, string>;
  }): string[] => {
    const root = mkdtempSync(join(tmpdir(), "migrations-declared-"));
    roots.push(root);
    for (const dialect of ["sqlite", "postgres"] as const) {
      mkdirSync(join(root, dialect));
      for (let version = 1; version <= LAST_UNMARKED_MIGRATION; version++) {
        const name = `${String(version).padStart(4, "0")}-old.sql`;
        writeFileSync(join(root, dialect, name), "-- An old migration.\nselect 1;\n");
      }
      for (const [name, text] of Object.entries(later[dialect])) {
        writeFileSync(join(root, dialect, name), text);
      }
    }
    return undeclaredOlderVersions(
      loadMigrations("sqlite", root),
      loadMigrations("postgres", root),
    );
  };
  const run = "-- Adds a table.\n-- older-versions: run\ncreate table t (id integer);\n";
  const refuse = "-- older-versions: refuse\ndrop table t;\n";
  const unmarked = "-- Adds a table.\ncreate table t (id integer);\n";

  it("accepts the unmarked 0001–0012 and a later migration marked alike in both dialects", () => {
    expect(problemsOf({ sqlite: {}, postgres: {} })).toEqual([]);
    expect(
      problemsOf({
        sqlite: { "0013-add.sql": run, "0014-drop.sql": refuse },
        postgres: { "0013-add.sql": run, "0014-drop.sql": refuse },
      }),
    ).toEqual([]);
  });

  it("finds an unmarked migration after 0012", () => {
    expect(
      problemsOf({ sqlite: { "0013-add.sql": unmarked }, postgres: { "0013-add.sql": unmarked } }),
    ).toEqual([
      "sqlite/0013-add: no older-versions mark",
      "postgres/0013-add: no older-versions mark",
    ]);
  });

  it("finds a migration marked in one dialect only", () => {
    expect(
      problemsOf({ sqlite: { "0013-add.sql": run }, postgres: { "0013-add.sql": unmarked } }),
    ).toEqual(["postgres/0013-add: no older-versions mark"]);
  });

  it("finds different marks in the two dialects", () => {
    expect(
      problemsOf({ sqlite: { "0013-add.sql": run }, postgres: { "0013-add.sql": refuse } }),
    ).toEqual(["0013-add: older-versions is run in sqlite but refuse in postgres"]);
  });

  it("finds a migration in one dialect only", () => {
    expect(problemsOf({ sqlite: { "0013-add.sql": run }, postgres: {} })).toEqual([
      "0013-add: only in sqlite",
    ]);
    expect(problemsOf({ sqlite: {}, postgres: { "0013-add.sql": run } })).toEqual([
      "0013-add: only in postgres",
    ]);
  });
});

describe("olderVersionsOf", () => {
  it("reads the mark anywhere in the leading comment block", () => {
    expect(olderVersionsOf("-- older-versions: run\ncreate table a (x text);\n")).toBe("run");
    expect(
      olderVersionsOf(
        "-- What this migration does.\n--\n\n--   older-versions:   refuse  \r\n-- More.\ncreate table a (x text);\n",
      ),
    ).toBe("refuse");
  });

  it("ignores a mark after the first statement starts, a wrong value and a missing mark", () => {
    expect(olderVersionsOf("create table a (x text);\n-- older-versions: run\n")).toBeNull();
    expect(olderVersionsOf("-- older-versions: maybe\nselect 1;\n")).toBeNull();
    expect(olderVersionsOf("-- older versions: run\nselect 1;\n")).toBeNull();
    expect(olderVersionsOf("-- Adds a table.\nselect 1;\n")).toBeNull();
    expect(olderVersionsOf("")).toBeNull();
  });
});
