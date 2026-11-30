import type { CheckResult } from "./record.js";
import { mask, type CutoverSettings } from "./settings.js";

export type { CheckResult };

export type CheckDeps = { fetch?: typeof fetch; timeoutMs?: number };

const DEFAULT_TIMEOUT_MS = 10_000;

type Answer =
  | { kind: "answer"; status: number; text: string; contentType: string }
  | { kind: "failed"; message: string };

type Http = {
  settings: CutoverSettings;
  call(url: string, init?: RequestInit): Promise<Answer>;
  /** Every detail goes through here: the token and the key never leave this module. */
  result(name: string, ok: boolean, detail: string): CheckResult;
};

function makeHttp(settings: CutoverSettings, deps: CheckDeps | undefined): Http {
  const doFetch = deps?.fetch ?? fetch;
  const timeoutMs = deps?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    settings,
    async call(url, init) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await doFetch(url, { ...init, signal: controller.signal });
        const text = await response.text();
        return {
          kind: "answer",
          status: response.status,
          text,
          contentType: response.headers.get("content-type") ?? "",
        };
      } catch (error) {
        const message = controller.signal.aborted
          ? `no answer within ${timeoutMs} ms`
          : error instanceof Error
            ? error.message
            : String(error);
        return { kind: "failed", message };
      } finally {
        clearTimeout(timer);
      }
    },
    result(name, ok, detail) {
      return { name, ok, detail: mask(detail, settings) };
    },
  };
}

const trimSlash = (url: string): string => url.replace(/\/+$/, "");

