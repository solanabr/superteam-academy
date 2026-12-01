import { NextRequest, NextResponse } from "next/server";
import { PublicKey } from "@solana/web3.js";
import { isRateLimited, getClientIp } from "@/lib/rate-limit";
import {
  LEARNER_DEPLOY_DISABLED_ERROR,
  learnerDeployBlockFromEnv,
  type LearnerDeployBlock,
} from "@/lib/deploy/learner-deploy";
import { isLabDeployOutcome } from "@/lib/deploy/lab-binding";
import { verifyLabDeployProof } from "@/lib/deploy/lab-deploy-proof";
import { getLabConnection } from "@/lib/solana/lab-server";
import { isDevnetFailClosed } from "@/lib/solana/network";
import {
  verifyProgramDeployment,
  type DeployVerificationResult,
} from "@/lib/solana/verify-program-deploy";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { logEvent } from "@/lib/logging";

interface SaveDeployRequest {
  lessonId: string;
  courseId: string;
  programId: string;
  /** The lab key's address: the program's upgrade authority. */
  labPublicKey: string;
  /** The lab key's signature over the claim (`lib/deploy/lab-deploy-proof.ts`). */
  signature: string;
  /** When the proof was signed, in milliseconds since the epoch. */
  timestamp: number;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

// Auth/cookie + per-request DB access — never statically prerender (DYNAMIC_SERVER_USAGE).
export const dynamic = "force-dynamic";

// One generic message for every on-chain rejection: distinguishing
// missing/non-executable/wrong-authority would hand probers a free oracle
// over arbitrary program ids (#560 / LX-E1).
const VERIFICATION_FAILED = "Program verification failed";

// A lab key counts for one account, and a program for one account in a
// lesson. Only the key holder reaches these answers: the proof is checked
// first.
const BOUND_ELSEWHERE = {
  key_bound_elsewhere: "This lab key belongs to another account.",
  program_claimed_elsewhere:
    "This program is already recorded for another account.",
} as const;

// The client POSTs immediately after its own RPC confirms the deploy tx, but
// the server reads through a DIFFERENT lab RPC node — at "confirmed" commitment
// the account can lag there for a moment. One short retry absorbs that window
// (a rejected save is silently dropped client-side, which would later block
// the capstone credential gate for a legitimate deploy).
//
// The retry makes the "missing" path ~1.5s slower than other rejections — a
// timing oracle, but only over account EXISTENCE, which anyone can already
// read for free from any public devnet RPC. Equalizing would add 1.5s to
// every legitimate failure response for no secrecy gain, so we don't.
const MISSING_ACCOUNT_RETRY_DELAY_MS = 1_500;

/**
 * The in-lesson deploy is off (the flag is not on, or the lab RPC is not on
 * devnet), so no deploy is recorded either. Only a stale or scripted client
 * gets here: the lesson renders a notice instead of the deploy panel.
 */
function deployDisabled(
  reason: LearnerDeployBlock,
  logReason: string = `learner-deploy-${reason}`
): NextResponse {
  logEvent({
    event: "deploy-save.rejected",
    context: { reason: logReason },
  });
  return NextResponse.json(
    { error: LEARNER_DEPLOY_DISABLED_ERROR, reason },
    { status: 403 }
  );
}

export async function POST(request: NextRequest) {
  try {
    const block = learnerDeployBlockFromEnv(getLabConnection().rpcEndpoint);
    if (block) return deployDisabled(block);

    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 }
      );
    }

    const body = (await request.json()) as Partial<SaveDeployRequest>;

    if (
      !isNonEmptyString(body.lessonId) ||
      !isNonEmptyString(body.courseId) ||
      !isNonEmptyString(body.programId) ||
      body.labPublicKey === undefined ||
      body.signature === undefined ||
      body.timestamp === undefined
    ) {
      return NextResponse.json(
        {
          error:
            "lessonId, courseId, programId, labPublicKey, signature and timestamp are required",
        },
        { status: 400 }
      );
    }

    // Validate programId looks like a base58 Solana address (32-44 chars)
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(body.programId)) {
      return NextResponse.json(
        { error: "Invalid program ID format" },
        { status: 400 }
      );
    }

    let programPubkey: PublicKey;
    try {
      programPubkey = new PublicKey(body.programId);
    } catch {
      return NextResponse.json(
        { error: "Invalid program ID format" },
        { status: 400 }
      );
    }

    // The caller must hold the key that controls the program. The lab key
    // signs a message that names this user, course, lesson and program, and
    // the user id comes from the session, never from the body: a request
    // captured from one account does not verify for another. Checked before
    // the limiters and the RPC, so a bad proof costs neither.
    const proof = verifyLabDeployProof(
      {
        userId: user.id,
        courseId: body.courseId,
        lessonId: body.lessonId,
        programId: body.programId,
      },
      body
    );
    if (!proof.ok) {
      logEvent({
        event: "deploy-save.rejected",
        context: {
          reason: `proof:${proof.reason}`,
          userId: user.id,
          courseId: body.courseId,
          lessonId: body.lessonId,
          programId: body.programId,
        },
      });
      return NextResponse.json({ error: VERIFICATION_FAILED }, { status: 400 });
    }
    const labPublicKey = proof.labPublicKey;

    // Each save costs a few RPC reads against the server lab RPC; a save is a
    // rare event (once per deploy lesson, occasional redeploys), so a tight
    // per-user cap plus a classroom-sized per-IP cap bounds the spend.
    // failClosed: this limiter meters platform-funded RPC reads, so a store
    // error DENIES rather than handing out unmetered requests (same rationale
    // as the AI routes). A save that hits the store blip retries cleanly.
    if (
      await isRateLimited("deploy:save", user.id, {
        maxTokens: 20,
        refillIntervalMs: 3_600_000,
        failClosed: true,
      })
    ) {
      return NextResponse.json(
        { error: "Too many save attempts. Please try again later." },
        { status: 429, headers: { "Retry-After": "3600" } }
      );
    }
    if (
      await isRateLimited("deploy:save:ip", getClientIp(request.headers), {
        maxTokens: 200,
        refillIntervalMs: 3_600_000,
        failClosed: true,
      })
    ) {
      return NextResponse.json(
        { error: "Too many save attempts from this network." },
        { status: 429, headers: { "Retry-After": "3600" } }
      );
    }

    // On-chain verification (#560 / LX-E1): the submitted id must be a live,
    // executable upgradeable program whose upgrade authority is the key that
    // signed the proof. Without this, any self-reported base58 counts as a
    // deploy and the capstone credential gate (LX-E2) is farmable with someone
    // else's public program id.
    let verification: DeployVerificationResult;
    try {
      // The lab connection, never the Academy one: the program was deployed
      // on devnet, and the Academy RPC can be on another chain.
      const connection = getLabConnection();
      // The lab RPC host did not name mainnet above. The genesis hash is the
      // one signal a wrong env value can't fake: anything but devnet's is
      // refused, and an unreadable one throws and lands in the 503 below.
      if (!(await isDevnetFailClosed(() => connection.getGenesisHash()))) {
        return deployDisabled("mainnet", "lab-rpc-not-devnet");
      }
      verification = await verifyProgramDeployment(
        connection,
        programPubkey,
        labPublicKey
      );
      if (!verification.ok && verification.reason === "missing") {
        await new Promise((resolve) =>
          setTimeout(resolve, MISSING_ACCOUNT_RETRY_DELAY_MS)
        );
        verification = await verifyProgramDeployment(
          connection,
          programPubkey,
          labPublicKey
        );
      }
    } catch (err) {
      // RPC unreachable — fail closed, but as "try again", not as a rejection.
      // Loud: a stale/wrong RPC that always throws here would silently block
      // every legitimate deploy (and the capstone credential behind it), and
      // "verification fails closed" is exactly the invisible failure #725 is
      // about.
      logEvent({
        event: "deploy-save.rpc-unavailable",
        level: "error",
        context: {
          userId: user.id,
          courseId: body.courseId,
          lessonId: body.lessonId,
          error: err instanceof Error ? err.message : String(err),
        },
      });
      return NextResponse.json(
        { error: "Verification temporarily unavailable. Please try again." },
        { status: 503, headers: { "Retry-After": "30" } }
      );
    }

    if (!verification.ok) {
      // Structured so a run of a single reason (e.g. authority-mismatch across
      // many users → wrong RPC network) is greppable, without leaking the
      // reason to the client (VERIFICATION_FAILED stays generic — #560).
      logEvent({
        event: "deploy-save.rejected",
        context: {
          reason: `verification:${verification.reason}`,
          userId: user.id,
          courseId: body.courseId,
          lessonId: body.lessonId,
          programId: body.programId,
        },
      });
      return NextResponse.json({ error: VERIFICATION_FAILED }, { status: 400 });
    }

    // One transaction binds the lab key to this account, claims the program
    // for this lesson and upserts the deployed_programs row (a redeploy to the
    // same lesson replaces the program). Service-role client on purpose:
    // deployed_programs has NO client INSERT/UPDATE policies
    // (20260726121000_lockdown_deployed_programs_rls), so this verified route is
    // the only write path — a direct devtools insert can't bypass the on-chain
    // check above.
    const adminClient = createAdminClient();
    const { data: outcome, error: rpcError } = await adminClient.rpc(
      "record_lab_deploy",
      {
        p_user_id: user.id,
        p_course_id: body.courseId,
        p_lesson_id: body.lessonId,
        p_program_id: body.programId,
        p_lab_key: labPublicKey.toBase58(),
      }
    );

    if (rpcError || !isLabDeployOutcome(outcome)) {
      // The verified deploy could not be recorded — the capstone credential
      // gate reads this exact row, so a swallowed write here is the #725
      // failure mode itself. Loud and structured.
      logEvent({
        event: "deploy-save.write-failed",
        level: "error",
        context: {
          userId: user.id,
          courseId: body.courseId,
          lessonId: body.lessonId,
          programId: body.programId,
          error: rpcError?.message ?? `unexpected outcome: ${String(outcome)}`,
        },
      });
      return NextResponse.json(
        { error: "Failed to save deployment" },
        { status: 500 }
      );
    }

    if (outcome !== "saved") {
      logEvent({
        event: "deploy-save.rejected",
        context: {
          reason: outcome,
          userId: user.id,
          courseId: body.courseId,
          lessonId: body.lessonId,
          programId: body.programId,
        },
      });
      return NextResponse.json(
        { error: BOUND_ELSEWHERE[outcome], code: outcome },
        { status: 409 }
      );
    }

    // A successful write is the event #725 is waiting on (0 rows in prod, ever)
    // — log it at info so the first real end-to-end run is observable and the
    // funnel's `deploys` count has a per-event breadcrumb.
    logEvent({
      event: "deploy-save.saved",
      level: "info",
      context: {
        userId: user.id,
        courseId: body.courseId,
        lessonId: body.lessonId,
        programId: body.programId,
      },
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    // Previously an empty `catch {}` — any unexpected throw returned a generic
    // 500 with NO log, making a broken save path completely invisible. Never
    // silent again.
    logEvent({
      event: "deploy-save.unhandled",
      level: "error",
      context: { error: err instanceof Error ? err.message : String(err) },
    });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

// GET: check if user has a deployment for a given lesson (or course).
// Query params:
//   - courseId (required) — find deployments for this course
//   - lessonId (optional) — narrow to a specific lesson
export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 }
      );
    }

    const lessonId = request.nextUrl.searchParams.get("lessonId");
    const courseId = request.nextUrl.searchParams.get("courseId");

    if (!courseId) {
      return NextResponse.json(
        { error: "courseId is required" },
        { status: 400 }
      );
    }

    let query = supabase
      .from("deployed_programs")
      .select("program_id, network, deployed_at")
      .eq("user_id", user.id)
      .eq("course_id", courseId);

    if (lessonId) {
      query = query.eq("lesson_id", lessonId);
    }

    const { data } = await query
      .order("deployed_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!data) {
      return NextResponse.json({ deployed: false });
    }

    return NextResponse.json({
      deployed: true,
      programId: data.program_id,
      network: data.network,
      deployedAt: data.deployed_at,
    });
  } catch {
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
