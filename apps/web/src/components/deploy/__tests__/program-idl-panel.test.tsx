// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { strFromU8, unzipSync } from "fflate";
import messages from "@/messages/en.json";
import { rememberBuiltSource } from "@/lib/lab/built-source";
import { ProgramIdlPanel } from "../program-idl-panel";

const PROGRAM_ID = "GDDMwNyyx8uB6zrqwBFHjLLG3TBYk2F8Az4yrQC5RzMp";
const OTHER_ID = "B7o8NfV81HzjuZFWQTTx3Xdvh77Dqoajwib3kWEnvzJF";

const h = vi.hoisted(() => ({ binary: null as Uint8Array | null }));

// The call panel itself has its own suite. Here it shows which IDL it got.
vi.mock("next/dynamic", () => ({
  default: () =>
    function Explorer(props: { idlJson: string; courseSlug: string }) {
      return (
        <div data-testid="explorer" data-course={props.courseSlug}>
          {JSON.parse(props.idlJson).instructions[0].name}
        </div>
      );
    },
}));

vi.mock("@superteam-lms/deploy", () => ({
  getCachedBinary: () => h.binary,
}));

function idl(address = PROGRAM_ID) {
  return {
    address,
    metadata: { name: "academy_program", version: "0.1.0", spec: "0.1.0" },
    instructions: [
      {
        name: "ping",
        discriminator: [173, 0, 94, 236, 73, 133, 225, 153],
        accounts: [],
        args: [],
      },
    ],
  };
}

function file(content: string, name = "idl.json") {
  return new File([content], name, { type: "application/json" });
}

function renderPanel(programId = PROGRAM_ID) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <ProgramIdlPanel
        programId={programId}
        buildUuid="build-1"
        courseSlug="solana-101"
        courseId="course-solana-101"
      />
    </NextIntlClientProvider>
  );
}

function upload(content: File) {
  fireEvent.change(screen.getByLabelText(/Drop idl\.json here, or browse/), {
    target: { files: [content] },
  });
}

let saved: { name: string; blob: Blob }[] = [];

beforeEach(() => {
  localStorage.clear();
  h.binary = null;
  saved = [];
  let lastBlob: Blob | null = null;
  vi.stubGlobal("URL", {
    ...URL,
    createObjectURL: (blob: Blob) => {
      lastBlob = blob;
      return "blob:test";
    },
    revokeObjectURL: () => {},
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement
  ) {
    if (this.download && lastBlob) {
      saved.push({ name: this.download, blob: lastBlob });
    }
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ProgramIdlPanel", () => {
  it("shows the call panel once a valid IDL of the program is added", async () => {
    renderPanel();
    expect(screen.queryByTestId("explorer")).not.toBeInTheDocument();

    upload(file(JSON.stringify(idl())));

    const explorer = await screen.findByTestId("explorer");
    expect(explorer).toHaveTextContent("ping");
    expect(explorer).toHaveAttribute("data-course", "solana-101");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the IDL after a reload, in this browser only", async () => {
    const first = renderPanel();
    upload(file(JSON.stringify(idl())));
    await screen.findByTestId("explorer");
    first.unmount();

    renderPanel();
    expect(await screen.findByTestId("explorer")).toHaveTextContent("ping");
  });

  it("goes back to the upload when the IDL is removed", async () => {
    renderPanel();
    upload(file(JSON.stringify(idl())));
    await screen.findByTestId("explorer");

    fireEvent.click(screen.getByRole("button", { name: "Remove IDL" }));

    expect(screen.queryByTestId("explorer")).not.toBeInTheDocument();
    expect(localStorage.getItem(`lab-idl:${PROGRAM_ID}`)).toBeNull();
    expect(
      screen.getByLabelText(/Drop idl\.json here, or browse/)
    ).toBeInTheDocument();
  });

  it.each([
    [
      "the IDL of another program",
      JSON.stringify(idl(OTHER_ID)),
      "for another program",
    ],
    ["a file that is not JSON", "fn main() {}", "not JSON"],
    ["JSON that is not an IDL", '{"name":"x"}', "not an Anchor IDL"],
    ["a file over 200 KB", "x".repeat(200 * 1024 + 1), "over 200 KB"],
  ])("refuses %s and says why", async (_name, content, message) => {
    renderPanel();
    upload(file(content));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(message)
    );
    expect(screen.queryByTestId("explorer")).not.toBeInTheDocument();
    expect(localStorage.getItem(`lab-idl:${PROGRAM_ID}`)).toBeNull();
  });

  it("clears the refusal when a good file follows", async () => {
    renderPanel();
    upload(file("nope"));
    await screen.findByRole("alert");

    upload(file(JSON.stringify(idl())));

    await screen.findByTestId("explorer");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("downloads the project with the deployed program id", async () => {
    rememberBuiltSource(
      PROGRAM_ID,
      `use anchor_lang::prelude::*;\ndeclare_id!("${PROGRAM_ID}");\n`
    );
    renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "Download project" }));

    expect(saved).toHaveLength(1);
    expect(saved[0]!.name).toBe("academy-program.zip");
    const files = unzipSync(new Uint8Array(await saved[0]!.blob.arrayBuffer()));
    expect(
      strFromU8(files["academy-program/programs/academy-program/src/lib.rs"]!)
    ).toContain(`declare_id!("${PROGRAM_ID}");`);
  });

  it("says where the project is when this browser did not build the program", () => {
    renderPanel(OTHER_ID);

    expect(
      screen.getByRole("button", { name: "Download project" })
    ).toBeDisabled();
    expect(
      screen.getByText(/browser that built and deployed this program/)
    ).toBeInTheDocument();
  });

  it("opens the build steps from the panel", () => {
    renderPanel();
    fireEvent.click(
      screen.getByRole("button", { name: "How to build the IDL" })
    );
    expect(screen.getByRole("dialog")).toHaveAccessibleName(
      "Build the IDL on your machine"
    );
  });

  it("offers the .so only while the build is in this page", () => {
    const { unmount } = renderPanel();
    expect(
      screen.queryByRole("button", { name: "Download .so" })
    ).not.toBeInTheDocument();
    unmount();

    h.binary = new Uint8Array([1, 2, 3]);
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Download .so" }));
    expect(saved[0]!.name).toBe("academy_program.so");
  });
});
