import { describe, expect, it } from "vitest";
import type { SurveyRecord } from "../domain/types.js";
import {
  canonicalJson,
  checksum,
  expectedKey,
  expectedProject,
  expectedRecord,
  sameNames,
  storedText,
} from "./compare.js";

describe("compare", () => {
  it("writes canonical JSON with sorted keys at every depth, array order kept", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, 1], c: null } })).toBe(
      '{"a":{"c":null,"d":[2,1]},"b":1}',
    );
    expect(checksum({ x: 1, y: 2 })).toBe(checksum({ y: 2, x: 1 }));
    expect(checksum([1, 2])).not.toBe(checksum([2, 1]));
  });

  it("expects the mapper's key, unrevoked, and none without one", () => {
    const key = { userId: "u", keyHash: "h", lastFour: "abcd", createdAt: "t" };
    expect(expectedKey(key)).toEqual({ lastFour: "abcd", revoked: false });
    expect(expectedKey(undefined)).toBeNull();
  });

  it("expects a text as the copy stores it: U+0000 as U+FFFD", () => {
    expect(storedText("a\u0000b\u0000")).toBe("a\uFFFDb\uFFFD");
    expect(storedText(null)).toBeNull();
  });

  it("expects a project's and a survey's name with U+0000 as U+FFFD", () => {
    const project = { id: "p", name: "T\u0000", ownerId: null, createdAt: "t", memberCount: 9 };
    expect(expectedProject(project, []).name).toBe("T\uFFFD");
    const read = { id: "s", name: "S\u0000" } as unknown as SurveyRecord;
    const mapped = { id: "s", name: "S\uFFFD", settings: {} } as unknown as SurveyRecord;
    expect(expectedRecord(read, mapped).name).toBe("S\uFFFD");
  });

  it("compares name lists as sets", () => {
    expect(sameNames(["a", "b"], ["b", "a", "a"])).toBe(true);
    expect(sameNames(["a"], ["a", "b"])).toBe(false);
  });
});
