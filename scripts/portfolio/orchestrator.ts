import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createPortfolioSnapshotFromArchive } from "./create-snapshot.ts";
import { loadLifecycleRegistry, type LifecycleRegistry } from "./lifecycle-registry.ts";
import { readPortfolioSnapshot, type PortfolioSnapshot } from "./snapshot.ts";
import { generateJson, ProviderModelsExhaustedError, type ProviderDiagnostic } from "../journal/provider.ts";
import { validateGeminiOutput } from "./validation/gemini-output-validator.ts";
import { validatePortfolioSemantics } from "./validation/semantic-validator.ts";
import type { GeminiGallery, GeminiOutput } from "./validation/types.ts";

const ROOT = process.cwd();
const DEFAULT_ARCHIVE_DIR = join(ROOT, "src/content/archive");
const DEFAULT_CONFIG_PATH = join(ROOT, "src/portfolio-config.json");
const DEFAULT_REGISTRY_PATH = join(ROOT, "scripts/portfolio/lifecycle-registry.json");
const DEFAULT_PROMPT_PATH = join(ROOT, "scripts/portfolio/prompts/create-gallery.md");
const DEFAULT_SCHEMA_PATH = join(ROOT, "scripts/portfolio/schemas/gemini-response.schema.json");
const DEFAULT_ARTIFACT_DIR = join(ROOT, "artifacts/portfolio");
const ACTIVE_GALLERY_LIMIT = 6;
const FILTER_CODE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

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

export function isValidFilterCode(value: unknown): value is string {
  return typeof value === "string" && FILTER_CODE_PATTERN.test(value);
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

async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  await mkdir(resolve(path, ".."), { recursive: true });
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + "\n", "utf8");
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

function assertGalleryImagesExist(gallery: GeminiGallery, snapshot: PortfolioSnapshot, publicDir: string): void {
  const byId = new Map(snapshot.posts.map((post) => [post.source_id, post]));
  for (const sourceId of gallery.source_ids) {
    const post = byId.get(sourceId);
    if (!post) throw new Error(`PORTFOLIO_SOURCE_OUTSIDE_SNAPSHOT: ${sourceId}`);
    const relativeImage = post.image.replace(/^\/+/, "");
    const imagePath = resolve(publicDir, relativeImage);
    const rel = relative(publicDir, imagePath);
    if (!rel || rel.startsWith("..") || isAbsolute(rel) || !existsSync(imagePath)) {
      throw new Error(`PORTFOLIO_IMAGE_MISSING_OR_UNSAFE: ${sourceId} -> ${post.image}`);
    }
  }
}

