export type ValidationResult = { ok: true; errors: [] } | { ok: false; errors: string[] };
export type GeminiDecision = "APPROVE" | "REJECT";
export type PortfolioRunStatus = "APPROVED" | "NO_GALLERY" | "INCOMPLETE";
export type ValidationStatus = "PASS" | "FAIL" | "NOT_RUN";
export type PortfolioStage = "PORTFOLIO";
export type ModelCallOutcome = "SUCCESS" | "FALLBACK" | "FAILED";
export interface GeminiEvidence { quote: string; interpretation: string }
export interface GeminiRole { source_id: string; role: string; operation: string; evidence: GeminiEvidence[]; necessity: string }
export interface GeminiGallery {
  source_ids: string[]; title: string; statement: string; filter_code: string; facets: string[]; roles: GeminiRole[];
  composition_rationale: string; alternatives_considered: string[]; doubts: string[];
}
export interface GeminiTest { decision: GeminiDecision; findings: string[]; revision_cycles: number }
export interface GeminiOutput { gallery: GeminiGallery | null; test: GeminiTest }
export interface PortfolioInputSnapshot {
  schema_version: string; repository_commit: string; generated_at: string;
  sampled_count: 1000; content_sha256: string;
}
export interface ValidationFinding {
  check_id: string; severity: "ERROR" | "WARNING" | "INFO"; message: string; source_id?: string;
}
export interface PortfolioValidation {
  status: ValidationStatus; structural: ValidationStatus; semantic: ValidationStatus;
  process: ValidationStatus; findings: ValidationFinding[];
}
export interface ModelCallRecord {
  call_id: string; stage: PortfolioStage; candidate_id: string | null; model: string;
  fallback_index: number; attempts: number; outcome: ModelCallOutcome;
}
export interface PortfolioProviderDiagnostic {
  run_id: string; stage: "PORTFOLIO"; model: string; attempt: number;
  prompt_chars: number; prompt_bytes: number; request_bytes: number; duration_ms: number;
  http_status: number | null; input_tokens: number | null; output_tokens: number | null;
  total_tokens: number | null; cached_input_tokens: number | null;
  quota_type: "daily" | "tpm" | "rpm" | "unknown" | null;
}
export interface PortfolioRunResult {
  status: PortfolioRunStatus; gallery_id?: string; input_snapshot: PortfolioInputSnapshot;
  gemini_output: GeminiOutput | null; validation: PortfolioValidation; provider_diagnostics: PortfolioProviderDiagnostic[];
}
export interface SnapshotPost { source_id: string; body: string }
export interface PortfolioSnapshot extends PortfolioInputSnapshot { posts: SnapshotPost[] }