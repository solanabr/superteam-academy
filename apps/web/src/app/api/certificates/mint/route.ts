import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { PublicKey } from "@solana/web3.js";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getCourseById } from "@/lib/content/queries";
import {
  issueCredential,
  getConnection,
  describeProgramError,
} from "@/lib/solana/academy-program";
import { fetchEnrollment, fetchCourse } from "@/lib/solana/academy-reads";
import { getProgramId } from "@/lib/solana/pda";
import { uploadCertificateMetadata } from "@/lib/solana/arweave";
import { capCredentialName } from "@/lib/solana/credential-metadata";
import { isRateLimited, getClientIp, releaseRateLimit } from "@/lib/rate-limit";
import { isCourseInMaintenance } from "@/lib/content/deployments";
import { isPlatformFrozen } from "@/lib/platform/freeze";
import { platformFrozenResponse } from "@/lib/platform/freeze-http";
import { checkCapstoneCredentialGate } from "@/lib/credentials/capstone-gate";
import { PlatformSpendRefusedError } from "@/lib/platform-spend/spend-cost";
import { logError } from "@/lib/logging";
import {
  credentialMetadataUri,
  onChainSiteUrl,
} from "@/lib/metadata/pinned-uri";
import { ERROR_IDS } from "@/constants/errorIds";

/** The per-(user, course) in-flight lock. */
const MINT_LOCK_NAMESPACE = "certificates:mint:inflight";
/** Longer than an upload plus a mint and its confirmation. */
const MINT_LOCK_WINDOW_MS = 120_000;

/**
 * Manual certificate minting for completed courses.
 * Used when the automatic webhook chain failed (e.g. missing trackCollectionAddress).
 */
