import { describe, expect, it } from "vitest";
import { safeErrorParts } from "./safe-error.js";

describe("safeErrorParts", () => {
  it("keeps the codes a network failure carries, underscores included", () => {
    expect(safeErrorParts({ code: "ECONNRESET" })).toEqual(["ECONNRESET"]);
    expect(safeErrorParts({ code: "EAI_AGAIN" })).toEqual(["EAI_AGAIN"]);
    expect(safeErrorParts({ code: "REQUEST_SEND_ERROR" })).toEqual(["REQUEST_SEND_ERROR"]);
    expect(safeErrorParts({ code: "UND_ERR_SOCKET" })).toEqual(["UND_ERR_SOCKET"]);
  });

  it("keeps Azure's error names, SQL numbers and HTTP statuses", () => {
    expect(safeErrorParts({ code: "AuthorizationFailure", statusCode: 403 })).toEqual([
      "AuthorizationFailure",
      "HTTP 403",
    ]);
    expect(safeErrorParts({ number: 2627 })).toEqual(["SQL error 2627"]);
  });

  it("drops a code that could carry a message, a host or a key", () => {
    expect(safeErrorParts({ code: "getaddrinfo host.example.net" })).toEqual([]);
    expect(safeErrorParts({ code: "account.blob.core.windows.net" })).toEqual([]);
    expect(safeErrorParts({ code: "AccountKey=abc" })).toEqual([]);
    expect(safeErrorParts({ code: "E" })).toEqual([]);
  });
});
