import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { inSample, OnlyListError, readOnlyList } from "./only.js";

const IN = "5af48e08-a0a5-44a5-83f4-1c90e8e98de1";
const IN_POST = "0b5d7f2e-3c4a-4e1f-9a8b-7c6d5e4f3a2b";
const OUT = "9f1e2d3c-4b5a-4968-8776-655443322110";
// Made-up keys, in mixed letter case: the list holds the hash of the lower-cased key.
const KEY = "an-Example-key";
const OTHER_KEY = "another-key";
const hash = (key: string) => createHash("sha256").update(key.toLowerCase()).digest("hex");

const LIST = readOnlyList([IN, IN_POST.toUpperCase(), hash(KEY)].join("\n"));

describe("readOnlyList", () => {
  it("reads ids in any letter case, with or without dashes or braces, and key hashes", () => {
    const list = readOnlyList(
      [
        "# the sample's ids",
        "",
        `{${IN.toUpperCase()}}`,
        `  ${IN_POST.replaceAll("-", "")}  `,
        hash(KEY).toUpperCase(),
      ].join("\r\n"),
    );
    expect([...list.ids].sort()).toEqual([IN_POST, IN].sort());
    expect([...list.keyHashes]).toEqual([hash(KEY)]);
  });

  it("names the line of anything else, never its content", () => {
    let error: unknown;
    try {
      readOnlyList([IN, "accessKey=Secret0Key0Value"].join("\n"));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(OnlyListError);
    expect((error as Error).message).toBe(
      "--only: line 2 is neither an id (GUID) nor a key hash (64 hex digits)",
    );
  });

  it("refuses a list with nothing in it", () => {
    expect(() => readOnlyList("# nothing\n\n")).toThrow("--only: the list holds no ids");
  });
});

describe("inSample", () => {
  const row = (path: string, query = "") => ({ path, query });

  it("takes a request whose ids are all in the list", () => {
    expect(inSample(row("/public/Survey/getSurvey", `surveyId=${IN}`), LIST)).toBe(true);
    expect(inSample(row(`/private/Surveys/getSurveyPublicResults/${IN_POST}`), LIST)).toBe(true);
  });

  it("leaves out a request with an id the list lacks, in the path or the query", () => {
    expect(inSample(row("/public/Survey/getSurvey", `surveyId=${OUT}`), LIST)).toBe(false);
    expect(inSample(row(`/private/Surveys/getSurveyPublicResults/${OUT}`), LIST)).toBe(false);
  });

  it("takes a request with one listed id among others (a respondent's, a history entry's)", () => {
    expect(
      inSample(row("/public/Survey/isCompleted", `resultId=${IN}&clientId=${OUT}`), LIST),
    ).toBe(true);
    expect(inSample(row(`/private/Surveys/getHistoryPoint/${IN}`, `pointId=${OUT}`), LIST)).toBe(
      true,
    );
    expect(inSample(row("/public/file", `filePath=${OUT}/${IN_POST}/photo.png`), LIST)).toBe(true);
    expect(inSample(row("/public/file", `filePath=${OUT}/${OUT}/photo.png`), LIST)).toBe(false);
  });

  it("finds ids without dashes, in braces, URL-encoded or in another letter case", () => {
    expect(
      inSample(row(`/private/Surveys/getSurveyPublicResults/${OUT.replaceAll("-", "")}`), LIST),
    ).toBe(false);
    expect(inSample(row("/public/Survey/getSurvey", `surveyId=%7B${OUT}%7D`), LIST)).toBe(false);
    expect(
      inSample(
        row("/public/Survey/getSurvey", `surveyId=${IN.toUpperCase().replaceAll("-", "")}`),
        LIST,
      ),
    ).toBe(true);
  });

  it("needs the request's access key to hash to a key of the list", () => {
    expect(
      inSample(row("/private/Surveys/getActive", `accessKey=${KEY}&ownerId=${IN}`), LIST),
    ).toBe(true);
    expect(inSample(row("/private/Surveys/getActive", `accessKey=${OTHER_KEY}`), LIST)).toBe(false);
    expect(inSample(row("/private/Surveys/getActive", `ACCESSKEY=${OTHER_KEY}`), LIST)).toBe(false);
  });

  it("does not take an access key, hex as it may be, for an id", () => {
    expect(inSample(row("/private/Surveys/getActive", `accessKey=${KEY}`), LIST)).toBe(true);
  });

  it("takes a request with no id and no key: both services answer it alike", () => {
    expect(inSample(row("/public/Survey/getSurvey"), LIST)).toBe(true);
    expect(inSample(row("/private/Surveys/getActive", "accessKey="), LIST)).toBe(true);
  });
});
