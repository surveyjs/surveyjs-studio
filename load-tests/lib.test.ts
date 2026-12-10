import { describe, expect, it } from "vitest";
import { TARGETS } from "../scripts/scale/check.js";
import {
  TARGETS_MS,
  baseUrl,
  burstStages,
  duration,
  guid,
  nth,
  parseIdList,
  positiveInteger,
  positiveNumber,
  postBody,
  required,
  usersFor,
} from "./lib.js";

const A = "0f8e4c2a-1b3d-4e5f-8a9b-0c1d2e3f4a5b";
const B = "1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6";

describe("parseIdList", () => {
  it("reads one id per line and skips blank lines and comments", () => {
    expect(parseIdList(`# the sample\n${A}\r\n\n  ${B}  \n${A}\n`)).toEqual([A, B, A]);
  });

  it("names the line of a value that is not a GUID, never the value", () => {
    expect(() => parseIdList(`${A}\nnot-an-id\n`)).toThrow(/^the id file's line 2 is not a GUID$/);
  });

  it("refuses a file without an id", () => {
    expect(() => parseIdList("# nothing yet\n\n")).toThrow("the id file holds no survey id");
  });
});

describe("nth", () => {
  it("goes through the list in order, again and again", () => {
    expect([0, 1, 2, 3, 4].map((n) => nth(["a", "b", "c"], n))).toEqual(["a", "b", "c", "a", "b"]);
  });
});

describe("settings", () => {
  it("requires a value and names only the setting", () => {
    expect(required({ X: " v " }, "X")).toBe("v");
    expect(() => required({ X: "  " }, "X")).toThrow(/^X is required$/);
  });

  it("takes the default for an absent number and refuses one that is not positive", () => {
    expect(positiveNumber({}, "R", 30)).toBe(30);
    expect(positiveNumber({ R: "0.5" }, "R", 30)).toBe(0.5);
    expect(() => positiveNumber({ R: "0" }, "R", 30)).toThrow("R must be a positive number");
    expect(() => positiveNumber({ R: "fast" }, "R", 30)).toThrow("R must be a positive number");
    expect(() => positiveInteger({ N: "1.5" }, "N", 1)).toThrow("N must be a positive whole");
  });

  it("checks k6 durations", () => {
    expect(duration({}, "D", "5m")).toBe("5m");
    expect(duration({ D: "1h30m" }, "D", "5m")).toBe("1h30m");
    expect(() => duration({ D: "5 minutes" }, "D", "5m")).toThrow("D must be a duration");
  });

  it("keeps a base URL's path without its trailing slashes and refuses a query", () => {
    expect(baseUrl({ U: "https://test.example/" }, "U")).toBe("https://test.example");
    expect(baseUrl({ U: "https://test.example/studio//" }, "U")).toBe(
      "https://test.example/studio",
    );
    expect(() => baseUrl({ U: "test.example" }, "U")).toThrow("U must be an http or https URL");
    expect(() => baseUrl({ U: "https://test.example/?a=1" }, "U")).toThrow("U must be");
  });

  it("takes a GUID with or without hyphens", () => {
    expect(guid({ P: A }, "P")).toBe(A);
    expect(guid({ P: B }, "P")).toBe(B);
    expect(() => guid({ P: "42" }, "P")).toThrow(/^P must be a GUID$/);
  });
});

describe("postBody", () => {
  it("sends the answers as a JSON string, as the Form Library does", () => {
    const body = JSON.parse(postBody(A, { q1: "yes" })) as Record<string, unknown>;
    expect(body).toEqual({ postId: A, surveyResult: '{"q1":"yes"}' });
  });
});

describe("burstStages", () => {
  it("ramps up, holds and drops for each burst, with a rest between bursts", () => {
    const shape = { peak: 5, rampUpSeconds: 30, holdSeconds: 20, restSeconds: 60 };
    expect(burstStages({ ...shape, bursts: 2 })).toEqual([
      { target: 5, duration: "30s" },
      { target: 5, duration: "20s" },
      { target: 0, duration: "1s" },
      { target: 0, duration: "60s" },
      { target: 5, duration: "30s" },
      { target: 5, duration: "20s" },
      { target: 0, duration: "1s" },
    ]);
  });
});

describe("usersFor", () => {
  it("covers the rate at the given request time, with at least one user", () => {
    expect(usersFor(5, 10)).toBe(50);
    expect(usersFor(0.1, 2)).toBe(1);
  });
});

describe("TARGETS_MS", () => {
  it("matches the targets of pnpm scale:check (ADR 0033, Readiness)", () => {
    expect(TARGETS_MS).toEqual({
      listSurveys: TARGETS.listSurveys,
      exportFirstByte: TARGETS.exportFirstByte,
      exportTotal: TARGETS.exportTotal,
      saveSurveyDefinition: TARGETS.saveSurveyDefinition,
    });
  });
});
