// Client-side persistence of a successful on-chain deploy to the server, which
// is the SOURCE OF TRUTH for `deployed_programs` (localStorage is only an
// optimistic cache). The capstone credential gate (LX-E2) reads that table, so
// a save that silently fails would later deny a legitimate capstone with no
// error surfaced anywhere (#622). This module classifies the save outcome and
// retries transient failures with backoff; the panel surfaces the result.

import type { LabDeployProof } from "./lab-deploy-proof";

export type SaveStatus =
  | "saving"
  | "retrying"
  | "saved"
  | "retryable"
  | "rejected"
  /** The lab key or the program belongs to another account (409). */
  | "taken";

/** Terminal outcome of a save (excludes the in-flight "saving"/"retrying"). */
export type SaveOutcome = Extract<
  SaveStatus,
  "saved" | "retryable" | "rejected" | "taken"
>;

/** The 409 codes of a lab key or program bound to another account. */
const TAKEN_CODES = new Set([
  "key_bound_elsewhere",
  "program_claimed_elsewhere",
]);

async function isTaken(res: Response): Promise<boolean> {
  if (res.status !== 409) return false;
  try {
    const body: unknown = await res.json();
    const code =
      typeof body === "object" && body !== null
        ? (body as { code?: unknown }).code
        : undefined;
    return typeof code === "string" && TAKEN_CODES.has(code);
  } catch {
    return false;
  }
}

export interface SaveDeploymentParams {
  lessonId: string;
  courseId: string;
  programId: string;
  /**
   * Signs the proof that the caller holds the program's upgrade authority key
   * (`lab-deploy-proof.ts`). Called once per attempt: a proof is good for a
   * few minutes, and a retry can come later than that.
   */
  signProof: () => Promise<LabDeployProof>;
}

export interface SaveDeploymentOptions {
  /** Backoff before each retry, in ms. Length = max auto-retries after the
   *  first attempt. Defaults to {@link RETRY_DELAYS_MS}. */
  delaysMs?: number[];
  /** Reports each status transition so the UI can reflect progress. */
  onStatus?: (status: SaveStatus) => void;
  /** Aborts the loop between steps (e.g. component unmounted). */
  isCancelled?: () => boolean;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Injectable for tests; defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

// Base ~2s, doubling: three auto-retries absorb the RPC-lag / rate-limit /
// 503-on-RPC-down windows that #620's server verification made real, without
// hammering a route that meters platform-funded RPC reads.
export const RETRY_DELAYS_MS = [2_000, 4_000, 8_000];

const SAVE_ENDPOINT = "/api/deploy/save";

/**
 * Map an HTTP status (or `null` for a network/throw) to a terminal outcome.
 * We map on STATUS, not body text: the route returns one generic error for
 * every on-chain rejection by design (#560), so text carries no signal.
 *
 * - 2xx            → saved
 * - 429 / 5xx / network → retryable (transient: rate limit, RPC down, DB blip)
 * - other 4xx      → rejected (verification failed — retrying the same
 *                    request won't help)
 */
export function classifySaveResponse(status: number | null): SaveOutcome {
  if (status !== null && status >= 200 && status < 300) return "saved";
  if (status === null || status === 429 || status >= 500) return "retryable";
  return "rejected";
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * POST the deploy to the server, retrying transient failures with backoff.
 * Resolves to the terminal outcome; `onStatus` reports intermediate states.
 */
export async function saveDeploymentWithRetry(
  params: SaveDeploymentParams,
  options: SaveDeploymentOptions = {}
): Promise<SaveOutcome> {
  const {
    delaysMs = RETRY_DELAYS_MS,
    onStatus,
    isCancelled,
    fetchImpl = fetch,
    sleep = defaultSleep,
  } = options;

  for (let attempt = 0; ; attempt++) {
    if (isCancelled?.()) return "retryable";
    onStatus?.(attempt === 0 ? "saving" : "retrying");

    let proof: LabDeployProof;
    try {
      proof = await params.signProof();
    } catch {
      // No proof, so nothing is sent. The learner can retry from the panel.
      onStatus?.("retryable");
      return "retryable";
    }
    if (isCancelled?.()) return "retryable";

    let status: number | null;
    let taken = false;
    try {
      const res = await fetchImpl(SAVE_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Listed field by field: the request carries the claim and the proof,
        // and never anything else the caller holds.
        body: JSON.stringify({
          lessonId: params.lessonId,
          courseId: params.courseId,
          programId: params.programId,
          labPublicKey: proof.labPublicKey,
          signature: proof.signature,
          timestamp: proof.timestamp,
        }),
      });
      status = res.status;
      taken = await isTaken(res);
    } catch {
      status = null; // network error — transient, retryable
    }

    if (isCancelled?.()) return "retryable";

    if (taken) {
      onStatus?.("taken");
      return "taken";
    }
    const outcome = classifySaveResponse(status);
    if (outcome === "saved") {
      onStatus?.("saved");
      return "saved";
    }
    if (outcome === "rejected") {
      onStatus?.("rejected");
      return "rejected";
    }

    // Retryable: back off and try again until the schedule is exhausted.
    if (attempt >= delaysMs.length) {
      onStatus?.("retryable");
      return "retryable";
    }
    await sleep(delaysMs[attempt] ?? 0);
  }
}
