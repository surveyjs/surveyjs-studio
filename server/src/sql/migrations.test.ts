import { describe, expect, it } from "vitest";
import { loadMigrations, olderVersionsOf } from "./migrator.js";

/** The last migration written before the mark existed: those stay unchanged and count as "refuse". */
const LAST_UNMARKED = 12;

describe("the older-versions declaration (ADR 0024, changed 2026-11-27)", () => {
  it("every migration after 0012 declares older-versions in both dialects, with the same value", () => {
    const sqlite = loadMigrations("sqlite");
    const postgres = new Map(loadMigrations("postgres").map((m) => [m.version, m]));
    const missing: string[] = [];
    for (const migration of sqlite.filter((m) => m.version > LAST_UNMARKED)) {
      const other = postgres.get(migration.version);
      const label = `${String(migration.version).padStart(4, "0")}-${migration.name}`;
      if (migration.olderVersions === null) missing.push(`sqlite/${label}`);
      if (other?.olderVersions == null) missing.push(`postgres/${label}`);
      else if (migration.olderVersions !== null) {
        expect(other.olderVersions, label).toBe(migration.olderVersions);
      }
    }
    expect(missing, "add `-- older-versions: run` or `-- older-versions: refuse`").toEqual([]);
  });

  it("leaves the migrations up to 0012 without a mark", () => {
    for (const dialect of ["sqlite", "postgres"] as const) {
      const unmarked = loadMigrations(dialect).filter((m) => m.version <= LAST_UNMARKED);
      expect(unmarked).toHaveLength(LAST_UNMARKED);
      expect(unmarked.map((m) => m.olderVersions)).toEqual(unmarked.map(() => null));
    }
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
