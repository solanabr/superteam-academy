import type { JSX, ReactNode } from "react";
import type { Lesson, LessonBlock } from "@superteam-lms/types";
import type { VideoEmbedMap } from "@/lib/video/types";
import type { ProgramIdl } from "@/lib/deploy/program-idl";
import type { CodePart } from "@/components/editor/types";

/**
 * Shared context every block renderer receives. Interactive blocks contribute a
 * proof via `setProof(block.key, proof)`; the "complete" action submits the
 * collected proofs to the inverted completion gate (spec §7.2). Block results
 * are transient — never persisted.
 */
export interface BlockContext {
  lesson: Lesson;
  courseSlug: string;
  courseId: string;
  locale: string;
  isEnrolled: boolean;
  isCompleted: boolean;
  /**
   * 1-based position of this lesson in the course's flattened module→lesson
   * order — the SAME order `getCourseLessons` returns and prev/next navigates,
   * never a second numbering source. `null` when the lesson is not in that list
   * (e.g. the teacher preview). Rendered as the "2. " prefix on the prose h1.
   */
  lessonNumber: number | null;
  xpReward: number;
  earnedXp: number | null;
  onEnroll: () => void;
  /** Record a per-block proof keyed by the block `key`. */
  setProof: (blockKey: string, proof: unknown) => void;
  /**
   * Report whether a quiz block is "answered" (every question checked at least
   * once). Drives AI-partner suppression in mixed code+quiz lessons: retrieval
   * stays AI-free until the learner has attempted it (F18, #564).
   */
  setQuizAnswered: (blockKey: string, answered: boolean) => void;
  /**
   * Report whether this block's REQUIRED work is done (quiz: every answer
   * correct; reflection: submission sealed). Drives the client-side completion
   * gate — Mark Complete stays disabled until every gateable block reports
   * done (owner 2026-08-02). The server's inverted gate still re-grades.
   */
  setBlockDone: (blockKey: string, done: boolean) => void;
  /**
   * True while any quiz block in this lesson is still unanswered — the code
   * block threads it to ChallengeInterface, which keeps the AI Partner hidden.
   */
  aiSuppressed: boolean;
  /**
   * True on THE graded capstone lesson (#867) — derived from
   * `lib/credentials/capstone-identity`, the same constant the credential gate
   * uses. Unlike `aiSuppressed` this is permanent and explained: the code block
   * threads it to ChallengeInterface, which renders the AI-free rationale where
   * the AI Partner would sit. The server refuses independently
   * (`/api/ai/partner`) — this is presentation, not the enforcement.
   */
  capstoneAiOff: boolean;
  /** Latest successful build (for deployable code + the deployed-program card). */
  buildUuid: string | null;
  programKeypairSecret: number[] | null;
  /** The latest build's IDL, when the build server gave one. */
  programIdl?: ProgramIdl | null;
  /** Clear the current build (deploy panel `onBuildExpired`). */
  resetBuild: () => void;
  /**
   * Every gateable block in this lesson reports done, so a submit will not be
   * refused by the server for a block the learner has not reached yet. Read by
   * any block that offers its own Submit (the deploy success card) so the two
   * submit buttons agree with the Mark Complete gate.
   */
  canSubmit: boolean;
  /**
   * Challenge lessons only: the non-code "instructions" blocks (prose, etc.),
   * pre-rendered by `lesson-client` and threaded into the code block so the
   * description renders inside the IDE's side rail alongside the test cases,
   * rather than stacked full-width above a squeezed editor.
   */
  instructionsSlot?: ReactNode;
  /** Disclosure sections (Topics/Hints/Discussion) rendered BELOW the AI pane (#942). */
  sectionsSlot?: ReactNode;
  /** Set on each code block of a lesson that has several. */
  codePart?: CodePart;
  /** The signed-in learner, or null. A code editor opens this user's drafts. */
  userId?: string | null;
  /** Sign-in is still resolving, so a code editor can't know whose drafts to open. */
  authPending?: boolean;
  /** A course preview: a code block never runs, builds or submits its code. */
  readOnly?: boolean;
  /**
   * Server-side YouTube embeddability verdicts, keyed by video block key
   * (`lib/video/embeddability`). A key whose verdict is `embeddable: false`
   * renders the watch-on-YouTube card instead of a dead player. Optional and
   * absent-means-embeddable: the teacher preview does not probe, and a YouTube
   * outage degrades to rendering the player exactly as before.
   */
  videoEmbeds?: VideoEmbedMap;
}

export interface BlockRenderProps {
  block: LessonBlock;
  ctx: BlockContext;
}

/**
 * A block renderer. A missing renderer is a COMPILE error via
 * `satisfies Record<BlockType, Renderer>` (the render-side mirror of the grader
 * map). Dispatch is by `block._type`, so each renderer narrows its own variant.
 */
export type Renderer = (props: BlockRenderProps) => JSX.Element | null;
