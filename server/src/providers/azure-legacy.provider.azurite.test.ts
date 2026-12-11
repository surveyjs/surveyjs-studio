import { BlobServiceClient } from "@azure/storage-blob";
import { describe, expect, it } from "vitest";
import { replicaConfig } from "../legacy/replica-env.js";
import { createAzureLegacyProviders } from "./azure-legacy/index.js";
import { describeLicenceNoticeSuite } from "./suite/licence-notice-suite.js";
import { describeProviderSuite } from "./suite/provider-suite.js";

// Runs in the `providers-azurite` Vitest project: `pnpm test:providers:azurite`. Its global setup
// loads the golden fixtures into the local replica first.
describeProviderSuite("azure-legacy (local replica)", () =>
  Promise.resolve(createAzureLegacyProviders(replicaConfig())),
);

describe("azure-legacy text in the old reader's lenient syntax (local replica)", () => {
  // A fixture survey with a definition and two history points.
  const SURVEY = "22222222-0000-4000-8000-a00000000001";
  const LENIENT =
    '{\n pages: [\n  {\n   name: "page1",\n   elements: [ { type: "rating", name: "satisfaction" } ]\n  }\n ]\n}';
  const PARSED = {
    pages: [{ name: "page1", elements: [{ type: "rating", name: "satisfaction" }] }],
  };

  /** Replaces a blob's text for the test and puts the original back afterwards. */
  async function withBlobText(container: string, name: string, test: () => Promise<void>) {
    const config = replicaConfig();
    const blob = BlobServiceClient.fromConnectionString(config.surveysStorageConnectionString)
      .getContainerClient(container)
      .getBlockBlobClient(name);
    const original = await blob.downloadToBuffer();
    try {
      await blob.uploadData(Buffer.from(LENIENT));
      await test();
    } finally {
      await blob.uploadData(original);
    }
  }

  it("opens a survey whose definition is old Creator text (bare property names)", async () => {
    const providers = createAzureLegacyProviders(replicaConfig());
    try {
      await withBlobText("surveyjson", SURVEY, async () => {
        expect((await providers.surveys.getDefinition(SURVEY))?.content).toStrictEqual(PARSED);
      });
    } finally {
      await providers.close();
    }
  });

  it("shows a history point that is old Creator text with its content", async () => {
    const providers = createAzureLegacyProviders(replicaConfig());
    try {
      const { items } = await providers.surveys.listHistory({ surveyId: SURVEY, limit: 50 });
      const entry = items[0]!;
      await withBlobText("surveyjsonhistory", `${SURVEY}/${entry.id}`, async () => {
        expect(await providers.surveys.getHistorySnapshot(SURVEY, entry.id)).toStrictEqual(PARSED);
      });
    } finally {
      await providers.close();
    }
  });
});

describeLicenceNoticeSuite("azure-legacy (local replica)", (now) =>
  Promise.resolve(
    createAzureLegacyProviders(replicaConfig(), { accountNotices: "surveyjs-licenses", now }),
  ),
);
