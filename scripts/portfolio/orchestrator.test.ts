import test from "node:test";
import assert from "node:assert/strict";
import { deriveCategoryCode, nextGalleryId } from "./orchestrator.ts";
import { classifyLifecyclePublications } from "./lifecycle-registry.ts";

test("derives stable lowercase filter codes from the primary AI facet", () => {
  assert.equal(deriveCategoryCode("Urban Life"), "urban-life");
  assert.equal(deriveCategoryCode("Écologie & Nature"), "ecologie-nature");
  assert.equal(deriveCategoryCode("  Light  "), "light");
  assert.equal(deriveCategoryCode("Город и свет"), "город-и-свет");
});

test("rejects an empty primary facet", () => {
  assert.throws(() => deriveCategoryCode(" !!! "));
});

test("allocates the next gallery ID across active and retired lifecycle records", () => {
  const registry:any = {
    active_galleries: [{ gallery_id: "gallery-006", source_ids: [], created_at: "2026-12-04T00:00:00Z" }],
    history: [{ gallery_id: "gallery-012", source_ids: [], created_at: "2026-01-01T00:00:00Z" }],
  };
  assert.equal(nextGalleryId(registry), "gallery-013");
});

test("starts gallery numbering at 001 for an empty registry", () => {
  assert.equal(nextGalleryId({ active_galleries: [], history: [] }), "gallery-001");
});

test("Snapshot classification excludes active and unexpired 60-day cooldown photos before sampling", () => {
  const publications = ["active-photo", "recent-photo", "just-expired"].map((source_id) => ({ source_id }));
  const registry:any = {
    active_galleries: [{
      gallery_id: "gallery-006", source_ids: ["active-photo"], created_at: "2026-12-01T00:00:00Z",
    }],
    history: [
      {
        gallery_id: "gallery-005", source_ids: ["recent-photo"], created_at: "2026-10-01T00:00:00Z",
        replaced_at: "2026-11-20T00:00:00Z",
      },
      {
        gallery_id: "gallery-004", source_ids: ["just-expired"], created_at: "2026-08-01T00:00:00Z",
        removed_photos: [{ source_id: "just-expired", removedFromExhibitionAt: "2026-10-05T00:00:00Z" }],
      },
    ],
  };
  const result = classifyLifecyclePublications(publications, registry, new Date("2026-12-04T00:00:00Z"));
  assert.deepEqual(result.eligiblePublications.map((post) => post.source_id), ["just-expired"]);
  assert.equal(result.activeGalleryExclusions.length, 1);
  assert.equal(result.cooldownExclusions.length, 1);
});
