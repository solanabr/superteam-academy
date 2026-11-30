"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { blockingImmutableDiffs, type DiffEntry } from "@/lib/admin/sync-diff";
import type { CourseStatus } from "@/app/[locale]/admin/admin-status-types";
import { StatusBadge, ContentDriftBadge } from "./status-badge";
import { SyncDiffView } from "./sync-diff-view";
import { RecreateCourseFlow } from "./recreate-course-flow";
import { DeployChangePreview } from "./deploy-change-preview";
import { AdminTableShell } from "./admin-table-shell";
import { AdminButton } from "./admin-button";
import { AdminBadge } from "./admin-badge";
import { AdminDisclosure } from "./admin-disclosure";

interface CourseSyncTableProps {
  courses: CourseStatus[];
  onRefresh: () => void;
}

/** What a successful sync answer says beyond `ok`. */
interface SyncAnswer {
  action?: string;
  warning?: string;
}

/**
 * A lesson-count decrease among the blocking diffs. Removed lessons reach the
 * chain through Commit content hash (its mask retires their slots); a recreate
 * keeps the live lesson count, so it never fixes this field.
 */
function lessonCountDecrease(
  diffs: readonly DiffEntry[]
): { from: number; to: number } | null {
  const d = diffs.find((x) => x.field === "lessonCount");
  if (
    !d ||
    typeof d.onChainValue !== "number" ||
    typeof d.contentValue !== "number" ||
    d.contentValue >= d.onChainValue
  )
    return null;
  return { from: d.onChainValue, to: d.contentValue };
}

/**
 * Deploy/redeploy candidates: not draft, complete, no blocking immutable
 * mismatch. Legacy track diffs (on-chain 0) don't block.
 */
function syncableCourses(courses: CourseStatus[]): CourseStatus[] {
  return courses.filter(
    (c) =>
      !c.isDraft &&
      c.missingFields.length === 0 &&
      blockingImmutableDiffs(c.differences, c.legacyTrackOnly === true)
        .length === 0
  );
}

