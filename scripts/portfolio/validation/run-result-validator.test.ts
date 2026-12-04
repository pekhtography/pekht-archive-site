import test from "node:test";
import assert from "node:assert/strict";
import { validateRunResult } from "./run-result-validator.ts";

const snapshot = { schema_version: "1.0", repository_commit: "a".repeat(40), generated_at: "2026-11-03T10:00:00Z", sampled_count: 1000, content_sha256: "b".repeat(64) };
const gallery = { source_ids: ["a","b","c","d","e","f"], title: "Title", statement: "Statement", filter_code: "theme", facets: ["One","Two"], roles: ["a","b","c","d","e","f"].map((source_id) => ({ source_id, role: "Role", operation: "Operation", evidence: [{ quote: "q", interpretation: "i" }], necessity: "Necessary" })), composition_rationale: "Rationale", alternatives_considered: [], doubts: [] };
const output = (galleryValue: unknown, decision: "APPROVE" | "REJECT") => ({ gallery: galleryValue, test: { decision, findings: [], revision_cycles: 0 } });
const validation = { status: "PASS", structural: "PASS", semantic: "PASS", process: "PASS", findings: [] };
const base = { input_snapshot: snapshot, validation, provider_diagnostics: [] as unknown[] };

test("accepts APPROVED with one unified Portfolio provider call", () => assert.equal(validateRunResult({ ...base, status: "APPROVED", gallery_id: "gallery-007", gemini_output: output(gallery, "APPROVE") }).ok, true));
test("accepts NO_GALLERY with structural validation and no semantic selection", () => assert.equal(validateRunResult({ ...base, validation: { ...validation, semantic: "NOT_RUN" }, status: "NO_GALLERY", gemini_output: output(null, "REJECT") }).ok, true));
test("rejects APPROVED without gallery ID", () => assert.equal(validateRunResult({ ...base, status: "APPROVED", gemini_output: output(gallery, "APPROVE") }).ok, false));
test("rejects APPROVED when semantic validation failed", () => assert.equal(validateRunResult({ ...base, validation: { ...validation, semantic: "FAIL" }, status: "APPROVED", gallery_id: "gallery-007", gemini_output: output(gallery, "APPROVE") }).ok, false));
test("accepts INCOMPLETE when source-grounding validation failed", () => assert.equal(validateRunResult({ ...base, validation: { ...validation, status: "FAIL", semantic: "FAIL" }, status: "INCOMPLETE", gemini_output: output(gallery, "APPROVE") }).ok, true));
test("accepts provider exhaustion with preserved provider diagnostics and no gallery mutation", () => assert.equal(validateRunResult({ ...base, validation: { ...validation, status: "NOT_RUN", structural: "NOT_RUN", semantic: "NOT_RUN", process: "FAIL", findings: [{ check_id: "GEMINI_PROVIDER_EXHAUSTED", severity: "ERROR", message: "all models exhausted" }] }, status: "INCOMPLETE", gemini_output: null }).ok, true));
test("validates the diagnostic shape emitted by the shared Journal provider", () => {
  const diagnostic = { run_id: "run-1", stage: "PORTFOLIO", model: "gemini-3.8-flash", attempt: 1, prompt_chars: 100, prompt_bytes: 100, request_bytes: 200, duration_ms: 10, http_status: 429, input_tokens: null, output_tokens: null, total_tokens: null, cached_input_tokens: null, quota_type: "tpm" };
  assert.equal(validateRunResult({ ...base, status: "INCOMPLETE", validation: { ...validation, status: "FAIL", structural: "NOT_RUN", semantic: "NOT_RUN", process: "FAIL", findings: [{ check_id: "GEMINI_PROVIDER_EXHAUSTED", severity: "ERROR", message: "quota" }] }, gemini_output: null, provider_diagnostics: [diagnostic] }).ok, true);
});
test("rejects malformed snapshot metadata", () => assert.equal(validateRunResult({ ...base, input_snapshot: { ...snapshot, content_sha256: "bad" }, status: "NO_GALLERY", validation: { ...validation, semantic: "NOT_RUN" }, gemini_output: output(null, "REJECT") }).ok, false));
