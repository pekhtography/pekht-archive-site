import test from "node:test";
import assert from "node:assert/strict";
import { deriveCategoryCode, nextGalleryId } from "./orchestrator.ts";

test("derives stable lowercase filter codes from the primary AI facet", () => {
  assert.equal(deriveCategoryCode("Urban Life"), "urban-life");
  assert.equal(deriveCategoryCode("Écologie & Nature"), "ecologie-nature");
  assert.equal(deriveCategoryCode("  Light  "), "light");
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
