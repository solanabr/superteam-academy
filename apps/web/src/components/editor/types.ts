import type { ReactNode, Ref } from "react";
import type { TestCase, BuildType } from "@superteam-lms/types";
import type { editor } from "monaco-editor";
import type { BuildServiceFailure } from "@/lib/build-server/failure";
import type { EditorMarker } from "@/lib/challenge/diagnostic-position";
import type { ProgramIdl } from "@/lib/deploy/program-idl";
import type { FormatStatus } from "@/lib/editor/format-code";

export type EditorLanguage = "typescript" | "rust" | "json";

export interface EditorState {
  code: string;
  language: EditorLanguage;
  lessonId: string;
  isDirty: boolean;
}

export interface TestResult {
  testCase: TestCase;
  passed: boolean;
  actualOutput: string;
  error?: string;
}

export type { EditorMarker };

export interface ExecutionResult {
  success: boolean;
  output: string;
  error?: string;
  testResults?: TestResult[];
  /**
   * The build's errors and warnings that have a place in the editor, errors
   * first. Absent when the build gave none.
   */
  markers?: EditorMarker[];
  /**
   * The localized sentence a failed build shows in place of an error in the
   * hidden verification file. Absent when the build's first error is in the
   * learner's own code.
   */
  harnessNotice?: string;
  buildUuid?: string | null;
  /** Pre-generated program keypair secret for deploy (declare_id injection). */
  programKeypairSecret?: number[];
  /** The built program's IDL, when the build server gave one. */
  programIdl?: ProgramIdl;
}

export interface ChallengeState {
  status: "idle" | "running" | "success" | "error";
  executionResult: ExecutionResult | null;
}

export interface CodeEditorProps {
  lessonId: string;
  /** Whose drafts this editor opens and saves; null or absent when signed out. */
  userId?: string | null;
  initialCode: string;
  language: EditorLanguage;
  onChange?: (code: string) => void;
  readOnly?: boolean;
  /**
   * False in a course preview: the editor opens no draft and saves none.
   * Defaults to true.
   */
  keepDraft?: boolean;
  /**
   * Separates this editor's autosave from the lesson's other editors. Set only
   * when a lesson has several code blocks.
   */
  storageScope?: string;
  className?: string;
}

/** Where a code block sits in a lesson that has several of them. */
export interface CodePart {
  /** 1-based position among the lesson's code blocks. */
  number: number;
  total: number;
  /** Numbers of the OTHER parts, for the jump buttons. */
  otherParts: number[];
  /** Other parts with no submitted code yet. Completion waits on these. */
  pendingParts: number[];
  /** This part's submitted code is being held for the completion POST. */
  submitted: boolean;
  /** The learner changed code they had already submitted. */
  onSubmittedCodeEdited: () => void;
  onJumpToPart: (number: number) => void;
}

export interface OutputPanelProps {
  executionResult: ExecutionResult | null;
  isRunning: boolean;
  onClear: () => void;
  /** Authored test-case spec, shown in the "Examples" tab before any run (#770).
   * Distinct from `executionResult.testResults`, which is per-run outcomes. */
  tests?: TestCase[];
  /** The last build ended without a verdict; shown as a notice, not a result. */
  serviceFailure?: BuildServiceFailure | null;
  /** The notice's "Try again". */
  onRetryBuild?: () => void;
  /** Opens sign-in. Offered in place of a retry when the session expired. */
  onSignIn?: () => void;
  /** What the Output tab says while a run is in flight. Defaults to "Run Code...". */
  runningLabel?: string;
  /** A compiler error in the Output tab's list was clicked. */
  onSelectMarker?: (marker: EditorMarker) => void;
  /**
   * "Explain this error" was clicked. The button shows with a run result only
   * when this is set: the caller sets it for a failed build whose error the AI
   * Partner can be told about.
   */
  onExplainError?: () => void;
  /** Shows the button disabled: no AI Partner action can start now. */
  explainErrorDisabled?: boolean;
  className?: string;
}