export function CourseSyncTable({ courses, onRefresh }: CourseSyncTableProps) {
  const t = useTranslations("admin.deployScreen");
  const [syncing, setSyncing] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // What a successful sync did beyond refreshing the table: a no-op says so,
  // and a warning (the credential collection could not be created or bound)
  // stays on screen. The table refresh alone shows neither.
  const [synced, setSynced] = useState<string[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  // Course whose deploy/redeploy is pending confirmation in the change preview
  // (SP3-C Task 2: per-row deploy opens the preview instead of firing).
  const [previewCourse, setPreviewCourse] = useState<CourseStatus | null>(null);

  // Route errors carry cleanly-worded refusals (e.g. the #402 denylist / #400
  // on-curve messages, pubkey included) — surface them verbatim under a
  // localized label instead of raw, with a localized fallback when the route
  // gave no message.
  function actionError(message: string | undefined, fallbackKey: string): void {
    setError(
      message ? t("errors.action", { message }) : t(`errors.${fallbackKey}`)
    );
  }

  function clearMessages(): void {
    setError(null);
    setSynced([]);
    setWarnings([]);
  }

  // Records what a successful sync answer says for one course.
  async function noteAnswer(res: Response, title: string): Promise<void> {
    const data = (await res.json().catch(() => ({}))) as SyncAnswer;
    if (data.action === "noop")
      setSynced((list) => [...list, t("notices.alreadySynced", { title })]);
    const warning = data.warning;
    if (warning)
      setWarnings((list) => [
        ...list,
        t("notices.warning", { title, message: warning }),
      ]);
  }

  async function handleSync(courseId: string) {
    setSyncing(courseId);
    clearMessages();
    const title =
      courses.find((c) => c.contentId === courseId)?.title ?? courseId;
    try {
      const res = await fetch("/api/admin/courses/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ courseId }),
      });
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        actionError(data.error, "sync");
      } else {
        await noteAnswer(res, title);
        onRefresh();
      }
    } catch (e) {
      actionError(e instanceof Error ? e.message : undefined, "sync");
    } finally {
      setSyncing(null);
    }
  }

  // §11.0: write the on-chain content commitment (content_tx_id) so a
  // `content_stale` course goes current. Posts `commitContent` alone — the route
  // derives the active_lessons mask from the committed slots.lock.json. Separate
  // from the field-sync/redeploy above, which never moves the commitment.
  async function handleCommitContent(courseId: string) {
    setSyncing(courseId);
    setError(null);
    try {
      const res = await fetch("/api/admin/courses/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ courseId, commitContent: true }),
      });
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        actionError(data.error, "commitContent");
      } else {
        onRefresh();
      }
    } catch (e) {
      actionError(e instanceof Error ? e.message : undefined, "commitContent");
    } finally {
      setSyncing(null);
    }
  }

  async function handleDeactivate(courseId: string) {
    if (!confirm(t("deactivateConfirm"))) return;
    setSyncing(courseId);
    setError(null);
    try {
      const res = await fetch("/api/admin/courses/deactivate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ courseId }),
      });
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        actionError(data.error, "deactivate");
      } else {
        onRefresh();
      }
    } catch (e) {
      actionError(e instanceof Error ? e.message : undefined, "deactivate");
    } finally {
      setSyncing(null);
    }
  }

  async function handleReactivate(courseId: string) {
    setSyncing(courseId);
    setError(null);
    try {
      const res = await fetch("/api/admin/courses/reactivate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ courseId }),
      });
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        actionError(data.error, "reactivate");
      } else {
        onRefresh();
      }
    } catch (e) {
      actionError(e instanceof Error ? e.message : undefined, "reactivate");
    } finally {
      setSyncing(null);
    }
  }

  async function handleSyncAll() {
    const syncable = syncableCourses(courses);
    // One-line bulk confirm ("Sync N courses — M field changes"), not N modals.
    const changes = syncable.reduce(
      (n, c) => n + c.differences.filter((d) => d.updateable).length,
      0
    );
    if (!confirm(t("syncAllConfirm", { count: syncable.length, changes }))) {
      return;
    }
    setSyncingAll(true);
    clearMessages();
    for (const course of syncable) {
      setSyncing(course.contentId);
      try {
        const res = await fetch("/api/admin/courses/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ courseId: course.contentId }),
        });
        if (!res.ok) {
          const data = (await res.json()) as { error?: string };
          setError(
            data.error
              ? t("errors.action", { message: data.error })
              : t("errors.syncFor", { title: course.title })
          );
          onRefresh();
          break;
        }
        await noteAnswer(res, course.title);
      } catch (e) {
        setError(
          e instanceof Error
            ? t("errors.action", { message: e.message })
            : t("errors.syncFor", { title: course.title })
        );
        onRefresh();
        break;
      }
    }
    setSyncing(null);
    setSyncingAll(false);
    onRefresh();
  }

  const syncableCount = syncableCourses(courses).length;

  return (
    <div>
      {/* Transient action errors get the neutral `streak` treatment, not
          `danger` — `danger` is reserved for the blocking immutable mismatch and
          the destructive recreate. */}
      {error && (
        <div
          role="alert"
          className="mb-3 rounded-md border border-streak bg-streak-light p-3 text-sm text-streak"
        >
          {error}
        </div>
      )}
      {warnings.length > 0 && (
        <div
          role="alert"
          className="mb-3 space-y-1 rounded-md border border-streak bg-streak-light p-3 text-sm text-streak"
        >
          {warnings.map((w) => (
            <p key={w}>{w}</p>
          ))}
        </div>
      )}
      {synced.length > 0 && (
        <div
          role="status"
          className="mb-3 space-y-1 rounded-md border border-border bg-subtle p-3 text-sm text-text-2"
        >
          {synced.map((m) => (
            <p key={m}>{m}</p>
          ))}
        </div>
      )}
      {syncableCount > 0 && (
        <div className="mb-3 flex justify-end">
          <AdminButton
            variant="neutral"
            onClick={() => void handleSyncAll()}
            disabled={syncingAll}
          >
            {syncingAll
              ? t("actions.syncAllBusy")
              : t("actions.syncAll", { count: syncableCount })}
          </AdminButton>
        </div>
      )}
      <AdminTableShell
        columns={[
          { key: "course", label: t("table.course"), headClassName: "pr-4" },
          // Below `sm` the Lessons and XP columns give their width to the
          // action column, so Sync is reachable without a sideways scroll.
          {
            key: "lessons",
            label: t("table.lessons"),
            align: "center",
            headClassName: "hidden pr-4 sm:table-cell",
          },
          {
            key: "xpPerLesson",
            label: t("table.xpPerLesson"),
            align: "center",
            headClassName: "hidden pr-4 sm:table-cell",
          },
          { key: "status", label: t("table.status"), headClassName: "pr-4" },
          {
            key: "action",
            label: t("table.action"),
            align: "right",
            headClassName: "sm:w-44",
          },
        ]}
      >
        {courses.map((course) => {
          const isSyncing = syncing === course.contentId;
          const immutableDiffs = blockingImmutableDiffs(
            course.differences,
            course.legacyTrackOnly === true
          );
          const hasImmutableMismatch = immutableDiffs.length > 0;
          const lostLessons = lessonCountDecrease(immutableDiffs);
          // The sync route accepts a content commit when lessonCount is the
          // only blocking field, and refuses it when any other field blocks.
          const otherBlocking = immutableDiffs
            .filter((d) => d.field !== "lessonCount")
            .map((d) => d.field);
          const legacyTrack = course.legacyTrackOnly === true;
          const canSync =
            !course.isDraft &&
            course.missingFields.length === 0 &&
            !hasImmutableMismatch;
          const actionLabel =
            course.onChainStatus === "not_deployed"
              ? t("actions.deploy")
              : t("actions.sync");

          return (
            <tr
              key={course.contentId}
              className="transition-colors hover:bg-subtle"
            >
              {/* align-top keeps every cell's eyeline steady when a tall
                  mismatch/diff row expands the Course cell. */}
              <td className="py-3 pr-4 align-top">
                <div className="font-medium text-text">{course.title}</div>
                <div className="mt-0.5 break-all font-mono text-xs text-text-3">
                  {course.slug}
                </div>
                {course.missingFields.length > 0 && (
                  <div className="mt-1 text-xs text-streak">
                    {t("missingFields", {
                      fields: course.missingFields.join(", "),
                    })}
                  </div>
                )}
                {course.differences.length > 0 && (
                  <SyncDiffView
                    differences={course.differences}
                    title={course.title}
                  />
                )}
                {legacyTrack && (
                  <p className="mt-2 rounded-md border border-streak bg-streak-light px-2.5 py-1.5 text-xs text-streak">
                    {t("legacyTrackNote")}
                  </p>
                )}
                {hasImmutableMismatch && (
                  // Collapse the row-exploding recreate card to a one-line danger
                  // pill; the disclosure reveals the SAME `RecreateCourseFlow`
                  // card unchanged (its preflight/execute/refusal logic is
                  // frozen — this is pure presentation).
                  <AdminDisclosure
                    triggerClassName="mt-2 rounded-full border border-danger bg-danger-light px-2.5 py-1 text-xs font-semibold text-danger"
                    summary={t("recreate.summaryPill", {
                      count: immutableDiffs.length,
                    })}
                  >
                    <RecreateCourseFlow
                      courseId={course.contentId}
                      courseTitle={course.title}
                      immutableDiffs={immutableDiffs}
                      onRecreated={onRefresh}
                    />
                  </AdminDisclosure>
                )}
                {lostLessons &&
                  (otherBlocking.length === 0 ? (
                    <p className="mt-2 text-xs text-streak">
                      {t("recreate.lessonCountViaCommit", lostLessons)}
                    </p>
                  ) : (
                    <p className="mt-2 text-xs text-danger">
                      {t("recreate.lessonCountAfterRecreate", {
                        ...lostLessons,
                        fields: otherBlocking.join(", "),
                      })}
                    </p>
                  ))}
              </td>
              <td className="hidden py-3 pr-4 text-center align-top text-text sm:table-cell">
                {course.lessonCount === 0 ? (
                  <span className="text-streak">—</span>
                ) : (
                  course.lessonCount
                )}
              </td>
              <td className="hidden py-3 pr-4 text-center align-top text-text sm:table-cell">
                {course.contentXpPerLesson ?? "—"}
              </td>
              <td className="py-3 pr-4 align-top">
                {/* min-w reserves the badge column so wrapping there never
                    ripples the Course/Action columns' widths. */}
                <div className="flex flex-wrap items-center gap-1.5 sm:min-w-[7.5rem]">
                  <StatusBadge status={course.onChainStatus} />
                  <ContentDriftBadge
                    onChainStatus={course.onChainStatus}
                    contentDrift={course.contentDrift}
                  />
                  {course.onChainStatus === "synced" &&
                    course.isActive === false && (
                      <AdminBadge tone="danger">{t("deactivated")}</AdminBadge>
                    )}
                </div>
              </td>
              <td className="py-3 text-right align-top">
                <div className="flex flex-col items-end gap-2 sm:flex-row sm:justify-end">
                  {canSync && (
                    <AdminButton
                      variant="primary"
                      onClick={() => setPreviewCourse(course)}
                      disabled={isSyncing}
                    >
                      {isSyncing ? t("actions.working") : actionLabel}
                    </AdminButton>
                  )}
                  {/* On-chain content commitment (content_tx_id) is written by a
                      dedicated action, never by the field deploy/redeploy above
                      (which posts `{ courseId }` alone). Shown only while the
                      course is deployed-but-stale. */}
                  {course.chainDrift === "content_stale" &&
                    otherBlocking.length === 0 && (
                      <AdminButton
                        variant="neutral"
                        onClick={() =>
                          void handleCommitContent(course.contentId)
                        }
                        disabled={isSyncing}
                      >
                        {isSyncing
                          ? t("actions.working")
                          : t("actions.commitContent")}
                      </AdminButton>
                    )}
                  {course.onChainStatus === "synced" &&
                    (course.isActive === false ? (
                      <AdminButton
                        variant="neutral"
                        onClick={() => void handleReactivate(course.contentId)}
                        disabled={isSyncing}
                      >
                        {isSyncing
                          ? t("actions.working")
                          : t("actions.reactivate")}
                      </AdminButton>
                    ) : (
                      <AdminButton
                        variant="neutral"
                        onClick={() => void handleDeactivate(course.contentId)}
                        disabled={isSyncing}
                      >
                        {isSyncing
                          ? t("actions.working")
                          : t("actions.deactivate")}
                      </AdminButton>
                    ))}
                </div>
              </td>
            </tr>
          );
        })}
      </AdminTableShell>
      {previewCourse && (
        <DeployChangePreview
          course={previewCourse}
          onConfirm={() => {
            const id = previewCourse.contentId;
            setPreviewCourse(null);
            void handleSync(id);
          }}
          onCancel={() => setPreviewCourse(null)}
        />
      )}
    </div>
  );
}
