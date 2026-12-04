import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateJson, type GenerateJsonOptions, type JsonSchema } from "../journal/provider.ts";
import { runPortfolio } from "./orchestrator.ts";

const NOW = new Date("2026-12-04T12:00:00.000Z");
const COMMIT = "a".repeat(40);

function makeGallery(sourceIds: string[]) {
  return {
    source_ids: sourceIds,
    title: "A Small Test Sequence",
    statement: "Six separate fragments form one deliberate progression.",
    filter_code: "test-sequence",
    facets: ["Sequence", "Contrast"],
    roles: sourceIds.map((source_id, index) => ({
      source_id,
      role: `Position ${index + 1}`,
      operation: "Introduces a distinct step in the sequence",
      evidence: [{ quote: "exact evidence phrase", interpretation: "A grounded textual cue" }],
      necessity: "The sequence loses one of its distinct steps without this source.",
    })),
    composition_rationale: "The order moves from an opening cue through contrast to a resolved ending.",
    alternatives_considered: ["A narrower selection with less progression"],
    doubts: [],
  };
}

async function createHarness(root: string) {
  const archiveDir = join(root, "archive");
  const publicDir = join(root, "public");
  const artifactDir = join(root, "artifacts");
  const configPath = join(root, "portfolio-config.json");
  const registryPath = join(root, "lifecycle-registry.json");
  const promptPath = join(root, "create-gallery.md");
  const schemaPath = join(root, "response-schema.json");
  await Promise.all([mkdir(archiveDir), mkdir(publicDir), mkdir(artifactDir)]);

  const activeGalleries = Array.from({ length: 6 }, (_, index) => {
    const galleryId = `gallery-${String(index + 1).padStart(3, "0")}`;
    const timestamp = new Date(Date.UTC(2026, 9, index + 1)).toISOString();
    return {
      gallery_id: galleryId,
      source_ids: [`retired-source-${index + 1}`],
      created_at: timestamp,
      addedToExhibitionAt: timestamp,
    };
  });
  const registry = { active_galleries: activeGalleries, history: [] };
  const config = activeGalleries.map((gallery) => ({
    id: gallery.gallery_id,
    source_ids: [...gallery.source_ids],
    data: {
      date: "01-10-2026",
      category: "bootstrap",
      title: gallery.gallery_id,
      description: "Existing gallery",
      tags: ["Existing"],
      facets: ["Existing"],
    },
    introduction: "Existing gallery",
    links: [],
    video: null,
    brief: { capabilities: [], architecture: [] },
  }));

  await writeFile(registryPath, JSON.stringify(registry, null, 2));
  await writeFile(configPath, JSON.stringify(config, null, 2));
  await writeFile(promptPath, "Create one gallery from the text below.\n\n{{SNAPSHOT}}\n");
  await writeFile(schemaPath, JSON.stringify({ type: "OBJECT" }));

  const sourceIds = Array.from({ length: 1000 }, (_, index) =>
    `fixture-post-${String(index).padStart(4, "0")}`,
  );
  await Promise.all(sourceIds.map(async (sourceId, index) => {
    const image = `/images/${sourceId}.jpg`;
    const markdown = [
      "---",
      `x_id: "x-${index}"`,
      `title: "Fixture title ${index}"`,
      `image: "${image}"`,
      'x_created_at: "2026-12-04T10:00:00Z"',
      "hashtags:",
      '  - "#fixture"',
      "---",
      "",
      `Fixture body for ${sourceId}: exact evidence phrase.`,
      "",
    ].join("\\n");
    await writeFile(join(archiveDir, `${sourceId}.md`), markdown);
  }));

  await mkdir(join(publicDir, "images"));
  await Promise.all(sourceIds.slice(0, 6).map((sourceId) =>
    writeFile(join(publicDir, "images", `${sourceId}.jpg`), "fixture"),
  ));

  return { archiveDir, publicDir, artifactDir, configPath, registryPath, promptPath, schemaPath, sourceIds };
}

