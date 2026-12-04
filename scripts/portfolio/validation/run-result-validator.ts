import { exactKeys, isNonEmptyString, isRecord, isStatus, result } from "./shared.ts";
import { validateGeminiOutput } from "./gemini-output-validator.ts";
import type { ValidationResult } from "./types.ts";

const quotaTypes = new Set(["daily", "tpm", "rpm", "unknown", null]);

export function validateRunResult(value: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) return { ok: false, errors: ["run_result: expected an object"] };
  exactKeys(value, value.status === "APPROVED" ? ["status", "gallery_id", "input_snapshot", "gemini_output", "validation", "provider_diagnostics"] : ["status", "input_snapshot", "gemini_output", "validation", "provider_diagnostics"], "run_result", errors);
  if (!["APPROVED", "NO_GALLERY", "INCOMPLETE"].includes(String(value.status))) errors.push("status: invalid run status");
  if (value.status === "APPROVED") {
    if (!isNonEmptyString(value.gallery_id) || !(value.gallery_id.startsWith("gallery-") && value.gallery_id.length >= 11 && /^[0-9]+$/.test(value.gallery_id.slice(8)))) errors.push("gallery_id: required for APPROVED and must be a gallery ID");
  } else if ("gallery_id" in value) errors.push("gallery_id: only valid for APPROVED");

  const snapshot = value.input_snapshot;
  if (!isRecord(snapshot)) errors.push("input_snapshot: expected an object");
  else {
    exactKeys(snapshot, ["schema_version", "repository_commit", "generated_at", "sampled_count", "content_sha256"], "input_snapshot", errors);
    if (!isNonEmptyString(snapshot.schema_version)) errors.push("input_snapshot.schema_version: required");
    if (typeof snapshot.repository_commit !== "string" || !/^[0-9a-fA-F]{40}$/.test(snapshot.repository_commit)) errors.push("input_snapshot.repository_commit: expected 40-character commit SHA");
    if (typeof snapshot.generated_at !== "string" || !Number.isFinite(Date.parse(snapshot.generated_at)) || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T/.test(snapshot.generated_at)) errors.push("input_snapshot.generated_at: expected ISO date-time");
    if (snapshot.sampled_count !== 1000) errors.push("input_snapshot.sampled_count: expected 1000");
    if (typeof snapshot.content_sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(snapshot.content_sha256)) errors.push("input_snapshot.content_sha256: expected 64-character SHA-256");
  }

  const output = value.gemini_output;
  if (output !== null) {
    const checked = validateGeminiOutput(output);
    if (!checked.ok) errors.push(...checked.errors.map((e) => `gemini_output: ${e}`));
  }

  const validation = value.validation;
  if (!isRecord(validation)) errors.push("validation: expected an object");
  else {
    exactKeys(validation, ["status", "structural", "semantic", "process", "findings"], "validation", errors);
    for (const key of ["status", "structural", "semantic", "process"] as const) if (!isStatus(validation[key])) errors.push(`validation.${key}: invalid status`);
    if (!Array.isArray(validation.findings)) errors.push("validation.findings: expected an array");
    else validation.findings.forEach((finding, index) => {
      const path = `validation.findings[${index}]`;
      if (!isRecord(finding)) { errors.push(`${path}: expected an object`); return; }
      const expected = "source_id" in finding ? ["check_id", "severity", "message", "source_id"] : ["check_id", "severity", "message"];
      exactKeys(finding, expected, path, errors);
      if (!isNonEmptyString(finding.check_id) || !isNonEmptyString(finding.message)) errors.push(`${path}: check_id and message are required`);
      if (!["ERROR", "WARNING", "INFO"].includes(String(finding.severity))) errors.push(`${path}.severity: invalid severity`);
      if ("source_id" in finding && !isNonEmptyString(finding.source_id)) errors.push(`${path}.source_id: expected a non-empty string`);
    });
  }

  if (!Array.isArray(value.provider_diagnostics)) errors.push("provider_diagnostics: expected an array");
  else value.provider_diagnostics.forEach((metric, index) => {
    const path = `provider_diagnostics[${index}]`;
    const fields = ["run_id", "stage", "model", "attempt", "prompt_chars", "prompt_bytes", "request_bytes", "duration_ms", "http_status", "input_tokens", "output_tokens", "total_tokens", "cached_input_tokens", "quota_type"];
    if (!isRecord(metric)) { errors.push(`${path}: expected an object`); return; }
    exactKeys(metric, fields, path, errors);
    for (const key of ["run_id", "model"] as const) if (!isNonEmptyString(metric[key])) errors.push(`${path}.${key}: required`);
    if (metric.stage !== "PORTFOLIO") errors.push(`${path}.stage: expected PORTFOLIO`);
    for (const key of ["attempt", "prompt_chars", "prompt_bytes", "request_bytes", "duration_ms"] as const) {
      if (!Number.isInteger(metric[key]) || (metric[key] as number) < (key === "attempt" ? 1 : 0)) errors.push(`${path}.${key}: invalid non-negative integer`);
    }
    for (const key of ["http_status", "input_tokens", "output_tokens", "total_tokens", "cached_input_tokens"] as const) {
      if (metric[key] !== null && (!Number.isInteger(metric[key]) || (metric[key] as number) < 0)) errors.push(`${path}.${key}: expected a non-negative integer or null`);
    }
    if (!quotaTypes.has(metric.quota_type as string | null)) errors.push(`${path}.quota_type: invalid quota type`);
  });

  if (isRecord(validation)) {
    if (value.status === "APPROVED") {
      if (!isRecord(output) || !isRecord(output.gallery) || !isRecord(output.test) || output.test.decision !== "APPROVE") errors.push("status APPROVED requires a gallery and Gemini decision APPROVE");
      if (validation.status !== "PASS" || validation.structural !== "PASS" || validation.semantic !== "PASS" || validation.process !== "PASS") errors.push("status APPROVED requires all validation levels PASS");
    }
    if (value.status === "NO_GALLERY") {
      if (!isRecord(output) || output.gallery !== null || !isRecord(output.test) || output.test.decision !== "REJECT") errors.push("status NO_GALLERY requires gallery null and Gemini decision REJECT");
      if (validation.status !== "PASS" || validation.structural !== "PASS" || validation.semantic !== "NOT_RUN" || validation.process !== "PASS") errors.push("status NO_GALLERY requires structural PASS, semantic NOT_RUN, process PASS");
    }
    if (value.status === "INCOMPLETE" && validation.status !== "FAIL" && validation.status !== "NOT_RUN") errors.push("status INCOMPLETE requires validation status FAIL or NOT_RUN");
    if (value.status === "INCOMPLETE" && validation.status === "NOT_RUN" && (output !== null || validation.structural !== "NOT_RUN" || validation.semantic !== "NOT_RUN" || validation.process !== "FAIL")) errors.push("provider-exhausted INCOMPLETE requires null output, NOT_RUN checks, and process FAIL");
  }
  return result(errors);
}
