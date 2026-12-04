import test from "node:test";
import assert from "node:assert/strict";
import { isValidFilterCode, nextGalleryId } from "./orchestrator.ts";

test("accepts an AI-authored lowercase filter code without deriving it from facets", () => {
  assert.equal(isValidFilterCode("urban-life"), true);
  assert.equal(isValidFilterCode("botanical2"), true);
  assert.equal(isValidFilterCode("light-and-shadow"), true);
});
test("rejects display labels or unsafe filter codes", () => {
  for (const value of ["Urban Life", "Écologie", "-light", "light_", "../archive", ""]) {
    assert.equal(isValidFilterCode(value), false, String(value));
  }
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