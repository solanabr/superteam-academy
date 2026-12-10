"use client";

import dynamic from "next/dynamic";
import { isLearnerDeployEnabled } from "@/lib/deploy/learner-deploy";
import { DeployPausedNotice } from "@/components/deploy/deploy-paused-notice";
import { LabEnrollNotice } from "@/components/deploy/lab-key-note";
import { BlockSkeleton } from "./block-skeleton";
import type { BlockRenderProps } from "./types";

const DeployPanel = dynamic(
  () =>
    import("@/components/deploy/deploy-panel").then((mod) => ({
      default: mod.DeployPanel,
    })),
  { ssr: false, loading: () => <BlockSkeleton height="20rem" /> }
);

export function DeployedProgramCardBlock({ ctx }: BlockRenderProps) {
  // Off unless the lab is on. The block is never required, so the lesson
  // still completes through its other blocks.
  if (!isLearnerDeployEnabled()) return <DeployPausedNotice variant="deploy" />;
  // The lab is for learners enrolled in the course. The panel is not mounted
  // for anyone else, so no lab key is made for them.
  if (!ctx.isEnrolled) return <LabEnrollNotice />;
  // A lesson with its own program explorer block already has a call panel.
  const hasProgramExplorer = ctx.lesson.blocks.some(
    (block) => block._type === "program-explorer"
  );
  return (
    <DeployPanel
      buildUuid={ctx.buildUuid ?? ""}
      lessonId={ctx.lesson._id}
      courseSlug={ctx.courseSlug}
      courseId={ctx.courseId}
      programKeypairSecret={ctx.programKeypairSecret ?? undefined}
      programIdl={ctx.programIdl ?? null}
      callPanel={!hasProgramExplorer}
      xpReward={ctx.xpReward}
      isCompleted={ctx.isCompleted}
      canSubmit={ctx.canSubmit}
      onBuildExpired={ctx.resetBuild}
    />
  );
}