async function persistGallery(
  gallery: GeminiGallery,
  registry: LifecycleRegistry,
  config: PortfolioConfigItem[],
  nowIso: string,
  configPath: string,
  registryPath: string,
): Promise<{ registry: LifecycleRegistry; config: PortfolioConfigItem[]; galleryId: string }> {
  if (!isValidFilterCode(gallery.filter_code)) {
    throw new Error(`PORTFOLIO_FILTER_CODE_INVALID: ${String(gallery.filter_code)}`);
  }
  const galleryId = nextGalleryId(registry);
  const newItem: PortfolioConfigItem = {
    id: galleryId,
    source_ids: [...gallery.source_ids],
    data: {
      date: formatDateUTC(nowIso),
      category: gallery.filter_code,
      title: gallery.title,
      description: gallery.statement,
      tags: [...gallery.facets],
      facets: [...gallery.facets],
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

  // Both complete JSON replacements are prepared before the filesystem is updated.
  await writeJsonAtomically(registryPath, nextRegistry);
  await writeJsonAtomically(configPath, nextConfig);
  return { registry: nextRegistry, config: nextConfig, galleryId };
}

export async function runPortfolio(options: {
  now?: Date;
  repositoryCommit?: string;
  archiveDir?: string;
  configPath?: string;
  registryPath?: string;
  promptPath?: string;
  schemaPath?: string;
  artifactDir?: string;
  publicDir?: string;
  sample?: (posts: any[], target: number) => any[];
  generateJsonFn?: typeof generateJson;
} = {}): Promise<"APPROVED" | "NO_GALLERY" | "INCOMPLETE"> {
  if (!process.env.GEMINI_API_KEY && !options.generateJsonFn) {
    throw new Error("GEMINI_API_KEY is not configured; Portfolio run stopped before provider request.");
  }
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const archiveDir = options.archiveDir ?? DEFAULT_ARCHIVE_DIR;
  const configPath = options.configPath ?? DEFAULT_CONFIG_PATH;
  const registryPath = options.registryPath ?? DEFAULT_REGISTRY_PATH;
  const promptPath = options.promptPath ?? DEFAULT_PROMPT_PATH;
  const schemaPath = options.schemaPath ?? DEFAULT_SCHEMA_PATH;
  const artifactDir = options.artifactDir ?? DEFAULT_ARTIFACT_DIR;
  const publicDir = options.publicDir ?? join(ROOT, "public");
  const repositoryCommit = options.repositoryCommit ?? process.env.GITHUB_SHA ??
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();

  const snapshotPath = join(artifactDir, "input-snapshot.json");
  const snapshotCreated = await createPortfolioSnapshotFromArchive({
    archiveDir,
    registryPath,
    outputPath: snapshotPath,
    now,
    repositoryCommit,
    ...(options.sample ? { sample: options.sample as never } : {}),
  });
  const { snapshot } = await readPortfolioSnapshot(snapshotPath);
  const config = JSON.parse(await readFile(configPath, "utf8")) as PortfolioConfigItem[];
  const registry = loadLifecycleRegistry(registryPath);

  const promptTemplate = await readFile(promptPath, "utf8");
  const snapshotText = snapshot.posts.map((post) => [
    `SOURCE_ID: ${post.source_id}`,
    `DATE: ${post.created_at}`,
    `TITLE: ${post.title}`,
    `HASHTAGS: ${post.hashtags.join(" ")}`,
    `TEXT:\n${post.body}`,
  ].join("\n")).join("\n\n---\n\n");
  const prompt = promptTemplate.replace("{{SNAPSHOT}}", snapshotText);
  const responseSchema = JSON.parse(await readFile(schemaPath, "utf8"));
  const providerDiagnostics: ProviderDiagnostic[] = [];
  const generate = options.generateJsonFn ?? generateJson;
  let output: GeminiOutput;
  try {
    output = await generate(prompt, responseSchema, {
      runId: process.env.GITHUB_RUN_ID ?? randomUUID(),
      stage: "PORTFOLIO",
      onDiagnostic: (metric) => providerDiagnostics.push(metric),
    }) as GeminiOutput;
  } catch (error) {
    // Match Journal's provider-exhaustion contract: finish the run as INCOMPLETE,
    // preserve diagnostics, and do not touch the active exhibition.
    if (!(error instanceof ProviderModelsExhaustedError)) throw error;
    await mkdir(artifactDir, { recursive: true });
    await writeJsonAtomically(join(artifactDir, "run-result.json"), {
      status: "INCOMPLETE",
      input_snapshot: {
        schema_version: String(snapshotCreated.schema_version),
        repository_commit: snapshotCreated.repository_commit,
        generated_at: snapshotCreated.generated_at,
        sampled_count: snapshotCreated.sampled_count,
        content_sha256: snapshotCreated.content_sha256,
      },
      gemini_output: null,
      validation: {
        status: "NOT_RUN",
        structural: "NOT_RUN",
        semantic: "NOT_RUN",
        process: "FAIL",
        findings: [{
          check_id: "GEMINI_PROVIDER_EXHAUSTED",
          severity: "ERROR",
          message: error.message,
        }],
      },
      provider_diagnostics: providerDiagnostics,
    });
    console.error(error.message);
    console.info("PORTFOLIO_INCOMPLETE: Gemini model chain exhausted; active exhibition unchanged.");
    return "INCOMPLETE";
  }

  const structural = validateGeminiOutput(output);
  const findings: Array<{ check_id: string; severity: "ERROR" | "WARNING" | "INFO"; message: string }> = [];
  if (!structural.ok) findings.push(...structural.errors.map((message) => ({
    check_id: "GEMINI_OUTPUT_STRUCTURE", severity: "ERROR" as const, message,
  })));

  await mkdir(artifactDir, { recursive: true });
  if (!structural.ok) {
    await writeJsonAtomically(join(artifactDir, "run-result.json"), {
      status: "INCOMPLETE", input_snapshot: {
        schema_version: String(snapshotCreated.schema_version),
        repository_commit: snapshotCreated.repository_commit,
        generated_at: snapshotCreated.generated_at,
        sampled_count: snapshotCreated.sampled_count,
        content_sha256: snapshotCreated.content_sha256,
      }, gemini_output: output,
      validation: { status: "FAIL", structural: "FAIL", semantic: "NOT_RUN", process: "PASS", findings },
      provider_diagnostics: providerDiagnostics,
    });
    return "INCOMPLETE";
  }

  if (output.gallery === null) {
    await writeJsonAtomically(join(artifactDir, "run-result.json"), {
      status: "NO_GALLERY", input_snapshot: {
        schema_version: String(snapshotCreated.schema_version),
        repository_commit: snapshotCreated.repository_commit,
        generated_at: snapshotCreated.generated_at,
        sampled_count: snapshotCreated.sampled_count,
        content_sha256: snapshotCreated.content_sha256,
      }, gemini_output: output,
      validation: { status: "PASS", structural: "PASS", semantic: "NOT_RUN", process: "PASS", findings },
      provider_diagnostics: providerDiagnostics,
    });
    console.info("PORTFOLIO_NO_GALLERY: no gallery was published; active exhibition unchanged.");
    return "NO_GALLERY";
  }

  const semantic = validatePortfolioSemantics(output, snapshot as never);
  if (!semantic.ok) {
    findings.push(...semantic.errors.map((message) => ({
      check_id: "SOURCE_GROUNDING", severity: "ERROR" as const, message,
    })));
    await writeJsonAtomically(join(artifactDir, "run-result.json"), {
      status: "INCOMPLETE", input_snapshot: {
        schema_version: String(snapshotCreated.schema_version),
        repository_commit: snapshotCreated.repository_commit,
        generated_at: snapshotCreated.generated_at,
        sampled_count: snapshotCreated.sampled_count,
        content_sha256: snapshotCreated.content_sha256,
      }, gemini_output: output,
      validation: { status: "FAIL", structural: "PASS", semantic: "FAIL", process: "PASS", findings },
      provider_diagnostics: providerDiagnostics,
    });
    return "INCOMPLETE";
  }

  assertGalleryImagesExist(output.gallery, snapshot, publicDir);
  const persisted = await persistGallery(output.gallery, registry, config, nowIso, configPath, registryPath);
  await writeJsonAtomically(join(artifactDir, "run-result.json"), {
    status: "APPROVED", gallery_id: persisted.galleryId,
    input_snapshot: {
      schema_version: String(snapshotCreated.schema_version),
      repository_commit: snapshotCreated.repository_commit,
      generated_at: snapshotCreated.generated_at,
      sampled_count: snapshotCreated.sampled_count,
      content_sha256: snapshotCreated.content_sha256,
    },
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