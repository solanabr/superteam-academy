// @vitest-environment jsdom
// A sync refreshes the status. The refresh must not unmount the table, or what
// the sync said (already synced, a warning) disappears with it.
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type {
  AdminStatus,
  CourseStatus,
} from "@/app/[locale]/admin/admin-status-types";
import messages from "@/messages/en.json";
import { DeployClient } from "../deploy-client";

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

const status = {
  program: {
    network: "devnet",
    deployed: true,
    programId: "Prog111",
    configPda: null,
    minterRegistered: true,
    authorityMatch: { matches: true },
  },
  courses: [course],
  achievements: [],
} as unknown as AdminStatus;

const NOTICE = "Rust is already synced. Nothing changed on-chain.";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const ok = (body: unknown) =>
  ({ ok: true, status: 200, json: async () => body }) as Response;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("DeployClient — a refresh after a sync", () => {
  it("keeps the table and the sync's notice on screen while the status reloads, and after", async () => {
    const reload = deferred<Response>();
    let statusCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/admin/status") {
          statusCalls += 1;
          return statusCalls === 1 ? ok(status) : reload.promise;
        }
        if (url === "/api/admin/courses/sync")
          return ok({ action: "noop", message: "Already synced" });
        throw new Error(`unexpected fetch ${url}`);
      })
    );

    render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <DeployClient />
      </NextIntlClientProvider>
    );

    fireEvent.click(await screen.findByRole("button", { name: "Sync" }));
    fireEvent.click(screen.getByRole("button", { name: "Redeploy" }));

    expect(await screen.findByText(NOTICE)).toBeTruthy();
    await waitFor(() => expect(statusCalls).toBe(2));
    // The reload is in flight: the table and the notice stay.
    expect(screen.getByRole("button", { name: "Sync" })).toBeTruthy();
    expect(screen.getByText(NOTICE)).toBeTruthy();

    reload.resolve(ok(status));
    await waitFor(() =>
      expect(screen.queryByText(messages.admin.states.loading)).toBeNull()
    );
    expect(screen.getByText(NOTICE)).toBeTruthy();
  });

  it("a failed refresh shows its error above the rows it already has", async () => {
    let statusCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/admin/status") {
          statusCalls += 1;
          return statusCalls === 1
            ? ok(status)
            : ({ ok: false, status: 500, json: async () => ({}) } as Response);
        }
        throw new Error(`unexpected fetch ${url}`);
      })
    );

    render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <DeployClient />
      </NextIntlClientProvider>
    );

    await screen.findByRole("button", { name: "Sync" });
    fireEvent.click(
      screen.getByRole("button", { name: messages.admin.states.refresh })
    );

    expect(
      await screen.findByText(messages.admin.states.fetchError)
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sync" })).toBeTruthy();
  });
});
