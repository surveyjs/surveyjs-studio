import { describe, expect, it } from "vitest";
import { compareAnswers, type Answer } from "./compare.js";

const json = (body: string, headers: Record<string, string> = {}, status = 200): Answer => ({
  status,
  headers: { "content-type": "application/json; charset=utf-8", ...headers },
  body: Buffer.from(body),
});

describe("compareAnswers", () => {
  it("ignores the value of the top-level traceId, not its presence or any other traceId", () => {
    const problem = (trace: string) =>
      json(`{"title":"x","traceId":"${trace}","errors":{"traceId":"${trace}"}}`, {}, 400);
    expect(compareAnswers(problem("00-a"), problem("00-a"), "x")).toEqual([]);
    expect(compareAnswers(problem("00-a"), problem("00-b"), "x")).toEqual([
      { at: "body.json.errors.traceId", expected: "00-a", actual: "00-b" },
    ]);
    expect(
      compareAnswers(
        json('{"title":"x","traceId":"00-a"}', {}, 400),
        json('{"title":"x","traceId":"00-b"}', {}, 400),
        "x",
      ),
    ).toEqual([]);
    expect(
      compareAnswers(
        json('{"title":"x","traceId":"00-a"}', {}, 400),
        json('{"title":"x"}', {}, 400),
        "x",
      ),
    ).toEqual([{ at: "body.json", expected: ["title", "traceId"], actual: ["title"] }]);
  });

  it("finds nothing in equal answers", () => {
    expect(compareAnswers(json('{"a":1}'), json('{"a":1}'), "getSurvey")).toEqual([]);
  });

  it("ignores the order of properties, as the compatibility rule does (legacy-compat.md)", () => {
    expect(
      compareAnswers(json('{"a":1,"b":{"c":1,"d":2}}'), json('{"b":{"d":2,"c":1},"a":1}'), "x"),
    ).toEqual([]);
  });

  it("still finds the order of array items", () => {
    expect(compareAnswers(json('{"a":[1,2]}'), json('{"a":[2,1]}'), "x")).toEqual([
      { at: "body.json.a[0]", expected: 1, actual: 2 },
      { at: "body.json.a[1]", expected: 2, actual: 1 },
    ]);
  });

  it("compares JSON held in a string by its value: getSurveyInfo's Json, written again", () => {
    const info = (definition: string) => json(JSON.stringify({ Id: "s", Json: definition }));
    expect(
      compareAnswers(
        info('{\n "title": "T",\n "pages": [ { "name": "p" } ]\n}'),
        info('{"pages":[{"name":"p"}],"title":"T"}'),
        "getSurveyInfo",
      ),
    ).toEqual([]);
    expect(compareAnswers(info('{"title":"T"}'), info('{"title":"U"}'), "getSurveyInfo")).toEqual([
      { at: "body.json.Json(json).title", expected: "T", actual: "U" },
    ]);
    // A string that is no JSON object or array stays a string.
    expect(compareAnswers(json('{"a":"1"}'), json('{"a":"1.0"}'), "x")).toEqual([
      { at: "body.json.a", expected: "1", actual: "1.0" },
    ]);
  });

  it("compares HTML-encoded JSON in a string by its value, as getSurveyInfo sends Json", () => {
    const info = (definition: string) => json(JSON.stringify({ Json: definition }));
    expect(
      compareAnswers(
        info("{\n &quot;title&quot;: &quot;&lt;b&gt;T&lt;/b&gt;&quot;,\n &quot;a&quot;: 1\n}"),
        info("{&quot;a&quot;:1,&quot;title&quot;:&quot;&lt;b&gt;T&lt;/b&gt;&quot;}"),
        "getSurveyInfo",
      ),
    ).toEqual([]);
    expect(
      compareAnswers(info("{&quot;a&quot;:1}"), info("{&quot;a&quot;:2}"), "getSurveyInfo"),
    ).toEqual([{ at: "body.json.Json(json).a", expected: 1, actual: 2 }]);
  });

  it("reads an old body of the old lenient syntax as the old reader did", () => {
    const text = (body: string) => ({
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: Buffer.from(body),
    });
    expect(
      compareAnswers(
        text('{\n title: "T",\n pages: [ { name: "p" } ]\n}'),
        json('{"pages":[{"name":"p"}],"title":"T"}'),
        "getSurvey",
      ),
    ).toEqual([
      {
        at: "headers.content-type",
        expected: "text/plain; charset=utf-8",
        actual: "application/json; charset=utf-8",
      },
    ]);
    expect(compareAnswers(json('{ title: "T" }'), json('{"title":"U"}'), "getSurvey")).toEqual([
      { at: "body.json.title", expected: "T", actual: "U" },
    ]);
  });

  it("compares a JSON file's bytes (an export) by their JSON values", () => {
    const file = (body: string) => ({
      status: 200,
      headers: { "content-type": "application/octet-stream" },
      body: Buffer.from(body),
    });
    expect(
      compareAnswers(
        file('{"ResultCount":1,"Data":[{"a":1,"b":2}]}'),
        file('{"Data":[{"b":2,"a":1}],"ResultCount":1}'),
        "exportSurveyResults",
      ),
    ).toEqual([]);
    expect(
      compareAnswers(file('{"ResultCount":2}'), file('{"ResultCount":1}'), "exportSurveyResults"),
    ).toEqual([{ at: "body.json.ResultCount", expected: 2, actual: 1 }]);
  });

  it("ignores whitespace between JSON tokens", () => {
    expect(compareAnswers(json('{"a":[1,2]}'), json('{ "a": [ 1, 2 ] }\n'), "x")).toEqual([]);
  });

  it("finds a value, a type and a missing property by their paths", () => {
    expect(
      compareAnswers(
        json('{"a":{"b":[1,{"c":"x"}]},"d":null,"e":1}'),
        json('{"a":{"b":[1,{"c":"y"}]},"d":0}'),
        "x",
      ),
    ).toEqual([
      { at: "body.json", expected: ["a", "d", "e"], actual: ["a", "d"] },
      { at: "body.json.a.b[1].c", expected: "x", actual: "y" },
      { at: "body.json.d", expected: null, actual: 0 },
    ]);
  });

  it("keeps array order, and finds a length difference", () => {
    expect(compareAnswers(json("[1,2]"), json("[2,1]"), "x")).toEqual([
      { at: "body.json[0]", expected: 1, actual: 2 },
      { at: "body.json[1]", expected: 2, actual: 1 },
    ]);
    expect(compareAnswers(json("[1,2]"), json("[1]"), "x")).toEqual([
      { at: "body.json.length", expected: 2, actual: 1 },
    ]);
  });

  it("compares the arrays listed for an action in any order", () => {
    const unordered = { someAction: ["body.json.items", "body.json.groups[].ids"] };
    const old = json('{"items":[{"id":1},{"id":2}],"groups":[{"ids":[1,2]}]}');
    const bridge = json('{"items":[{"id":2},{"id":1}],"groups":[{"ids":[2,1]}]}');
    expect(compareAnswers(old, bridge, "someAction", unordered)).toEqual([]);
    expect(compareAnswers(old, bridge, "otherAction", unordered)).toHaveLength(4);
    expect(
      compareAnswers(old, json('{"items":[{"id":2}],"groups":[{"ids":[1,2]}]}'), "someAction", {
        someAction: ["body.json.items"],
      }),
    ).toEqual([{ at: "body.json.items", expected: [{ id: 1 }, { id: 2 }], actual: [{ id: 2 }] }]);
  });

  it("ignores date, server, trace and platform headers, and content-length of equal bodies", () => {
    const old = json("{}", {
      date: "Mon, 23 Nov 2026 10:00:00 GMT",
      server: "one",
      "x-request-id": "a",
      "request-context": "appId=x",
      "x-powered-by": "p",
      "set-cookie": "affinity=1",
      "transfer-encoding": "chunked",
    });
    const bridge = json("{}", { date: "Mon, 23 Nov 2026 10:00:05 GMT", "content-length": "2" });
    expect(compareAnswers(old, bridge, "x")).toEqual([]);
  });

  it("finds a different etag, and a header only one side has", () => {
    expect(compareAnswers(json("{}", { etag: '"1"' }), json("{}", { etag: '"2"' }), "x")).toEqual([
      { at: "headers.etag", expected: '"1"', actual: '"2"' },
    ]);
    expect(compareAnswers(json("{}", { "cache-control": "no-store" }), json("{}"), "x")).toEqual([
      { at: "headers.cache-control", expected: "no-store", actual: null },
    ]);
  });

  it("compares the headers callers read", () => {
    const names = [
      "content-type",
      "content-disposition",
      "location",
      "access-control-allow-origin",
      "access-control-allow-credentials",
      "access-control-expose-headers",
      "cache-control",
      "etag",
    ];
    for (const name of names) {
      const old: Answer = { status: 200, headers: { [name]: "a" }, body: Buffer.alloc(0) };
      const bridge: Answer = { status: 200, headers: { [name]: "b" }, body: Buffer.alloc(0) };
      expect(compareAnswers(old, bridge, "x"), name).toEqual([
        { at: `headers.${name}`, expected: "a", actual: "b" },
      ]);
    }
  });

  it("finds a different status", () => {
    expect(compareAnswers(json("{}", {}, 200), json("{}", {}, 404), "x")).toEqual([
      { at: "status", expected: 200, actual: 404 },
    ]);
  });

  it("compares other bodies byte for byte, showing where they start to differ", () => {
    const text = (body: string): Answer => ({
      status: 200,
      headers: { "content-type": "text/csv" },
      body: Buffer.from(body),
    });
    expect(compareAnswers(text("a,b\n1,2\n"), text("a,b\n1,2\n"), "x")).toEqual([]);
    expect(compareAnswers(text("a,b\n1,2\n"), text("a,b\r\n1,2\r\n"), "x")).toEqual([
      { at: "body.text[3]", expected: "a,b\n1,2\n", actual: "a,b\r\n1,2\r\n" },
    ]);
    const bytes = (body: number[]): Answer => ({
      status: 200,
      headers: { "content-type": "image/png" },
      body: Buffer.from(body),
    });
    expect(compareAnswers(bytes([1, 2, 3]), bytes([1, 2, 4]), "x")).toEqual([
      { at: "body.bytes[2]", expected: "AQID", actual: "AQIE" },
    ]);
  });

  it("keeps a long text body to a window around its first difference", () => {
    const head = "x".repeat(1000);
    const old: Answer = { status: 200, headers: {}, body: Buffer.from(`${head}A${head}`) };
    const bridge: Answer = { status: 200, headers: {}, body: Buffer.from(`${head}B${head}`) };
    const [difference] = compareAnswers(old, bridge, "x");
    expect(difference?.at).toBe("body.text[1000]");
    expect(String(difference?.expected)).toMatch(/^…x+Ax+…$/);
    expect(String(difference?.expected).length).toBeLessThan(400);
  });

  it("reads a JSON body the bridge cannot parse as text", () => {
    expect(compareAnswers(json('{"a":1}'), json("{oops"), "x")).toEqual([
      { at: "body.json", expected: { a: 1 }, actual: "{oops" },
    ]);
  });

  it("compares bodies as bytes when the old service's JSON does not parse", () => {
    expect(compareAnswers(json("{oops"), json("{oops!"), "x")).toEqual([
      { at: "body.text[5]", expected: "{oops", actual: "{oops!" },
    ]);
  });
});