export interface ChallengeRunnerProps {
  /** The code to run, read when Run is clicked. The editor is ahead of any
   * copy React rendered, so this is not a prop value. */
  getCode: () => string;
  tests: TestCase[];
  language: EditorLanguage;
  buildType?: BuildType;
  isDeployable?: boolean;
  /** Starter source. Buildable runs splice its verification harness back on so
   * the in-editor verdict matches the server's (see lib/challenge/harness.ts). */
  starter?: string;
  onResult: (result: ExecutionResult) => void;
  /** A run was started. */
  onRunStart?: () => void;
  /** A run ended, on every path: a result, no verdict, or a thrown error. */
  onRunEnd?: () => void;
  /**
   * The build service gave no verdict for a reason that isn't the learner's
   * code. Called INSTEAD of `onResult`: there is no run result to show, and
   * the tests were not run.
   */
  onServiceFailure?: (kind: BuildServiceFailure) => void;
  /**
   * Goes up by one on each Reset. A run that a Reset overtook ends with no
   * result: it is about code that is no longer in the editor. A Reset also
   * withdraws Submit.
   */
  resetCount?: number;
  onSubmit: () => void;
  isComplete: boolean;
  /** A submission is in flight — hides Submit without claiming completion. */
  isJudging?: boolean;
  /** A course preview: the code in the editor is never run, built or submitted. */
  readOnly?: boolean;
  xpReward: number;
  /** Ref to the Run/Build button, so the AI Partner's attempt-gate nudge
   * (#865) can shift focus to it. */
  runButtonRef?: Ref<HTMLButtonElement>;
  className?: string;
}

export interface ChallengeInterfaceProps {
  lessonId: string;
  /** The signed-in learner, whose drafts the editor opens; null when signed out. */
  userId?: string | null;
  /** The code block this editor belongs to; travels on the submission events. */
  blockKey?: string;
  /** Absent in a lesson with one code block. */
  codePart?: CodePart;
  /** Content id of the parent course — analytics only (challenge lifecycle events). */
  courseId?: string;
  /** Sanity slug of the parent course — threaded to the AI Partner route. */
  courseSlug: string;
  /** Sanity slug of this lesson — threaded to the AI Partner route. */
  lessonSlug: string;
  /** Task-brief content rendered in the right rail's top panel (lg+) / first in reading order (below lg). */
  taskSlot?: ReactNode;
  /** Rendered under the AI pane in the reading column (#942). */
  sectionsSlot?: ReactNode;
  initialCode: string;
  language: EditorLanguage;
  buildType?: BuildType;
  isDeployable?: boolean;
  tests: TestCase[];
  hints: string[];
  /**
   * Reference solution source, already in the client payload. Empty/undefined
   * when the challenge ships none. Gated behind the LX-C6 soft-gate — never
   * auto-shown, revealed only on a deliberate, confirmed click.
   */
  solution?: string;
  xpReward: number;
  earnedXp?: number | null;
  isAlreadyCompleted?: boolean;
  isEnrolled?: boolean;
  onEnroll?: () => void;
  onComplete?: () => void;
  /**
   * Keep the AI Partner pane hidden regardless of scroll reveal (LX-C1/F18):
   * true while a quiz block in this lesson is unanswered, so the retrieval
   * close cannot be delegated to the tutor. One action stays: "Explain this
   * error" on a failed build, which shows its answer and no question box.
   */
  aiSuppressed?: boolean;
  /** A course preview: the code in the editor is never run, built or submitted. */
  readOnly?: boolean;
  /**
   * THE graded capstone (#867). Derived from `lib/credentials/capstone-identity`
   * — the same constant that gates the credential — never a lesson id compared
   * inline. The AI Partner is not merely hidden here: the pane's slot renders a
   * short AI-free explanation, because this state is permanent and deliberate
   * and the learner deserves the reason. Enforcement is server-side
   * (`/api/ai/partner` refuses with `capstone_ai_off`); this is the honest UI.
   */
  capstoneAiOff?: boolean;
  className?: string;
}

export interface CodeEditorHandle {
  getEditor: () => editor.IStandaloneCodeEditor | null;
  /** Replaces the buffer with code from outside the editor. Clears undo. */
  replaceCode: (code: string) => void;
  /**
   * Reformats the buffer with Prettier (see `lib/editor/format-code` for why
   * not Monaco's built-in formatter). The status is deliberately reported
   * rather than swallowed, so the caller can tell the learner WHY nothing
   * changed instead of leaving the button looking broken.
   */
  format: () => Promise<FormatStatus>;
  /**
   * Shows compiler errors and warnings in the editor, in place of any shown
   * before. The first edit after this clears all of them, so a marker never
   * points at text that has moved.
   */
  setMarkers: (markers: EditorMarker[]) => void;
  clearMarkers: () => void;
  /** Moves the cursor to a 1-based position, scrolls to it and takes focus. */
  goTo: (line: number, column: number) => void;
}
