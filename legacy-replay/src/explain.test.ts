import { describe, expect, it } from "vitest";
import type { Answer } from "./compare.js";
import { explainAnswers } from "./explain.js";

const json = (value: unknown, status = 200, type = "application/json; charset=utf-8"): Answer => ({
  status,
  headers: { "content-type": type },
  body: Buffer.from(JSON.stringify(value)),
});
const empty = (status: number): Answer => ({ status, headers: {}, body: Buffer.alloc(0) });
const file = (value: unknown) => json(value, 200, "application/octet-stream");

describe("explainAnswers", () => {
  it("leaves equal answers alone, with nothing explained", () => {
    expect(explainAnswers("getSurvey", json({ a: 1 }), json({ a: 1 }))).toEqual({
      differences: [],
      explained: [],
    });
  });

  it("sets aside getSurveyInfo's IsPublished null that the bridge answers as a boolean", () => {
    const info = (isPublished: unknown, name = "S") =>
      json({ Info: { Name: name, IsPublished: isPublished } });
    expect(explainAnswers("getSurveyInfo", info(null), info(true))).toEqual({
      differences: [],
      explained: ["IsPublished null→boolean"],
    });
    // Anything else still differs.
    const other = explainAnswers("getSurveyInfo", info(null, "S"), info(true, "T"));
    expect(other.differences).toEqual([{ at: "body.json.Info.Name", expected: "S", actual: "T" }]);
    expect(explainAnswers("getSurveyInfo", info(false), info(true)).differences).toEqual([
      { at: "body.json.Info.IsPublished", expected: false, actual: true },
    ]);
  });

  it("sets aside getSurveyInfo's empty 400 for the old empty 500", () => {
    expect(explainAnswers("getSurveyInfo", empty(500), empty(400))).toEqual({
      differences: [],
      explained: ["a survey the caller may not read: 400, not 500"],
    });
    expect(explainAnswers("getSurvey", empty(500), empty(400)).differences).toHaveLength(1);
  });

  it("compares an export's rows without their order", () => {
    const rows = [{ q: 1 }, { q: 2 }];
    expect(
      explainAnswers(
        "exportSurveyResults",
        file({ ResultCount: 2, Data: rows }),
        file({ ResultCount: 2, Data: [...rows].reverse() }),
      ),
    ).toEqual({ differences: [], explained: ["Data compared without order"] });
  });

  it("sets aside the export's IPAddress and ClientId that the old export left out", () => {
    expect(
      explainAnswers(
        "exportSurveyResults",
        file({ ResultCount: 1, Data: [{ q: 1 }] }),
        file({ ResultCount: 1, Data: [{ q: 1, IPAddress: null, ClientId: "c" }] }),
      ),
    ).toEqual({ differences: [], explained: ["IPAddress, ClientId kept in the export"] });
  });

  it("compares the export's times to the millisecond, as Studio keeps them", () => {
    expect(
      explainAnswers(
        "exportSurveyResults",
        file({ ResultCount: 1, Data: [{ HappendAt: "2026-04-14T07:58:38.0376272Z" }] }),
        file({ ResultCount: 1, Data: [{ HappendAt: "2026-04-14T07:58:38.037Z" }] }),
      ),
    ).toEqual({ differences: [], explained: ["times to the millisecond"] });
    // Another millisecond is a difference.
    expect(
      explainAnswers(
        "exportSurveyResults",
        file({ ResultCount: 1, Data: [{ HappendAt: "2026-04-14T07:58:38.0376272Z" }] }),
        file({ ResultCount: 1, Data: [{ HappendAt: "2026-04-14T07:58:38.038Z" }] }),
      ).differences.length,
    ).toBeGreaterThan(0);
  });

  it("reads a time the bridge writes without trailing zeros as the same millisecond", () => {
    // The bridge writes 120 ms as the old API did: `.12Z`.
    expect(
      explainAnswers(
        "exportSurveyResults",
        file({ ResultCount: 1, Data: [{ HappendAt: "2026-04-14T07:58:38.1204567Z" }] }),
        file({ ResultCount: 1, Data: [{ HappendAt: "2026-04-14T07:58:38.12Z" }] }),
      ),
    ).toEqual({ differences: [], explained: ["times to the millisecond"] });
    expect(
      explainAnswers(
        "exportSurveyResults",
        file({ ResultCount: 1, Data: [{ HappendAt: "2026-04-14T07:58:38.0004567Z" }] }),
        file({ ResultCount: 1, Data: [{ HappendAt: "2026-04-14T07:58:38Z" }] }),
      ),
    ).toEqual({ differences: [], explained: ["times to the millisecond"] });
  });

  it("calls responses the copy does not have yet newer, not different", () => {
    const old = file({ ResultCount: 3, Data: [{ q: 3 }, { q: 1 }, { q: 2 }] });
    expect(
      explainAnswers(
        "exportSurveyResults",
        old,
        file({ ResultCount: 2, Data: [{ q: 1 }, { q: 2 }] }),
      ),
    ).toEqual({ differences: [], explained: ["1 response newer than the copy"] });
    expect(
      explainAnswers(
        "exportSurveyResults",
        old,
        file({ ResultCount: 2, Data: [{ q: 2 }, { q: 1 }] }),
      ),
    ).toEqual({
      differences: [],
      explained: ["Data compared without order", "1 response newer than the copy"],
    });
    // A row the old service lacks is a difference.
    const extra = explainAnswers(
      "exportSurveyResults",
      file({ ResultCount: 1, Data: [{ q: 1 }] }),
      file({ ResultCount: 2, Data: [{ q: 1 }, { q: 9 }] }),
    );
    expect(extra.differences.length).toBeGreaterThan(0);
  });
});