test("runs the text-only Portfolio contract through approval, persistence, and FIFO rotation", async () => {
  const root = await mkdtemp(join(tmpdir(), "portfolio-orchestrator-"));
  try {
    const harness = await createHarness(root);
    const selectedIds = harness.sourceIds.slice(0, 6);
    const expectedOutput = { gallery: makeGallery(selectedIds), test: {
      decision: "APPROVE" as const,
      findings: ["Six sources form a coherent sequence."],
      revision_cycles: 1,
    } };

    let providerCalls = 0;
    let capturedPrompt = "";
    let capturedSchema: JsonSchema | undefined;
    const generateJsonFn: typeof generateJson = async (
      prompt: string,
      schema: JsonSchema,
      options: GenerateJsonOptions = {},
    ) => {
      providerCalls += 1;
      capturedPrompt = prompt;
      capturedSchema = schema;
      assert.equal(options.stage, "PORTFOLIO");
      return expectedOutput;
    };

    const status = await runPortfolio({
      now: NOW,
      repositoryCommit: COMMIT,
      archiveDir: harness.archiveDir,
      publicDir: harness.publicDir,
      artifactDir: harness.artifactDir,
      configPath: harness.configPath,
      registryPath: harness.registryPath,
      promptPath: harness.promptPath,
      schemaPath: harness.schemaPath,
      sample: (posts, target) => posts.slice(0, target),
      generateJsonFn,
    });

    assert.equal(status, "APPROVED");
    assert.equal(providerCalls, 1, "one unified curation request is expected");
    assert.ok(capturedPrompt.includes("SOURCE_ID: fixture-post-0000"));
    assert.ok(capturedPrompt.includes("DATE: 2026-12-04T10:00:00Z"));
    assert.ok(capturedPrompt.includes("TITLE: Fixture title 0"));
    assert.ok(capturedPrompt.includes("HASHTAGS: #fixture"));
    assert.ok(capturedPrompt.includes("TEXT:\\nFixture body for fixture-post-0000: exact evidence phrase."));
    assert.ok(!capturedPrompt.includes("/images/fixture-post-0000.jpg"), "image paths must stay out of Gemini prompt");
    assert.ok(!capturedPrompt.includes("image:"), "image metadata must stay out of Gemini prompt");
    assert.deepEqual(capturedSchema, { type: "OBJECT" });

    const nextConfig = JSON.parse(await readFile(harness.configPath, "utf8"));
    const nextRegistry = JSON.parse(await readFile(harness.registryPath, "utf8"));
    const runResult = JSON.parse(await readFile(join(harness.artifactDir, "run-result.json"), "utf8"));

    assert.equal(nextConfig.length, 6);
    assert.equal(nextRegistry.active_galleries.length, 6);
    assert.equal(nextConfig.at(-1).id, "gallery-007");
    assert.deepEqual(nextConfig.at(-1).source_ids, selectedIds);
    assert.equal(nextConfig.at(-1).data.title, "A Small Test Sequence");
    assert.equal(nextConfig.at(-1).data.description, "Six separate fragments form one deliberate progression.");
    assert.equal(nextConfig.at(-1).data.category, "test-sequence");
    assert.deepEqual(nextConfig.at(-1).data.facets, ["Sequence", "Contrast"]);
    assert.equal(nextRegistry.active_galleries.at(-1).gallery_id, "gallery-007");
    assert.equal(nextRegistry.history.at(-1).gallery_id, "gallery-001");
    assert.equal(nextRegistry.history.at(-1).replaced_at, NOW.toISOString());
    assert.equal(nextRegistry.history.at(-1).removed_photos.length, 1);
    assert.equal(runResult.status, "APPROVED");
    assert.equal(runResult.validation.structural, "PASS");
    assert.equal(runResult.validation.semantic, "PASS");
    assert.equal(runResult.validation.process, "PASS");
    assert.equal(runResult.gallery_id, "gallery-007");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
