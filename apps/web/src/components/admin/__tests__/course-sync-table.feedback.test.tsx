// @vitest-environment jsdom
// Follow-ups from the #1332 and #1350 walks: a Sync that changes nothing, or
// that succeeds with a warning, says so; a recreate-required row offers no
// Commit content hash; a lesson-count decrease says why it needs a recreate.
import type { ReactElement } from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { CourseStatus } from "@/app/[locale]/admin/admin-status-types";
import messages from "@/messages/en.json";
import { CourseSyncTable } from "../course-sync-table";

function renderWithIntl(ui: ReactElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      {ui}
    </NextIntlClientProvider>
  );
}

const course: CourseStatus = {
  contentId: "course-rust",
  slug: "rust",
  title: "Rust",
  isDraft: false,
  lessonCount: 3,
  contentXpPerLesson: 50,
  missingFields: [],
  onChainStatus: "synced",
  coursePda: "Pda111",
  differences: [],
  contentDrift: "up_to_date",
  chainDrift: "content_current",
};

const WARNING =
  "Collection created but on-chain binding failed: timeout. Re-sync to retry.";

function answer(body: unknown) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => body,
  } as Response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function syncThroughPreview() {
  fireEvent.click(screen.getByRole("button", { name: "Sync" }));
  fireEvent.click(screen.getByRole("button", { name: "Redeploy" }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CourseSyncTable — what a successful Sync did", () => {
  it("a Sync that changes nothing says the course is already synced", async () => {
    answer({ action: "noop", message: "Already synced" });
    const onRefresh = vi.fn();
    renderWithIntl(
      <CourseSyncTable courses={[course]} onRefresh={onRefresh} />
    );

    await syncThroughPreview();

    expect(
      await screen.findByText(
        "Rust is already synced. Nothing changed on-chain."
      )
    ).toBeTruthy();
    expect(onRefresh).toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a Sync that succeeds with a warning shows the warning", async () => {
    answer({
      action: "updated",
      fieldsUpdated: ["xpPerLesson"],
      warning: WARNING,
    });
    const onRefresh = vi.fn();
    renderWithIntl(
      <CourseSyncTable courses={[course]} onRefresh={onRefresh} />
    );

    await syncThroughPreview();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(`Rust: ${WARNING}`);
    expect(onRefresh).toHaveBeenCalled();
  });

  it("a no-op Sync with a warning shows both", async () => {
    answer({ action: "noop", message: "Already synced", warning: WARNING });
    renderWithIntl(<CourseSyncTable courses={[course]} onRefresh={vi.fn()} />);

    await syncThroughPreview();

    expect(
      await screen.findByText(
        "Rust is already synced. Nothing changed on-chain."
      )
    ).toBeTruthy();
    expect((await screen.findByRole("alert")).textContent).toContain(WARNING);
  });

  it("a plain successful Sync shows no notice", async () => {
    answer({ action: "updated", fieldsUpdated: ["xpPerLesson"] });
    const onRefresh = vi.fn();
    renderWithIntl(
      <CourseSyncTable courses={[course]} onRefresh={onRefresh} />
    );

    await syncThroughPreview();

    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/already synced/)).toBeNull();
  });

  it("Sync All keeps each course's warning", async () => {
    const other: CourseStatus = {
      ...course,
      contentId: "course-anchor",
      slug: "anchor",
      title: "Anchor",
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ action: "updated", warning: WARNING }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ action: "noop", message: "Already synced" }),
      } as Response);
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("confirm", () => true);
    renderWithIntl(
      <CourseSyncTable courses={[course, other]} onRefresh={vi.fn()} />
    );

    fireEvent.click(screen.getByRole("button", { name: "Sync All (2)" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect((await screen.findByRole("alert")).textContent).toContain(
      `Rust: ${WARNING}`
    );
  });
});

describe("CourseSyncTable — recreate-required rows", () => {
  const lostLessons: CourseStatus = {
    ...course,
    onChainStatus: "out_of_sync",
    chainDrift: "content_stale",
    differences: [
      { field: "trackId", contentValue: 2, onChainValue: 0, updateable: false },
      {
        field: "trackLevel",
        contentValue: 1,
        onChainValue: 0,
        updateable: false,
      },
      {
        field: "lessonCount",
        contentValue: 10,
        onChainValue: 12,
        updateable: false,
      },
    ],
    legacyTrackOnly: false,
  };

  it("offers no Commit content hash while another field needs a recreate", () => {
    vi.stubGlobal("fetch", vi.fn());
    renderWithIntl(
      <CourseSyncTable courses={[lostLessons]} onRefresh={vi.fn()} />
    );
    expect(
      screen.queryByRole("button", { name: "Commit content hash" })
    ).toBeNull();
  });

  it("a devnet track-0 course that lost lessons: the track fields need the recreate, the lessons the commit after it", () => {
    vi.stubGlobal("fetch", vi.fn());
    renderWithIntl(
      <CourseSyncTable courses={[lostLessons]} onRefresh={vi.fn()} />
    );
    expect(
      screen.getByText(
        'Lessons 12 → 10: "Commit content hash" is refused while trackId, trackLevel also differ. Recreate the course for those fields first; the removed lessons then reach the chain through "Commit content hash".'
      )
    ).toBeTruthy();
  });

  // The sync route accepts a content commit when lessonCount is the only
  // blocking field, and Recreate's preflight refuses that case.
  it("a lesson-count decrease alone keeps Commit content hash and points to it", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({}),
    } as Response);
    vi.stubGlobal("fetch", fetchMock);
    const onlyLessons: CourseStatus = {
      ...lostLessons,
      differences: [
        {
          field: "lessonCount",
          contentValue: 10,
          onChainValue: 12,
          updateable: false,
        },
      ],
    };
    renderWithIntl(
      <CourseSyncTable courses={[onlyLessons]} onRefresh={vi.fn()} />
    );

    expect(
      screen.getByText(
        'Lessons 12 → 10: removed lessons reach the chain through "Commit content hash" on this row. A recreate keeps the lesson count, so it does not fix this.'
      )
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Commit content hash" })
    );
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/courses/sync",
        expect.objectContaining({
          body: JSON.stringify({
            courseId: "course-rust",
            commitContent: true,
          }),
        })
      )
    );
  });

  it("a lesson-count increase gives no recreate reason", () => {
    vi.stubGlobal("fetch", vi.fn());
    const grew: CourseStatus = {
      ...lostLessons,
      differences: [
        {
          field: "creator",
          contentValue: "A",
          onChainValue: "B",
          updateable: false,
        },
        {
          field: "lessonCount",
          contentValue: 14,
          onChainValue: 12,
          updateable: true,
        },
      ],
    };
    renderWithIntl(<CourseSyncTable courses={[grew]} onRefresh={vi.fn()} />);
    expect(screen.queryByText(/^Lessons 12 →/)).toBeNull();
  });
});
