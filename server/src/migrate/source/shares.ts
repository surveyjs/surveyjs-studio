import { ShareServiceClient } from "@azure/storage-file-share";
import type { LegacyConfig } from "../../config.js";
import { isLocalStorageString } from "../../legacy/endpoint-guard.js";
import { LegacyStoreError, statusOf } from "../../providers/azure-legacy/errors.js";
import {
  createLegacyShareReader,
  type LegacyShare,
  type LegacyShareReader,
} from "../../providers/azure-legacy/legacy-shares.js";
import { legacyStorageOptions } from "../../legacy/storage-options.js";
import { itemsOfPages, listingRetry, type ListingRetryOptions } from "./listing.js";

/** A share reader that can also name a share's files (the stub of the tests can). */
export type ListingShareReader = LegacyShareReader & {
  list?(share: LegacyShare): AsyncIterable<string>;
};

export interface ShareSource {
  shareFile(share: LegacyShare, name: string): Promise<Buffer | null>;
  /** The file names of a share's root directory; empty when the share cannot be listed. */
  shareFiles(share: LegacyShare): AsyncIterable<string>;
}

/**
 * The legacy file shares, read only. `shares` undefined: the provider's own reader over the
 * connection strings, whose warnings (a share it cannot use) go to `warn`; null: no shares (every
 * file reads as unknown).
 */
export function openShareSource(
  legacy: Pick<LegacyConfig, "surveysStorageConnectionString" | "resultsStorageConnectionString">,
  shares?: ListingShareReader | null,
  warn: (message: string) => void = () => undefined,
  options: ListingRetryOptions = {},
): ShareSource {
  const reader: LegacyShareReader | null =
    shares === undefined
      ? createLegacyShareReader(
          legacy,
          { warn: (details, message) => warn(`${message} ${JSON.stringify(details)}`) },
          true,
        )
      : shares;

  const connectionStringOf = (share: LegacyShare) =>
    share === "surveyfiles"
      ? legacy.surveysStorageConnectionString
      : legacy.resultsStorageConnectionString;

  return {
    async shareFile(share, name) {
      return reader ? reader.read(share, name) : null;
    },
    async *shareFiles(share) {
      if (shares === null) return;
      if (shares?.list) {
        yield* shares.list(share);
        return;
      }
      const connectionString = connectionStringOf(share);
      if (isLocalStorageString(connectionString)) return;
      try {
        const root = ShareServiceClient.fromConnectionString(
          connectionString,
          legacyStorageOptions(connectionString),
        ).getShareClient(share).rootDirectoryClient;
        // Page by page: a page whose answer could not be read is read again (`itemsOfPages`).
        yield* itemsOfPages(
          async (continuationToken) => {
            const answer = await root
              .listFilesAndDirectories()
              .byPage(continuationToken === undefined ? {} : { continuationToken })
              .next();
            return answer.done === true ? undefined : answer.value;
          },
          (page) => ({
            items: page.segment.fileItems.map((file) => file.name),
            next: page.continuationToken,
          }),
          listingRetry("legacy file list", options),
        );
      } catch (error) {
        if (statusOf(error) === 404) return;
        throw new LegacyStoreError("legacy file list", error);
      }
    },
  };
}
