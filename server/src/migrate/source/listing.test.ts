import { describe, expect, it, vi } from "vitest";
import { isGarbledListing, itemsOfPages } from "./listing.js";

/** A listing answer that could not be read, as the storage client throws it. */
const garbled = () =>
  Object.assign(new Error('Error "Error: Invalid character" occurred while parsing'), {
    code: "PARSE_ERROR",
  });

/** Pages of two items, `p{n}` the token of page n; `fail(token)` may throw instead of a page. */
function lister(items: readonly string[], fail: (token: string | undefined) => Error | null) {
  const asked: (string | undefined)[] = [];
  const pageAt = async (token: string | undefined) => {
    asked.push(token);
    const error = fail(token);
    if (error) throw error;
    const index = token === undefined ? 0 : Number(token.slice(1));
    const next = index * 2 + 2 < items.length ? `p${index + 1}` : undefined;
    return { items: items.slice(index * 2, index * 2 + 2), next };
  };
  return { asked, pageAt };
}

const page = (p: { items: readonly string[]; next: string | undefined }) => p;
const noWait = async () => {};

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const found: T[] = [];
  for await (const item of items) found.push(item);
  return found;
}

describe("a listing read page by page", () => {
  it("reads a page whose answer could not be read again, from the same continuation token", async () => {
    let failures = 1;
    const { asked, pageAt } = lister(["a", "b", "c"], (token) =>
      token === undefined && failures-- > 0 ? garbled() : null,
    );
    const items = await collect(itemsOfPages(pageAt, page, { delays: [5], wait: noWait }));
    expect(items).toEqual(["a", "b", "c"]);
    expect(asked).toEqual([undefined, undefined, "p1"]);
  });

  it("never gives an item twice when a later page fails after earlier pages were given", async () => {
    let failures = 2;
    const { asked, pageAt } = lister(["a", "b", "c", "d", "e"], (token) =>
      token === "p2" && failures-- > 0 ? garbled() : null,
    );
    const items = await collect(itemsOfPages(pageAt, page, { delays: [5, 5], wait: noWait }));
    expect(items).toEqual(["a", "b", "c", "d", "e"]);
    expect(asked).toEqual([undefined, "p1", "p2", "p2", "p2"]);
  });

  it("waits before each new try, and tells each one", async () => {
    let failures = 2;
    const { pageAt } = lister(["a"], () => (failures-- > 0 ? garbled() : null));
    const waits: number[] = [];
    const onRetry = vi.fn();
    const items = await collect(
      itemsOfPages(pageAt, page, {
        delays: [10, 20, 40],
        wait: async (ms) => void waits.push(ms),
        onRetry,
      }),
    );
    expect(items).toEqual(["a"]);
    expect(waits).toEqual([10, 20]);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("gives up after its tries with the last error", async () => {
    const { asked, pageAt } = lister(["a"], () => garbled());
    await expect(
      collect(itemsOfPages(pageAt, page, { delays: [1, 1], wait: noWait })),
    ).rejects.toMatchObject({ code: "PARSE_ERROR" });
    expect(asked).toHaveLength(3);
  });

  it("does not try again on any other error (the client's own retries have had it)", async () => {
    const refused = Object.assign(new Error("refused"), { statusCode: 403 });
    const { asked, pageAt } = lister(["a"], () => refused);
    await expect(
      collect(itemsOfPages(pageAt, page, { delays: [1, 1], wait: noWait })),
    ).rejects.toBe(refused);
    expect(asked).toHaveLength(1);
  });

  it("ends at an empty continuation token, as the storage answers the last page", async () => {
    const pageAt = async (token: string | undefined) =>
      token === undefined ? { items: ["a"], next: "" } : { items: ["never"], next: undefined };
    expect(await collect(itemsOfPages(pageAt, page, { delays: [], wait: noWait }))).toEqual(["a"]);
  });

  it("knows an unreadable answer by the client's PARSE_ERROR code only", () => {
    expect(isGarbledListing(garbled())).toBe(true);
    expect(isGarbledListing(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(false);
    expect(isGarbledListing(new Error("PARSE_ERROR"))).toBe(false);
    expect(isGarbledListing(null)).toBe(false);
  });
});
