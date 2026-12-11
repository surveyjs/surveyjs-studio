import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadSettings, mask, SettingsError, type CutoverSettings } from "./settings.js";

const complete: Record<string, string> = {
  CUTOVER_STUDIO_URL: "https://studio.example.test",
  CUTOVER_BRIDGE_URL: "https://api.example.test",
  CUTOVER_FORWARDED_PATH: "/forwarded",
  CUTOVER_TODAY_STUDIO_URL: "https://today.example.test",
  CUTOVER_OLD_SERVICE_URL: "https://old.example.test/ping",
  CUTOVER_REMOTE: "ssh  operator@host",
  CUTOVER_SOURCE_ENV: "/srv/source.env",
  CUTOVER_TARGET_ENV: "/srv/target.env",
  CUTOVER_API_TOKEN: "token-SECRET-1",
  CUTOVER_ACCESS_KEY: "key SECRET/2&x",
  CUTOVER_PUBLIC_SURVEY_ID: "survey-1",
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cutover-settings-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(values: Record<string, string>): string {
  const file = join(dir, "cutover.env");
  writeFileSync(
    file,
    Object.entries(values)
      .map(([name, value]) => `${name}="${value}"`)
      .join("\n"),
  );
  return file;
}

describe("loadSettings", () => {
  it("reads every name, splitting the remote prefix", () => {
    const settings = loadSettings(write(complete));
    expect(settings.remote).toEqual(["ssh", "operator@host"]);
    expect(settings.targetEnv).toBe("/srv/target.env");
    expect(settings.accessKey).toBe("key SECRET/2&x");
  });

  it("treats an empty remote prefix as none", () => {
    expect(loadSettings(write({ ...complete, CUTOVER_REMOTE: "" })).remote).toEqual([]);
    const without = { ...complete };
    delete without.CUTOVER_REMOTE;
    expect(loadSettings(write(without)).remote).toEqual([]);
  });

  it("reads the file only, not the environment", () => {
    const without = { ...complete };
    delete without.CUTOVER_API_TOKEN;
    process.env.CUTOVER_API_TOKEN = "from-the-environment";
    try {
      expect(() => loadSettings(write(without))).toThrow(/CUTOVER_API_TOKEN/);
    } finally {
      delete process.env.CUTOVER_API_TOKEN;
    }
  });

  it("lists every missing name and no value", () => {
    const rest = { ...complete };
    delete rest.CUTOVER_BRIDGE_URL;
    delete rest.CUTOVER_SOURCE_ENV;
    let error: unknown;
    try {
      loadSettings(write(rest));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SettingsError);
    const message = (error as Error).message;
    expect(message).toContain("CUTOVER_BRIDGE_URL");
    expect(message).toContain("CUTOVER_SOURCE_ENV");
    for (const value of ["token-SECRET-1", "key SECRET/2&x", "studio.example.test"]) {
      expect(message).not.toContain(value);
    }
  });

  it("refuses http: except loopback", () => {
    expect(() =>
      loadSettings(write({ ...complete, CUTOVER_STUDIO_URL: "http://studio.example.test" })),
    ).toThrow(/CUTOVER_STUDIO_URL/);
    expect(() => loadSettings(write({ ...complete, CUTOVER_BRIDGE_URL: "not a url" }))).toThrow(
      /CUTOVER_BRIDGE_URL/,
    );
    for (const host of ["localhost:3000", "127.0.0.1:3000", "[::1]:3000"]) {
      expect(
        loadSettings(write({ ...complete, CUTOVER_STUDIO_URL: `http://${host}` })).studioUrl,
      ).toBe(`http://${host}`);
    }
  });

  it("refuses whitespace and shell characters in the server paths", () => {
    for (const bad of ["/srv/a b.env", "/srv/a;rm.env", "$(x)", "/srv/a'b", "a|b", "a&b", "a`b"]) {
      for (const name of ["CUTOVER_SOURCE_ENV", "CUTOVER_TARGET_ENV"]) {
        expect(() => loadSettings(write({ ...complete, [name]: bad }))).toThrow(name);
      }
    }
  });

  it("reads the optional skip-responses path, absent when unset or empty", () => {
    expect(
      loadSettings(write({ ...complete, CUTOVER_SKIP_RESPONSES: " /srv/skip-responses.txt " }))
        .skipResponses,
    ).toBe("/srv/skip-responses.txt");
    expect(loadSettings(write(complete))).not.toHaveProperty("skipResponses");
    expect(loadSettings(write({ ...complete, CUTOVER_SKIP_RESPONSES: "" }))).not.toHaveProperty(
      "skipResponses",
    );
  });

  it("refuses whitespace and shell characters in the skip-responses path", () => {
    for (const bad of ["/srv/a b.txt", "/srv/a;rm.txt", "$(x)", "a|b"]) {
      expect(() => loadSettings(write({ ...complete, CUTOVER_SKIP_RESPONSES: bad }))).toThrow(
        "CUTOVER_SKIP_RESPONSES",
      );
    }
  });

  it("names the file when it cannot be read", () => {
    expect(() => loadSettings(join(dir, "missing.env"))).toThrow(SettingsError);
  });
});

describe("mask", () => {
  it("hides the token and the key, raw and URL-encoded", () => {
    const settings = loadSettings(write(complete)) as CutoverSettings;
    const text = [
      "token token-SECRET-1",
      "key key SECRET/2&x",
      `url ?k=${encodeURIComponent("key SECRET/2&x")}`,
      `uri ?k=${encodeURI("key SECRET/2&x")}`,
    ].join("\n");
    const masked = mask(text, settings);
    expect(masked).not.toContain("SECRET");
    expect(masked).not.toContain("%20");
    expect(masked.match(/\*\*\*/g)).toHaveLength(4);
  });

  it("hides the key in form encoding too", () => {
    const settings = loadSettings(write(complete));
    const form = new URLSearchParams({ k: "key SECRET/2&x" }).toString();
    expect(mask(`body ${form}`, settings)).toBe("body k=***");
  });

  it("leaves text without secrets alone", () => {
    const settings = loadSettings(write(complete));
    expect(mask("nothing here", settings)).toBe("nothing here");
  });
});
