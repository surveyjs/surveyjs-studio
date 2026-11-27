import { describe, expect, it } from "vitest";
import { checkFreeze, checkHealth, runIntegrityChecks } from "./checks.js";
import type { CutoverSettings } from "./settings.js";

const settings: CutoverSettings = {
  studioUrl: "https://new.example.test",
  bridgeUrl: "https://bridge.example.test/",
  forwardedPath: "/forwarded/ping",
  todayStudioUrl: "https://today.example.test",
  oldServiceUrl: "https://old.example.test",
  remote: [],
  sourceEnv: "/srv/source.env",
  targetEnv: "/srv/target.env",
  apiToken: "tok-SECRET/api+1",
  accessKey: "key SECRET&2",
  publicSurveyId: "pub-1",
};

type Call = { method: string; url: string; headers: Headers; body: string | undefined };
type Handler = (call: Call) => Response | Promise<Response> | undefined;

function stub(handler: Handler): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fn = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(call);
    const answer = handler(call);
    if (answer === undefined) return new Response("not found", { status: 404 });
    return answer;
  };
  return { fetch: fn as typeof fetch, calls };
}

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const byName = (results: { name: string; ok: boolean; detail: string }[], name: string) => {
  const found = results.find((r) => r.name === name);
  if (!found) throw new Error(`no result ${name}`);
  return found;
};

describe("checkFreeze", () => {
  it("freeze passes on readOnly true and a refused connection", async () => {
    const { fetch } = stub((c) => {
      if (c.url === "https://today.example.test/api/v1/config") return json({ readOnly: true });
      throw new TypeError("fetch failed");
    });
    const results = await checkFreeze(settings, { fetch });
    expect(results.map((r) => [r.name, r.ok])).toEqual([
      ["freeze:read-only", true],
      ["freeze:old-service-stopped", true],
    ]);
  });

  it("freeze fails when the old service answers 200", async () => {
    const { fetch } = stub((c) =>
      c.url.startsWith("https://today") ? json({ readOnly: true }) : new Response("ok"),
    );
    const results = await checkFreeze(settings, { fetch });
    expect(byName(results, "freeze:read-only").ok).toBe(true);
    expect(byName(results, "freeze:old-service-stopped").ok).toBe(false);
  });

  it("freeze counts a timeout and a 503 as stopped", async () => {
    const abortable = (async (input: string | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://today")) return json({ readOnly: true });
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
    }) as typeof fetch;
    const timedOut = await checkFreeze(settings, { fetch: abortable, timeoutMs: 20 });
    expect(byName(timedOut, "freeze:old-service-stopped").ok).toBe(true);

    const { fetch } = stub((c) =>
      c.url.startsWith("https://today")
        ? json({ readOnly: true })
        : new Response("", { status: 503 }),
    );
    const results = await checkFreeze(settings, { fetch });
    expect(byName(results, "freeze:old-service-stopped").ok).toBe(true);
  });

  it("freeze fails when readOnly is false or /config fails", async () => {
    const off = stub(() => json({ readOnly: false }));
    expect(byName(await checkFreeze(settings, { fetch: off.fetch }), "freeze:read-only").ok).toBe(
      false,
    );
    const down = stub((c) =>
      c.url.startsWith("https://today") ? new Response("", { status: 500 }) : undefined,
    );
    expect(byName(await checkFreeze(settings, { fetch: down.fetch }), "freeze:read-only").ok).toBe(
      false,
    );
    const broken = stub((c) => {
      if (c.url.startsWith("https://today")) throw new TypeError("fetch failed");
      return undefined;
    });
    expect(
      byName(await checkFreeze(settings, { fetch: broken.fetch }), "freeze:read-only").ok,
    ).toBe(false);
  });
});