/** `GET /path -> 200`, or the failure, with no query string. */
function describe(label: string, answer: Answer): string {
  return answer.kind === "answer"
    ? `${label} -> ${answer.status}`
    : `${label} failed: ${answer.message}`;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const is2xx = (answer: Answer): boolean =>
  answer.kind === "answer" && answer.status >= 200 && answer.status < 300;

export async function checkFreeze(
  settings: CutoverSettings,
  deps?: CheckDeps,
): Promise<CheckResult[]> {
  const http = makeHttp(settings, deps);
  const config = await http.call(`${trimSlash(settings.todayStudioUrl)}/api/v1/config`);
  const configBody =
    config.kind === "answer" && config.status === 200 ? parseJson(config.text) : undefined;
  const readOnly = isRecord(configBody) && configBody.readOnly === true;
  const readOnlyDetail =
    config.kind === "answer" && config.status === 200
      ? `today's Studio /config readOnly is ${readOnly}`
      : describe("today's Studio GET /api/v1/config", config);

  const old = await http.call(settings.oldServiceUrl);
  const stopped = !is2xx(old);
  const oldDetail =
    old.kind === "failed"
      ? `the old service does not answer (${old.message})`
      : stopped
        ? `the old service answers ${old.status}, which counts as stopped`
        : `the old service still answers ${old.status}`;
  return [
    http.result("freeze:read-only", readOnly, readOnlyDetail),
    http.result("freeze:old-service-stopped", stopped, oldDetail),
  ];
}

function bridgeUrl(settings: CutoverSettings): string {
  const query = new URLSearchParams({ accessKey: settings.accessKey });
  return `${trimSlash(settings.bridgeUrl)}/private/v1/Surveys/getActive?${query.toString()}`;
}

async function bridgeKeyCheck(http: Http, name: string): Promise<CheckResult> {
  const answer = await http.call(bridgeUrl(http.settings));
  const array = answer.kind === "answer" && Array.isArray(parseJson(answer.text));
  const ok = answer.kind === "answer" && answer.status === 200 && array;
  const detail =
    answer.kind === "answer" && answer.status === 200 && !array
      ? "bridge getActive -> 200 but not a JSON array"
      : describe("bridge GET /private/v1/Surveys/getActive", answer);
  return http.result(name, ok, detail);
}

export async function checkHealth(
  settings: CutoverSettings,
  deps?: CheckDeps,
): Promise<CheckResult[]> {
  const http = makeHttp(settings, deps);
  const studio = await http.call(`${trimSlash(settings.studioUrl)}/healthz`);
  const bridge = await bridgeKeyCheck(http, "health:bridge");
  const forwardedPath = settings.forwardedPath.startsWith("/")
    ? settings.forwardedPath
    : `/${settings.forwardedPath}`;
  const forwarded = await http.call(`${trimSlash(settings.bridgeUrl)}${forwardedPath}`);
  return [
    http.result(
      "health:studio",
      studio.kind === "answer" && studio.status === 200,
      describe("Studio GET /healthz", studio),
    ),
    bridge,
    http.result(
      "health:forwarded",
      is2xx(forwarded),
      describe(`bridge GET ${forwardedPath}`, forwarded),
    ),
  ];
}

export async function runIntegrityChecks(
  settings: CutoverSettings,
  deps?: CheckDeps,
): Promise<CheckResult[]> {
  const http = makeHttp(settings, deps);
  const api = `${trimSlash(settings.studioUrl)}/api/v1`;
  const auth = { authorization: `Bearer ${settings.apiToken}` };
  const results: CheckResult[] = [];
  const add = (name: string, ok: boolean, detail: string): boolean => {
    results.push(http.result(name, ok, detail));
    return ok;
  };
  const status = (answer: Answer, expected: number): boolean =>
    answer.kind === "answer" && answer.status === expected;
  const jsonHeaders = { ...auth, "content-type": "application/json" };

  const list = await http.call(`${api}/surveys`, { headers: auth });
  add("integrity:list", status(list, 200), describe("GET /surveys", list));
  const publicId = encodeURIComponent(settings.publicSurveyId);
  const publicResults = await http.call(`${api}/surveys/${publicId}/results`, { headers: auth });
  add(
    "integrity:results",
    status(publicResults, 200),
    describe("GET /surveys/<public survey>/results", publicResults),
  );

  // The write cycle: once the survey exists, the delete is always attempted.
  const testName = `Cutover check ${new Date().toISOString()}`;
  const created = await http.call(`${api}/surveys`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ name: testName }),
  });
  const createdBody = created.kind === "answer" ? parseJson(created.text) : undefined;
  const surveyId =
    isRecord(createdBody) && typeof createdBody.id === "string" ? createdBody.id : undefined;
  const createdOk = status(created, 201) && surveyId !== undefined;
  add(
    "integrity:create",
    createdOk,
    createdOk
      ? `POST /surveys -> 201 (${surveyId})`
      : describe("POST /surveys", created) +
          // The server may have created it all the same (a timeout, a lost answer).
          (surveyId === undefined
            ? `; if a survey named \`${testName}\` exists, remove it by hand`
            : ""),
  );
  if (surveyId === undefined) {
    for (const name of ["definition", "post", "read-back", "delete"]) {
      add(`integrity:${name}`, false, "not run: the test survey was not created");
    }
  } else {
    const sid = encodeURIComponent(surveyId);
    let responseId: string | undefined;
    try {
      const definition = await http.call(`${api}/surveys/${sid}/definition`, {
        method: "PUT",
        headers: { ...jsonHeaders, "if-match": "*" },
        body: JSON.stringify({
          elements: [{ type: "text", name: "cutoverCheck", title: "Cutover check" }],
        }),
      });
      const definitionOk = add(
        "integrity:definition",
        status(definition, 204),
        describe("PUT /surveys/<test>/definition", definition),
      );
      if (!definitionOk) {
        add("integrity:post", false, "not run: the definition was not saved");
      } else {
        const post = await http.call(`${api}/public/surveys/${sid}/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ data: { cutoverCheck: "ok" } }),
        });
        const postBody = post.kind === "answer" ? parseJson(post.text) : undefined;
        if (isRecord(postBody) && typeof postBody.id === "string") responseId = postBody.id;
        add(
          "integrity:post",
          status(post, 201) && responseId !== undefined,
          describe("POST /public/surveys/<test>/responses", post),
        );
      }
      if (responseId === undefined) {
        add("integrity:read-back", false, "not run: no response was posted");
      } else {
        const back = await http.call(`${api}/surveys/${sid}/results`, { headers: auth });
        const body = back.kind === "answer" ? parseJson(back.text) : undefined;
        const items = isRecord(body) && Array.isArray(body.items) ? body.items : [];
        const found = items.some((item) => isRecord(item) && item.id === responseId);
        add(
          "integrity:read-back",
          status(back, 200) && found,
          status(back, 200)
            ? `GET /surveys/<test>/results -> 200, the response ${found ? "appears" : "is missing"}`
            : describe("GET /surveys/<test>/results", back),
        );
      }
    } finally {
      // Only an archived survey can be deleted, so the archive is a sub-step of the delete.
      const archive = await http.call(`${api}/surveys/${sid}`, {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify({ archived: true }),
      });
      const byHand = `remove the test survey ${surveyId} by hand`;
      if (!status(archive, 200)) {
        add(
          "integrity:delete",
          false,
          `${describe("archive: PATCH /surveys/<test>", archive)}; ${byHand}`,
        );
      } else {
        const del = await http.call(`${api}/surveys/${sid}`, { method: "DELETE", headers: auth });
        const deleted = status(del, 204);
        add(
          "integrity:delete",
          deleted,
          deleted
            ? "archive and DELETE /surveys/<test> -> 204"
            : `${describe("DELETE /surveys/<test>", del)}; ${byHand}`,
        );
      }
    }
  }
  results.push(await bridgeKeyCheck(http, "integrity:bridge-key"));

  const page = await http.call(`${trimSlash(settings.studioUrl)}/s/${publicId}`);
  const publicDef = await http.call(`${api}/public/surveys/${publicId}`);
  const html = page.kind === "answer" && page.status === 200 && /html/i.test(page.contentType);
  add(
    "integrity:public-run",
    html && status(publicDef, 200),
    `${html ? "GET /s/<public survey> -> 200 html" : describe("GET /s/<public survey>", page)}; ${describe("GET /public/surveys/<public survey>", publicDef)}`,
  );
  const pubRes = await http.call(`${api}/public/surveys/${publicId}/results`);
  add(
    "integrity:public-results",
    status(pubRes, 200),
    describe("GET /public/surveys/<public survey>/results", pubRes),
  );
  return results;
}
