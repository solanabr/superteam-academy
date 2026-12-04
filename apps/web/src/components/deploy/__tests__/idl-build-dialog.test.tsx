// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "@/messages/en.json";
import es from "@/messages/es.json";
import ptBR from "@/messages/pt-BR.json";
import {
  ANCHOR_INSTALL_GUIDE,
  IDL_BUILD_COMMANDS,
  IdlBuildDialog,
} from "../idl-build-dialog";

function renderDialog(locale = "en", messages: typeof en = en) {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <IdlBuildDialog />
    </NextIntlClientProvider>
  );
}

function open(name = "How to build the IDL") {
  fireEvent.click(screen.getByRole("button", { name }));
  return screen.getByRole("dialog");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("IdlBuildDialog", () => {
  it("is closed until the learner asks for the steps", () => {
    renderDialog();
    expect(screen.queryByRole("dialog")).toBeNull();
    const dialog = open();
    expect(dialog).toHaveAccessibleName("Build the IDL on your machine");
  });

  it("gives the four commands, with the project's Anchor version", () => {
    renderDialog();
    const dialog = open();
    const commands = Array.from(dialog.querySelectorAll("pre")).map(
      (pre) => pre.textContent
    );
    expect(commands).toEqual([
      "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y",
      "cargo install --git https://github.com/otter-sec/anchor avm --force",
      "avm install 1.1.2\navm use 1.1.2",
      "anchor idl build -o idl.json",
    ]);
    expect(dialog).toHaveTextContent(
      "You need Rust and the Anchor CLI 1.1.2. You do not need the Solana CLI."
    );
    expect(dialog).toHaveTextContent(
      "Unzip academy-program.zip. In the academy-program folder, run:"
    );
  });

  it("says that the build runs the project's code", () => {
    renderDialog();
    open();
    expect(screen.getByRole("note")).toHaveTextContent(
      "The build compiles the project and runs its code on your machine."
    );
  });

  it("copies a command", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    renderDialog();
    open();
    fireEvent.click(
      screen.getByRole("button", { name: "Copy the command of step 4" })
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(IDL_BUILD_COMMANDS.build)
    );
    expect(await screen.findByText("Copied")).toBeInTheDocument();
  });

  it("links the Anchor installation guide in a new tab", () => {
    renderDialog();
    open();
    const link = screen.getByRole("link", {
      name: "Anchor installation guide",
    });
    expect(link).toHaveAttribute("href", ANCHOR_INSTALL_GUIDE);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it.each([
    ["pt-BR", ptBR, "Como gerar o IDL", "Gere o IDL na sua máquina"],
    ["es", es, "Cómo generar el IDL", "Genera el IDL en tu máquina"],
  ] as const)("renders in %s", (locale, messages, trigger, title) => {
    renderDialog(locale, messages as typeof en);
    const dialog = open(trigger);
    expect(dialog).toHaveAccessibleName(title);
    expect(dialog.querySelectorAll("pre")).toHaveLength(4);
  });
});
