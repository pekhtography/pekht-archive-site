import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createPortfolioSnapshotFromArchive } from "./create-snapshot.ts";
import { readPortfolioSnapshot } from "./snapshot.ts";
import type { LifecycleRegistry } from "./lifecycle-registry.ts";
import { generateJson, type ProviderDiagnostic } from "../journal/provider.ts";
import { validateGeminiOutput } from "./validation/gemini-output-validator.ts";
import { validatePortfolioSemantics } from "./validation/semantic-validator.ts";
import type { GeminiOutput, PortfolioSnapshot } from "./validation/types.ts";

const ROOT = process.cwd();
const ARCHIVE_DIR = join(ROOT, "src/content/archive");
const CONFIG_PATH = join(ROOT, "src/portfolio-config.json");
const REGISTRY_PATH = join(ROOT, "scripts/portfolio/lifecycle-registry.json");
const PROMPT_PATH = join(ROOT, "scripts/portfolio/prompts/create-gallery.md");
const RESPONSE_SCHEMA_PATH = join(ROOT, "scripts/portfolio/schemas/gemini-response.schema.json");
const ARTIFACT_DIR = join(ROOT, "artifacts/portfolio");
const TARGET_SAMPLE_SIZE = 1000;
const COOLDOWN_DAYS = 60;
const COOLDOWN_MS = COOLDOWN_DAYS * 24 * 60 * 60 * 1000;
const ACTIVE_GALLERY_LIMIT = 6;

type PortfolioConfigItem = {
  id: string;
  source_ids: string[];
  data: { date: string; category: string; title: string; description: string; tags: string[]; facets: string[] };
  introduction: string;
  links: { label: string; url: string }[];
  video: string | null;
  brief: { capabilities: string[]; architecture: string[] };
  curation?: Record<string, unknown>;
};

async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2) + "\\n", "utf8");
  await rename(temp, path);
}

export function deriveCategoryCode(primaryFacet: string): string {
  const code = primaryFacet.normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\\p{L}\\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "");
  if (!code) throw new Error("PORTFOLIO_CATEGORY_INVALID: primary facet cannot produce a filter code.");
  return code;
}

export function nextGalleryId(registry: LifecycleRegistry): string {
  const ids = [...registry.active_galleries, ...registry.history].map((gallery) => gallery.gallery_id);
  const next = ids.reduce((max, id) => {
    const match = id.match(/^gallery-(\d+)$/);
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0) + 1;
  return `gallery-${String(next).padStart(3, "0")}`;
}

function formatDateUTC(iso: string): string {
  const date = new Date(iso);
  return [date.getUTCDate(), date.getUTCMonth() + 1, date.getUTCFullYear()]
    .map((part, index) => String(part).padStart(index === 2 ? 4 : 2, "0"))
    .join("-");
}

function snapshotPrompt(posts: ArchivePost[]): string {
  return posts.map((post) => [
    `SOURCE_ID: ${post.source_id}`,
    `DATE: ${post.created_at}`,
    `TITLE: ${post.title}`,
    `HASHTAGS: ${post.hashtags.join(" ")}`,
    `TEXT:\n${post.body}`,
  ].join("\n")).join("\n\n---\n\n");
}

async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2) + "\n", "utf8");
  await rename(temp, path);
}