describe("checkHealth", () => {
  it("health uses an action the bridge answers, not /healthz", async () => {
    const { fetch, calls } = stub((c) => {
      if (c.url === "https://new.example.test/healthz") return new Response("ok");
      if (c.url.startsWith("https://bridge.example.test/private/v1/Surveys/getActive?"))
        return json([]);
      if (c.url === "https://bridge.example.test/forwarded/ping") return new Response("pong");
      return undefined;
    });
    const results = await checkHealth(settings, { fetch });
    expect(results.map((r) => [r.name, r.ok])).toEqual([
      ["health:studio", true],
      ["health:bridge", true],
      ["health:forwarded", true],
    ]);
    const bridge = calls.find((c) => c.url.includes("getActive"));
    expect(new URL(bridge?.url ?? "").searchParams.get("accessKey")).toBe(settings.accessKey);
    expect(calls.some((c) => c.url.startsWith("https://bridge.example.test/healthz"))).toBe(false);
  });

  it("health fails when the bridge answers something that is not an array", async () => {
    const { fetch } = stub((c) =>
      c.url.includes("getActive") ? json({ a: 1 }) : new Response("ok"),
    );
    expect(byName(await checkHealth(settings, { fetch }), "health:bridge").ok).toBe(false);
  });

  it("a failed bridge check never shows the access key", async () => {
    const failing = stub((c) => {
      if (c.url.includes("getActive")) throw new TypeError(`fetch failed for ${c.url}`);
      return new Response("ok");
    });
    const status = stub((c) =>
      c.url.includes("getActive")
        ? new Response(`bad ${c.url}`, { status: 500 })
        : new Response("ok"),
    );
    for (const { fetch } of [failing, status]) {
      const results = await checkHealth(settings, { fetch });
      expect(byName(results, "health:bridge").ok).toBe(false);
      expect(JSON.stringify(results)).not.toContain("SECRET");
      expect(JSON.stringify(results)).not.toContain(encodeURIComponent(settings.accessKey));
    }
  });
});

type World = {
  deleted: string[];
  fail?: "post" | "delete" | "definition" | "archive";
  posted?: string;
  archived?: boolean;
};

function integrityStub(world: World) {
  const sid = "new-survey-id";
  return stub((c) => {
    const u = new URL(c.url);
    const p = u.pathname;
    const authed = c.headers.get("authorization") === `Bearer ${settings.apiToken}`;
    if (p.startsWith("/api/v1/surveys") && !authed) return new Response("no", { status: 401 });
    if (c.method === "GET" && p === "/api/v1/surveys") return json({ items: [], nextCursor: null });
    if (c.method === "GET" && p === "/api/v1/surveys/pub-1/results")
      return json({ items: [], nextCursor: null });
    if (c.method === "POST" && p === "/api/v1/surveys") return json({ id: sid, name: "x" }, 201);
    if (c.method === "PUT" && p === `/api/v1/surveys/${sid}/definition`)
      return world.fail === "definition"
        ? new Response("", { status: 500 })
        : new Response(null, { status: 204 });
    if (c.method === "POST" && p === `/api/v1/public/surveys/${sid}/responses`) {
      if (world.fail === "post") return new Response("", { status: 503 });
      world.posted = "resp-1";
      return json({ id: "resp-1" }, 201);
    }
    if (c.method === "GET" && p === `/api/v1/surveys/${sid}/results`)
      return json({
        items: world.posted ? [{ id: world.posted, data: { q1: "x" } }] : [],
        nextCursor: null,
      });
    if (c.method === "PATCH" && p === `/api/v1/surveys/${sid}`) {
      if (world.fail === "archive" || c.body !== JSON.stringify({ archived: true }))
        return new Response("", { status: 500 });
      world.archived = true;
      return json({ id: sid, archived: true });
    }
    if (c.method === "DELETE" && p === `/api/v1/surveys/${sid}`) {
      if (!world.archived) return new Response("", { status: 409 });
      if (world.fail === "delete") return new Response("", { status: 500 });
      world.deleted.push(sid);
      return new Response(null, { status: 204 });
    }
    if (p === "/private/v1/Surveys/getActive") return json([]);
    if (p === "/s/pub-1")
      return new Response("<html></html>", { headers: { "content-type": "text/html" } });
    if (p === "/api/v1/public/surveys/pub-1") return json({ id: "pub-1" });
    if (p === "/api/v1/public/surveys/pub-1/results") return json({ items: [] });
    return undefined;
  });
}

