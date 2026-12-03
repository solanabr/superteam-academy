// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import {
  keepDeployedSource,
  readProgramSource,
  rememberBuiltSource,
} from "../built-source";

describe("built source", () => {
  beforeEach(() => localStorage.clear());

  it("is readable right after the build", () => {
    rememberBuiltSource("prog-a", "// a");
    expect(readProgramSource("prog-a")).toBe("// a");
    expect(localStorage.getItem("lab-source:prog-a")).toBeNull();
  });

  it("is stored only for a deployed program", () => {
    rememberBuiltSource("prog-b", "// b");
    keepDeployedSource("prog-b");
    expect(localStorage.getItem("lab-source:prog-b")).toBe("// b");
  });

  it("stores nothing for a program this browser did not build", () => {
    keepDeployedSource("prog-unknown");
    expect(readProgramSource("prog-unknown")).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it("keeps the 10 newest deployed sources", () => {
    for (let i = 0; i < 12; i++) {
      rememberBuiltSource(`prog-n${i}`, `// ${i}`);
      keepDeployedSource(`prog-n${i}`);
    }
    expect(localStorage.getItem("lab-source:prog-n0")).toBeNull();
    expect(localStorage.getItem("lab-source:prog-n1")).toBeNull();
    expect(localStorage.getItem("lab-source:prog-n2")).toBe("// 2");
    expect(localStorage.getItem("lab-source:prog-n11")).toBe("// 11");
  });
});
