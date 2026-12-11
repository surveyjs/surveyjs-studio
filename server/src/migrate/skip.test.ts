import { describe, expect, it } from "vitest";
import { parseSkipList, skipMismatch } from "./skip.js";

const A = "22222222-0000-4000-8000-a00000000001";
const B = "22222222-0000-4000-8000-a00000000002";

describe("parseSkipList", () => {
  it("takes one id per line, lower-cased, each once and sorted; blank lines and # comments are skipped", () => {
    const text = [
      "# surveys whose responses stay behind",
      "",
      `  ${B.toUpperCase()}  `,
      `${A} # the largest`,
      "   ",
      A,
      "#" + B,
    ].join("\r\n");
    expect(parseSkipList(text)).toEqual([A, B]);
  });

  it("keeps a line that is no GUID as it is (lower-cased): the commands note it, as no survey", () => {
    expect(parseSkipList("Not-A-Guid\n")).toEqual(["not-a-guid"]);
  });

  it("is empty for an empty file or one of comments only", () => {
    expect(parseSkipList("")).toEqual([]);
    expect(parseSkipList("# none\n\n")).toEqual([]);
  });
});

describe("skipMismatch", () => {
  const set = (...ids: string[]) => new Set(ids);

  it("fits the same list in any order, and no list where the copy recorded none or an empty one", () => {
    expect(skipMismatch([A, B], set(B, A))).toBeNull();
    expect(skipMismatch(null, undefined)).toBeNull();
    expect(skipMismatch([], undefined)).toBeNull();
    expect(skipMismatch(null, set())).toBeNull();
  });

  it("refuses a list where the copy took every survey's responses, also a copy from before the option", () => {
    for (const stored of [null, []]) {
      expect(skipMismatch(stored, set(A))).toMatch(/took every survey's responses/);
    }
  });

  it("refuses no list, or another one, where the copy left responses behind", () => {
    expect(skipMismatch([A], undefined)).toMatch(/pass the copy's --skip-responses/);
    expect(skipMismatch([A], set(B))).toMatch(/pass the copy's --skip-responses/);
    expect(skipMismatch([A], set(A, B))).toMatch(/pass the copy's --skip-responses/);
  });
});