describe("runIntegrityChecks", () => {
  it("integrity runs the write cycle in order and passes", async () => {
    const world: World = { deleted: [] };
    const { fetch, calls } = integrityStub(world);
    const results = await runIntegrityChecks(settings, { fetch });
    expect(results.map((r) => r.name)).toEqual([
      "integrity:list",
      "integrity:results",
      "integrity:create",
      "integrity:definition",
      "integrity:post",
      "integrity:read-back",
      "integrity:delete",
      "integrity:bridge-key",
      "integrity:public-run",
      "integrity:public-results",
    ]);
    expect(results.filter((r) => !r.ok)).toEqual([]);
    const write = calls
      .filter((c) => c.method !== "GET")
      .map((c) => `${c.method} ${new URL(c.url).pathname}`);
    expect(write).toEqual([
      "POST /api/v1/surveys",
      "PUT /api/v1/surveys/new-survey-id/definition",
      "POST /api/v1/public/surveys/new-survey-id/responses",
      "PATCH /api/v1/surveys/new-survey-id",
      "DELETE /api/v1/surveys/new-survey-id",
    ]);
    const create = calls.find((c) => c.method === "POST" && c.url.endsWith("/api/v1/surveys"));
    expect(JSON.parse(create?.body ?? "{}").name).toMatch(/^Cutover check \d{4}-\d{2}-\d{2}T/);
    expect(world.deleted).toEqual(["new-survey-id"]);
  });

  it("the test survey is deleted when posting the response fails", async () => {
    const world: World = { deleted: [], fail: "post" };
    const { fetch } = integrityStub(world);
    const results = await runIntegrityChecks(settings, { fetch });
    expect(byName(results, "integrity:post").ok).toBe(false);
    expect(byName(results, "integrity:read-back").ok).toBe(false);
    expect(byName(results, "integrity:delete").ok).toBe(true);
    expect(world.deleted).toEqual(["new-survey-id"]);
  });

  it("the test survey is deleted when the definition save fails", async () => {
    const world: World = { deleted: [], fail: "definition" };
    const { fetch } = integrityStub(world);
    await runIntegrityChecks(settings, { fetch });
    expect(world.deleted).toEqual(["new-survey-id"]);
  });

  it("a failed delete names the survey id", async () => {
    const world: World = { deleted: [], fail: "delete" };
    const { fetch } = integrityStub(world);
    const results = await runIntegrityChecks(settings, { fetch });
    const del = byName(results, "integrity:delete");
    expect(del.ok).toBe(false);
    expect(del.detail).toContain("new-survey-id");
  });

  it("a failed archive names the survey id and skips the delete", async () => {
    const world: World = { deleted: [], fail: "archive" };
    const { fetch, calls } = integrityStub(world);
    const results = await runIntegrityChecks(settings, { fetch });
    const del = byName(results, "integrity:delete");
    expect(del.ok).toBe(false);
    expect(del.detail).toContain("archive");
    expect(del.detail).toContain("new-survey-id");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("a failed or timed-out create names the test survey to look for and remove by hand", async () => {
    for (const failure of ["answer", "timeout"] as const) {
      const world: World = { deleted: [] };
      const inner = integrityStub(world);
      let name: string | undefined;
      const failing = (async (input: string | URL, init?: RequestInit) => {
        const isCreate =
          init?.method === "POST" && new URL(String(input)).pathname === "/api/v1/surveys";
        if (!isCreate) return inner.fetch(input, init);
        name = JSON.parse(String(init.body)).name as string;
        if (failure === "answer") return new Response("", { status: 500 });
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }) as typeof fetch;
      const results = await runIntegrityChecks(settings, { fetch: failing, timeoutMs: 20 });
      const create = byName(results, "integrity:create");
      expect(create.ok).toBe(false);
      expect(name).toMatch(/^Cutover check \d{4}-/);
      expect(create.detail).toContain(
        failure === "answer" ? "POST /surveys -> 500" : "no answer within 20 ms",
      );
      expect(create.detail).toContain(`if a survey named \`${name}\` exists, remove it by hand`);
    }
  });

  it("the API token and the access key never appear in any detail", async () => {
    const world: World = { deleted: [], fail: "post" };
    const echo = integrityStub(world);
    const leaky = (async (input: string | URL, init?: RequestInit) => {
      const response = await echo.fetch(input, init);
      if (new URL(String(input)).pathname === "/api/v1/surveys" && !init?.method) {
        throw new TypeError(`connect failed ${new Headers(init?.headers).get("authorization")}`);
      }
      if (new URL(String(input)).pathname.includes("getActive")) {
        throw new TypeError(`connect failed ${String(input)}`);
      }
      if (response.status >= 400) {
        return new Response(
          `echo ${new Headers(init?.headers).get("authorization")} ${String(input)}`,
          { status: response.status },
        );
      }
      return response;
    }) as typeof fetch;
    const results = await runIntegrityChecks(settings, { fetch: leaky });
    expect(JSON.stringify(results)).not.toContain("SECRET");
    expect(byName(results, "integrity:bridge-key").ok).toBe(false);
    expect(byName(results, "integrity:list").detail).toContain("***");
  });
});
