import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insideRepository } from "./paths.js";

let dir: string;
let repo: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "paths-"));
  repo = join(dir, "repo");
  mkdirSync(repo);
  mkdirSync(join(dir, "private"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("insideRepository", () => {
  it("is true for a path inside, also with .. segments, and for the root itself", () => {
    expect(insideRepository(join(repo, "a.md"), repo)).toBe(true);
    expect(insideRepository(join(repo, "sub", "..", "a.md"), repo)).toBe(true);
    expect(insideRepository(repo, repo)).toBe(true);
  });

  it("is false for a sibling folder with the same prefix and for a path outside", () => {
    expect(insideRepository(join(dir, "repo-other", "a.md"), repo)).toBe(false);
    expect(insideRepository(join(dir, "private", "a.md"), repo)).toBe(false);
  });

  it("is true for a path that reaches the repository through a link", () => {
    const link = join(dir, "link");
    try {
      symlinkSync(repo, link, "junction");
    } catch {
      return; // no permission to link here
    }
    expect(insideRepository(join(link, "a.md"), repo)).toBe(true);
  });
});