async function persistGallery(
  gallery: NonNullable<GeminiOutput["gallery"]>,
  registry: LifecycleRegistry,
  config: PortfolioConfigItem[],
  nowIso: string,
): Promise<{ registry: LifecycleRegistry; config: PortfolioConfigItem[]; galleryId: string }> {
  const galleryId = nextGalleryId(registry);
  const primaryFacet = gallery.facets[0];
  const category = deriveCategoryCode(primaryFacet);
  const newItem: PortfolioConfigItem = {
    id: galleryId,
    source_ids: gallery.source_ids,
    data: {
      date: formatDateUTC(nowIso),
      category,
      title: gallery.title,
      description: gallery.statement,
      tags: gallery.facets,
      facets: gallery.facets,
    },
    introduction: gallery.statement,
    links: [],
    video: null,
    brief: { capabilities: [], architecture: [] },
    curation: {
      roles: gallery.roles,
      composition_rationale: gallery.composition_rationale,
      alternatives_considered: gallery.alternatives_considered,
      doubts: gallery.doubts,
    },
  };

  const nextRegistry: LifecycleRegistry = {
    active_galleries: registry.active_galleries.map((entry) => ({
      ...entry,
      addedToExhibitionAt: entry.addedToExhibitionAt ?? entry.created_at,
    })),
    history: [...registry.history],
  };
  const nextConfig = [...config];

  while (nextRegistry.active_galleries.length >= ACTIVE_GALLERY_LIMIT) {
    const oldest = [...nextRegistry.active_galleries].sort((a, b) =>
      Date.parse(a.addedToExhibitionAt ?? a.created_at) - Date.parse(b.addedToExhibitionAt ?? b.created_at),
    )[0];
    if (!oldest) throw new Error("PORTFOLIO_FIFO_FAILED: no active gallery to retire.");
    nextRegistry.active_galleries = nextRegistry.active_galleries.filter((entry) => entry.gallery_id !== oldest.gallery_id);
    const configIndex = nextConfig.findIndex((entry) => entry.id === oldest.gallery_id);
    if (configIndex < 0) throw new Error(`PORTFOLIO_CONFIG_LIFECYCLE_MISMATCH: ${oldest.gallery_id} is active in Registry but absent from portfolio-config.json.`);
    nextConfig.splice(configIndex, 1);
    nextRegistry.history.push({
      gallery_id: oldest.gallery_id,
      source_ids: [...oldest.source_ids],
      created_at: oldest.created_at,
      replaced_at: nowIso,
      removed_photos: oldest.source_ids.map((source_id) => ({
        source_id,
        removedFromExhibitionAt: nowIso,
      })),
    });
  }

  nextRegistry.active_galleries.push({
    gallery_id: galleryId,
    source_ids: [...gallery.source_ids],
    created_at: nowIso,
    addedToExhibitionAt: nowIso,
  });
  nextConfig.push(newItem);

  if (nextRegistry.active_galleries.length !== ACTIVE_GALLERY_LIMIT || nextConfig.length !== ACTIVE_GALLERY_LIMIT) {
    throw new Error("PORTFOLIO_ACTIVE_COUNT_INVALID: expected exactly six displayed galleries after FIFO update.");
  }

  // Prepare both files before replacing either one. Git commits both changes together.
  await writeJsonAtomically(REGISTRY_PATH, nextRegistry);
  await writeJsonAtomically(CONFIG_PATH, nextConfig);
  return { registry: nextRegistry, config: nextConfig, galleryId };
}

