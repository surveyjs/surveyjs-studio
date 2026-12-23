/**
 * A storage listing read page by page, a page whose answer could not be read read again.
 *
 * The storage client retries a reset connection, a timeout and a 5xx itself, and a listing answer
 * cut off before its end; any other answer it cannot parse (`PARSE_ERROR`) ends the listing at
 * once. Over a run of hours that lists every survey's history, one such answer ended the run. A
 * page is asked for again from its own continuation token, so no item is given twice.
 */
import { LISTING_RETRY_DELAYS_MS } from "../../legacy/storage-options.js";

/** The client's code for an answer whose body it could not parse. */
export const isGarbledListing = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === "PARSE_ERROR";

export interface ListingRetry {
  /** The waits before each new try of a page: `delays.length + 1` tries in all. */
  delays: readonly number[];
  /** Waits `ms` (tests pass a no-op). */
  wait?: (ms: number) => Promise<void>;
  /** Told before each new try (a note in the run's report). */
  onRetry?: () => void;
}

/** What a source tells of the listings it read again, and how long it waits (tests: no wait). */
export interface ListingRetryOptions {
  /** Told the operation (`history list`, …) of each page read again. */
  onListingRetry?: (operation: string) => void;
  listingWait?: (ms: number) => Promise<void>;
}

/** The `ListingRetry` of an operation, from a source's options. */
export const listingRetry = (operation: string, options: ListingRetryOptions): ListingRetry => ({
  delays: LISTING_RETRY_DELAYS_MS,
  ...(options.listingWait && { wait: options.listingWait }),
  ...(options.onListingRetry && { onRetry: () => options.onListingRetry?.(operation) }),
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The items of a listing: `pageAt(token)` asks for the page at a continuation token (undefined:
 * the first; an answer of undefined: no page), `read` gives its items and the next token (empty
 * or undefined: the last page). A page that throws `PARSE_ERROR` is asked for again after each
 * of the delays; any other error, or the last try's, is thrown.
 */
export async function* itemsOfPages<P, T>(
  pageAt: (continuationToken: string | undefined) => Promise<P | undefined>,
  read: (page: P) => { items: readonly T[]; next: string | undefined },
  retry: ListingRetry,
): AsyncGenerator<T> {
  let token: string | undefined;
  do {
    const asked = token;
    const page = await pageWithRetries(() => pageAt(asked), retry);
    if (page === undefined) return;
    const { items, next } = read(page);
    yield* items;
    token = next === "" ? undefined : next;
  } while (token !== undefined);
}

async function pageWithRetries<P>(ask: () => Promise<P>, retry: ListingRetry): Promise<P> {
  for (let tried = 0; ; tried++) {
    try {
      return await ask();
    } catch (error) {
      if (!isGarbledListing(error) || tried >= retry.delays.length) throw error;
      retry.onRetry?.();
      await (retry.wait ?? sleep)(retry.delays[tried]!);
    }
  }
}