export async function POST(request: NextRequest) {
  // Set once this request holds the in-flight lock, so `finally` returns it.
  let lockKey: string | null = null;
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = (await request.json()) as { courseId?: unknown };
    if (typeof body.courseId !== "string" || !body.courseId) {
      return NextResponse.json(
        { error: "courseId is required" },
        { status: 400 }
      );
    }
    const courseId = body.courseId;

    // Global deploy-window freeze (reset wave B2) — platform-wide, checked
    // before any rate-limited/paid work (Arweave upload, platform-funded tx).
    // A clean 503 "try later", not a failed issue_credential tx.
    if (await isPlatformFrozen()) {
      return platformFrozenResponse();
    }

    // WS-2 #453 rail 3 — the affected course is mid close+recreate (the Course
    // PDA is briefly absent, non-atomically). Refuse before doing any
    // rate-limited/paid work (Arweave upload, platform-funded tx) rather than
    // racing that window; retrying shortly after is lossless.
    if (await isCourseInMaintenance(courseId)) {
      return NextResponse.json(
        {
          error:
            "This course is undergoing maintenance. Please try again in a few minutes.",
        },
        { status: 503, headers: { "Retry-After": "60" } }
      );
    }

    // Volume gate (#459). A successful mint is already one-per-enrollment — the
    // on-chain `credential_asset` field makes a second one impossible — so this
    // does not bound credential supply. What it bounds is the FAILED path: each
    // attempt costs an Arweave upload and a platform-funded tx (the backend
    // keypair is `payer`), and every rejection above returns before either, so
    // an unthrottled caller can loop this route for free at the platform's cost.
    // Both limiters fail closed: a store error refuses rather than paying.
    if (
      await isRateLimited("certificates:mint", user.id, {
        maxTokens: 10,
        refillIntervalMs: 3_600_000,
        failClosed: true,
      })
    ) {
      return NextResponse.json(
        { error: "Too many mint attempts. Please try again later." },
        { status: 429, headers: { "Retry-After": "3600" } }
      );
    }

    // Sized like the completions ceiling: a whole cohort finishing a course in
    // one window mints once each, so this must clear a classroom, not a person.
    if (
      await isRateLimited(
        "certificates:mint:ip",
        getClientIp(request.headers),
        { maxTokens: 200, refillIntervalMs: 3_600_000, failClosed: true }
      )
    ) {
      return NextResponse.json(
        { error: "Too many mint attempts from this network." },
        { status: 429, headers: { "Retry-After": "3600" } }
      );
    }

    // One mint at a time per (user, course). Every attempt pays for a
    // metadata upload before the program can refuse a second credential, so
    // concurrent requests would each pay. The lock goes back on every exit; a
    // request killed mid-flight frees it when the window ends.
    if (
      await isRateLimited(MINT_LOCK_NAMESPACE, `${user.id}:${courseId}`, {
        maxTokens: 1,
        refillIntervalMs: MINT_LOCK_WINDOW_MS,
        failClosed: true,
      })
    ) {
      return NextResponse.json(
        {
          error:
            "This certificate is already being minted. Please wait a moment and try again.",
          reason: "mint_in_progress",
        },
        { status: 429, headers: { "Retry-After": "30" } }
      );
    }
    lockKey = `${user.id}:${courseId}`;

    // Get wallet address from profile
    const adminClient = createAdminClient();
    const { data: profile } = await adminClient
      .from("profiles")
      .select("wallet_address, username")
      .eq("id", user.id)
      .single();

    if (!profile?.wallet_address) {
      return NextResponse.json(
        { error: "No wallet linked to your account" },
        { status: 400 }
      );
    }

    // Check if certificate already exists
    const { data: existingCert } = await adminClient
      .from("certificates")
      .select("id")
      .eq("user_id", user.id)
      .eq("course_id", courseId)
      .maybeSingle();

    if (existingCert) {
      return NextResponse.json(
        { error: "Certificate already minted" },
        { status: 409 }
      );
    }

    const connection = getConnection();
    const learnerPk = new PublicKey(profile.wallet_address);

    // Check enrollment exists and course is completed on-chain
    const enrollment = await fetchEnrollment(
      courseId,
      learnerPk,
      connection,
      getProgramId()
    );
    if (!enrollment) {
      return NextResponse.json(
        { error: "No enrollment found for this course" },
        { status: 400 }
      );
    }
    if (!enrollment.completed_at) {
      return NextResponse.json(
        { error: "Course is not finalized on-chain" },
        { status: 400 }
      );
    }
    if (enrollment.credential_asset) {
      return NextResponse.json(
        { error: "Credential already issued on-chain" },
        { status: 409 }
      );
    }

    // LX-E2 (owner decision O-2) — the capstone credential requires a VERIFIED
    // deploy (a `deployed_programs` row for the capstone deploy lesson, written
    // only by the on-chain-verified /api/deploy/save). Non-capstone courses
    // return `not_capstone` and proceed unchanged. This runs AFTER the
    // already-issued short-circuit above, so a pre-gate holder is never
    // re-evaluated (grandfathered). `code` is stable and machine-readable so
    // the client can render a localized "deploy required" state.
    const gate = await checkCapstoneCredentialGate(
      adminClient,
      user.id,
      courseId
    );
    if (gate.status === "deploy_required") {
      return NextResponse.json(
        {
          error:
            "Deploy your capstone program to devnet before minting this credential.",
          code: "capstone_deploy_required",
        },
        { status: 403 }
      );
    }
    if (gate.status === "indeterminate") {
      // Fail-closed on an unreadable deploy state — transient, so "try again"
      // rather than a hard denial, and before any paid work (Arweave, tx).
      return NextResponse.json(
        { error: "Unable to verify your deploy right now. Please try again." },
        { status: 503, headers: { "Retry-After": "30" } }
      );
    }

    // Get course data from the content bundle (for the display name only)
    const sanityCourse = await getCourseById(courseId);
    if (!sanityCourse) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }
    const courseName = sanityCourse.title ?? courseId;

    // Truncate credential name to 32 UTF-8 bytes (on-chain limit)
    const credentialName = capCredentialName(courseName);

    // Fetch the on-chain course — the SOURCE OF TRUTH for both XP and the
    // credential collection. The program enforces
    // `track_collection == course.collection` (CollectionMismatch), so the mint
    // MUST use the on-chain collection, never Sanity's trackCollectionAddress
    // (which can drift out of sync and is what caused CollectionMismatch here).
    const onChainCourse = await fetchCourse(
      courseId,
      connection,
      getProgramId()
    );
    if (!onChainCourse) {
      return NextResponse.json(
        {
          error:
            "Course is not deployed on-chain — ask an admin to sync the course first",
        },
        { status: 400 }
      );
    }

    const trackCollectionPubkey = new PublicKey(onChainCourse.collection);
    if (trackCollectionPubkey.equals(PublicKey.default)) {
      return NextResponse.json(
        {
          error:
            "Course has no on-chain credential collection — ask an admin to sync the course first",
        },
        { status: 400 }
      );
    }

    const totalXp =
      Number(onChainCourse.xp_per_lesson) * onChainCourse.liveLessonCount;

    // Build metadata
    const metadataJson = {
      name: credentialName,
      symbol: "STACAD",
      description: `Certificate of completion for ${courseName} on Superteam Academy.`,
      image: "",
      attributes: [
        { trait_type: "Course", value: courseName },
        {
          trait_type: "Completion Date",
          value: new Date().toISOString().split("T")[0],
        },
        {
          trait_type: "Recipient",
          value: profile.wallet_address,
        },
        { trait_type: "Platform", value: "Superteam Academy" },
        // Course.version rewinds to 1 on a close+recreate (WS-2). Stamping the
        // live on-chain version at mint time lets a credential's provenance
        // survive a later recreate of the same course_id.
        { trait_type: "Course Version", value: onChainCourse.version },
      ],
      properties: { category: "certificate", creators: [] },
      external_url: onChainSiteUrl("/certificates"),
      seller_fee_basis_points: 0,
    };

    // Store metadata in Supabase. Kept as the app-served fallback so
    // /api/certificates/metadata resolves for already-issued credentials and
    // whenever Arweave pinning is unavailable.
    const { data: metadataRow, error: metaError } = await adminClient
      .from("nft_metadata")
      .insert({ data: metadataJson })
      .select("id")
      .single();

    if (metaError || !metadataRow) {
      return NextResponse.json(
        { error: "Failed to store metadata" },
        { status: 500 }
      );
    }

    const appMetadataUri = credentialMetadataUri(metadataRow.id);

    // Pin metadata to Arweave so the on-chain asset URI is permanent and
    // resolves independently of app uptime. Falls back to the app-served URL
    // when ARWEAVE_UPLOADER_SECRET is unset or the upload fails (never blocks
    // minting). uploadCertificateMetadata logs the reason for any fallback.
    const arweaveUri = await uploadCertificateMetadata(metadataJson);
    const metadataUri = arweaveUri ?? appMetadataUri;

    // Count how many certificates this user already has (the current one is not yet inserted)
    const { count: existingCertCount } = await adminClient
      .from("certificates")
      .select("id", { count: "exact", head: true })
      .eq("user_id", user.id);

    let mintSignature: string;
    let mintAddress: PublicKey;
    try {
      const result = await issueCredential(
        courseId,
        learnerPk,
        credentialName,
        metadataUri,
        (existingCertCount ?? 0) + 1,
        totalXp,
        trackCollectionPubkey
      );
      mintSignature = result.signature;
      mintAddress = result.mintAddress;
    } catch (mintErr) {
      // Clean up orphaned metadata row
      await adminClient.from("nft_metadata").delete().eq("id", metadataRow.id);
      // Over the daily credential cap, or a paying wallet is under its floor:
      // nothing was signed, and the learner retries like after a freeze.
      if (mintErr instanceof PlatformSpendRefusedError) {
        return platformFrozenResponse();
      }
      // Surface the real cause: resolve Anchor program codes (e.g.
      // MintingPaused, backend-signer constraint) and detect infra failures
      // (unfunded payer, missing signer) instead of a single opaque message.
      const reason = describeProgramError(mintErr);
      logError({
        errorId: ERROR_IDS.CERTIFICATE_INSERT_FAILED,
        error: mintErr instanceof Error ? mintErr : new Error(String(mintErr)),
        context: {
          handler: "certificates/mint",
          userId: user.id,
          courseId,
          reason,
        },
      });
      return NextResponse.json(
        { error: "On-chain credential minting failed", reason },
        { status: 500 }
      );
    }

    // Record certificate in DB
    await adminClient.from("certificates").upsert(
      {
        user_id: user.id,
        course_id: courseId,
        course_title: courseName,
        mint_address: mintAddress.toBase58(),
        metadata_uri: metadataUri,
        minted_at: new Date().toISOString(),
        tx_signature: mintSignature,
        credential_type: "core",
      },
      { onConflict: "user_id,course_id" }
    );

    // Resolve any pending_onchain_actions for this certificate
    await adminClient
      .from("pending_onchain_actions")
      .update({ resolved_at: new Date().toISOString() })
      .eq("user_id", user.id)
      .eq("action_type", "certificate")
      .eq("reference_id", courseId);

    return NextResponse.json({
      success: true,
      mintAddress: mintAddress.toBase58(),
      txSignature: mintSignature,
    });
  } catch (err) {
    logError({
      errorId: ERROR_IDS.CERTIFICATE_INSERT_FAILED,
      error: err instanceof Error ? err : new Error(String(err)),
      context: { handler: "certificates/mint" },
    });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  } finally {
    if (lockKey) await releaseRateLimit(MINT_LOCK_NAMESPACE, lockKey);
  }
}
