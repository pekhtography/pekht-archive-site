import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stratifiedSample } from "../../src/lib/stratified-sample.ts";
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

type ArchivePost = {
  source_id: string;
  title: string;
  body: string;
  hashtags: string[];
  image: string;
  created_at: string;
};
type LifecyclePhoto = { source_id: string; removedFromExhibitionAt?: string };
type ActiveGallery = {
  gallery_id: string;
  source_ids: string[];
  created_at: string;
  addedToExhibitionAt?: string;
};
type HistoryGallery = {
  gallery_id: string;
  source_ids: string[];
  created_at: string;
  replaced_at?: string;
  removed_photos?: LifecyclePhoto[];
};
type LifecycleRegistry = { active_galleries: ActiveGallery[]; history: HistoryGallery[] };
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

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try { return JSON.parse(trimmed); } catch { return trimmed.slice(1, -1); }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1);
  return trimmed;
}

function parseFrontmatter(raw: string): { values: Record<string, string | string[]>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { values: {}, body: raw.trim() };
  const lines = match[1].split(/\r?\n/);
  const values: Record<string, string | string[]> = {};
  for (let i = 0; i < lines.length; i += 1) {
    const field = lines[i].match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (!field) continue;
    const [, key, rawValue] = field;
    if (rawValue.trim() === "") {
      const items: string[] = [];
      let j = i + 1;
      while (j < lines.length && /^\s+-\s*/.test(lines[j])) {
        items.push(unquote(lines[j].replace(/^\s+-\s*/, "")));
        j += 1;
      }
      if (items.length) { values[key] = items; i = j - 1; }
      continue;
    }
    const value = rawValue.trim();
    if (value.startsWith("[") && value.endsWith("]")) {
      try { values[key] = JSON.parse(value.replace(/'/g, '"')); }
      catch { values[key] = []; }
    } else values[key] = unquote(value);
  }
  return { values, body: match[2].trim() };
}

async function loadArchive(): Promise<ArchivePost[]> {
  const names = (await readdir(ARCHIVE_DIR)).filter((name) => name.endsWith(".md"));
  const posts: ArchivePost[] = [];
  for (const name of names) {
    const raw = await readFile(join(ARCHIVE_DIR, name), "utf8");
    const { values, body } = parseFrontmatter(raw);
    posts.push({
      source_id: name.replace(/\.md$/, ""),
      title: String(values.title ?? name.replace(/\.md$/, "")),
      body,
      hashtags: Array.isArray(values.hashtags) ? values.hashtags.map(String) : [],
      image: String(values.image ?? ""),
      created_at: String(values.x_created_at ?? ""),
    });
  }
  return posts;
}

export function getCooldownSourceIds(registry: LifecycleRegistry, nowMs: number): Set<string> {
  const excluded = new Set(registry.active_galleries.flatMap((gallery) => gallery.source_ids));
  for (const gallery of registry.history) {
    const removedAtById = new Map(
      (gallery.removed_photos ?? []).map((photo) => [photo.source_id, photo.removedFromExhibitionAt]),
    );
    for (const sourceId of gallery.source_ids) {
      const removedAt = removedAtById.get(sourceId) ?? gallery.replaced_at;
      // Unknown retirement dates are excluded conservatively rather than re-used accidentally.
      if (!removedAt || !Number.isFinite(Date.parse(removedAt)) || nowMs < Date.parse(removedAt) + COOLDOWN_MS) {
        excluded.add(sourceId);
      }
    }
  }
  return excluded;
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
  if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is not configured; Portfolio run stopped before provider request.");
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const archive = await loadArchive();
  const registry = JSON.parse(await readFile(REGISTRY_PATH, "utf8")) as LifecycleRegistry;
  const config = JSON.parse(await readFile(CONFIG_PATH, "utf8")) as PortfolioConfigItem[];
  const excluded = getCooldownSourceIds(registry, nowMs);
  const eligible = archive.filter((post) => !excluded.has(post.source_id));

  if (eligible.length < TARGET_SAMPLE_SIZE) {
    throw new Error(`PORTFOLIO_SNAPSHOT_INSUFFICIENT: expected at least ${TARGET_SAMPLE_SIZE} eligible posts, found ${eligible.length}. No Gemini request was made.`);
  }

  const sampled = stratifiedSample(eligible, TARGET_SAMPLE_SIZE);
  if (sampled.length !== TARGET_SAMPLE_SIZE || new Set(sampled.map((post) => post.source_id)).size !== TARGET_SAMPLE_SIZE) {
    throw new Error("PORTFOLIO_SNAPSHOT_INVALID: sampling did not produce 1,000 unique posts.");
  }

  const snapshotPosts = sampled.map((post) => ({ source_id: post.source_id, body: post.body }));
  const snapshotMaterial = sampled.map((post) => ({
    source_id: post.source_id, title: post.title, created_at: post.created_at,
    hashtags: post.hashtags, body: post.body,
  }));
  const snapshotPayload = JSON.stringify(snapshotMaterial);
  const snapshot: PortfolioSnapshot = {
    schema_version: "portfolio-snapshot-v1",
    repository_commit: process.env.GITHUB_SHA ?? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    generated_at: nowIso,
    sampled_count: TARGET_SAMPLE_SIZE,
    content_sha256: createHash("sha256").update(snapshotPayload).digest("hex"),
    posts: snapshotPosts,
  };

  await mkdir(ARTIFACT_DIR, { recursive: true });
  await writeJsonAtomically(join(ARTIFACT_DIR, "input-snapshot.json"), {
    ...snapshot,
    posts: sampled.map((post) => ({
      source_id: post.source_id, title: post.title, created_at: post.created_at,
      hashtags: post.hashtags, body: post.body,
    })),
  });

  const promptTemplate = await readFile(PROMPT_PATH, "utf8");
  const prompt = promptTemplate.replace("{{SNAPSHOT}}", snapshotPrompt(sampled));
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
      status: "INCOMPLETE", input_snapshot: snapshot, gemini_output: null,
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
      status: "INCOMPLETE", input_snapshot: snapshot, gemini_output: output,
      validation: { status: "FAIL", structural: "FAIL", semantic: "NOT_RUN", process: "PASS", findings },
      provider_diagnostics: providerDiagnostics,
    });
    return "INCOMPLETE";
  }

  if (output.gallery === null) {
    await writeJsonAtomically(join(ARTIFACT_DIR, "run-result.json"), {
      status: "NO_GALLERY", input_snapshot: snapshot, gemini_output: output,
      validation: { status: "PASS", structural: "PASS", semantic: "NOT_RUN", process: "PASS", findings },
      provider_diagnostics: providerDiagnostics,
    });
    return "NO_GALLERY";
  }

  const semantic = validatePortfolioSemantics(output, snapshot);
  if (!semantic.ok) {
    findings.push(...semantic.errors.map((message) => ({
      check_id: "SOURCE_GROUNDING", severity: "ERROR" as const, message,
    })));
    await writeJsonAtomically(join(ARTIFACT_DIR, "run-result.json"), {
      status: "INCOMPLETE", input_snapshot: snapshot, gemini_output: output,
      validation: { status: "FAIL", structural: "PASS", semantic: "FAIL", process: "PASS", findings },
      provider_diagnostics: providerDiagnostics,
    });
    return "INCOMPLETE";
  }

  const persisted = await persistGallery(output.gallery, registry, config, nowIso);
  await writeJsonAtomically(join(ARTIFACT_DIR, "run-result.json"), {
    status: "APPROVED", gallery_id: persisted.galleryId, input_snapshot: snapshot,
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