export async function runPortfolio(now = new Date()): Promise<"APPROVED" | "NO_GALLERY" | "INCOMPLETE"> {
  const nowIso = now.toISOString();
  const repositoryCommit = process.env.GITHUB_SHA ??
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();

  await mkdir(ARTIFACT_DIR, { recursive: true });
  const snapshotPath = join(ARTIFACT_DIR, "input-snapshot.json");
  await createPortfolioSnapshotFromArchive({
    outputPath: snapshotPath,
    now,
    repositoryCommit,
  });
  const loaded = await readPortfolioSnapshot(snapshotPath);
  const sourceSnapshot: PortfolioSnapshot = {
    schema_version: loaded.input_snapshot.schema_version,
    repository_commit: loaded.input_snapshot.repository_commit,
    generated_at: loaded.input_snapshot.generated_at,
    sampled_count: 1000,
    content_sha256: loaded.input_snapshot.content_sha256,
    posts: loaded.snapshot.posts.map((post) => ({
      source_id: post.source_id,
      body: post.body,
    })),
  };

  if (!process.env.GEMINI_API_KEY) {
    await writeJsonAtomically(join(ARTIFACT_DIR, "run-result.json"), {
      status: "INCOMPLETE", input_snapshot: loaded.input_snapshot, gemini_output: null,
      validation: { status: "NOT_RUN", structural: "NOT_RUN", semantic: "NOT_RUN", process: "NOT_RUN", findings: [] },
      provider_diagnostics: [], error: "GEMINI_API_KEY is not configured; no provider request was made.",
    });
    throw new Error("GEMINI_API_KEY is not configured; Portfolio stopped before provider request.");
  }

  const promptTemplate = await readFile(PROMPT_PATH, "utf8");
  const promptSnapshot = loaded.snapshot.posts.map((post) => [
    `SOURCE_ID: ${post.source_id}`,
    `X_ID: ${post.x_id}`,
    `DATE: ${post.created_at}`,
    `TITLE: ${post.title}`,
    `IMAGE: ${post.image}`,
    `HASHTAGS: ${post.hashtags.join(" ")}`,
    `TEXT:\\n${post.body}`,
  ].join("\\n")).join("\\n\\n---\\n\\n");
  const prompt = promptTemplate.replace("{{SNAPSHOT}}", promptSnapshot);
  const responseSchema = JSON.parse(await readFile(RESPONSE_SCHEMA_PATH, "utf8"));
  const providerDiagnostics: ProviderDiagnostic[] = [];
  let output: GeminiOutput;
  try {
    output = await generateJson(prompt, responseSchema, {
      runId: process.env.GITHUB_RUN_ID ?? randomUUID(),
      stage: "PORTFOLIO",
      onDiagnostic: (metric) => providerDiagnostics.push(metric),
    }) as GeminiOutput;
  } catch (error) {
    await writeJsonAtomically(join(ARTIFACT_DIR, "run-result.json"), {
      status: "INCOMPLETE", input_snapshot: loaded.input_snapshot, gemini_output: null,
      validation: { status: "NOT_RUN", structural: "NOT_RUN", semantic: "NOT_RUN", process: "NOT_RUN", findings: [] },
      provider_diagnostics: providerDiagnostics,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  const structural = validateGeminiOutput(output);
  const findings: Array<{ check_id: string; severity: "ERROR" | "WARNING" | "INFO"; message: string }> = [];
  if (!structural.ok) findings.push(...structural.errors.map((message) => ({
    check_id: "GEMINI_OUTPUT_STRUCTURE", severity: "ERROR" as const, message,
  })));

  if (!structural.ok) {
    await writeJsonAtomically(join(ARTIFACT_DIR, "run-result.json"), {
      status: "INCOMPLETE", input_snapshot: loaded.input_snapshot, gemini_output: output,
      validation: { status: "FAIL", structural: "FAIL", semantic: "NOT_RUN", process: "PASS", findings },
      provider_diagnostics: providerDiagnostics,
    });
    return "INCOMPLETE";
  }

  if (output.gallery === null) {
    await writeJsonAtomically(join(ARTIFACT_DIR, "run-result.json"), {
      status: "NO_GALLERY", input_snapshot: loaded.input_snapshot, gemini_output: output,
      validation: { status: "PASS", structural: "PASS", semantic: "NOT_RUN", process: "PASS", findings },
      provider_diagnostics: providerDiagnostics,
    });
    return "NO_GALLERY";
  }

  const semantic = validatePortfolioSemantics(output, sourceSnapshot);
  if (!semantic.ok) {
    findings.push(...semantic.errors.map((message) => ({
      check_id: "SOURCE_GROUNDING", severity: "ERROR" as const, message,
    })));
    await writeJsonAtomically(join(ARTIFACT_DIR, "run-result.json"), {
      status: "INCOMPLETE", input_snapshot: loaded.input_snapshot, gemini_output: output,
      validation: { status: "FAIL", structural: "PASS", semantic: "FAIL", process: "PASS", findings },
      provider_diagnostics: providerDiagnostics,
    });
    return "INCOMPLETE";
  }

  const registry = JSON.parse(await readFile(REGISTRY_PATH, "utf8")) as LifecycleRegistry;
  const config = JSON.parse(await readFile(CONFIG_PATH, "utf8")) as PortfolioConfigItem[];
  const persisted = await persistGallery(output.gallery, registry, config, nowIso);
  await writeJsonAtomically(join(ARTIFACT_DIR, "run-result.json"), {
    status: "APPROVED", gallery_id: persisted.galleryId, input_snapshot: loaded.input_snapshot,
    gemini_output: output,
    validation: { status: "PASS", structural: "PASS", semantic: "PASS", process: "PASS", findings },
    provider_diagnostics: providerDiagnostics,
  });
  console.info("PORTFOLIO_RESULT:", JSON.stringify({
    status: "APPROVED", gallery_id: persisted.galleryId,
    active_galleries: persisted.registry.active_galleries.length,
    displayed_galleries: persisted.config.length,
  }));
  return "APPROVED";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runPortfolio().then((status) => {
    console.info(`PORTFOLIO_STATUS: ${status}`);
    if (status === "INCOMPLETE") process.exitCode = 1;
  }).catch((error) => {
    console.error("PORTFOLIO_RUN_FAILED:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
