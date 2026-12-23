import { describe, expect, it } from "vitest";
import {
  catalogHref,
  collectionForCourse,
  COLLECTION_IDS,
  groupByCollection,
  parseCatalogView,
} from "../collections";

describe("collectionForCourse", () => {
  it.each([
    ["course-greed-intro-defi", "greed-academy"],
    ["course-visao-geral-solana", "partners"],
    ["course-intro-web3-blockchain", "partners"],
    ["course-solana-ai-kit", "superteam-brasil"],
    ["course-not-known-yet", "superteam-brasil"],
  ])("puts %s in %s", (id, expected) => {
    expect(collectionForCourse(id)).toBe(expected);
  });
});

describe("groupByCollection", () => {
  it("keeps every course once, in catalog order", () => {
    const groups = groupByCollection([
      { _id: "course-greed-b" },
      { _id: "course-visao-geral-solana" },
      { _id: "course-greed-a" },
      { _id: "course-x" },
    ]);
    expect(groups.map((g) => [g.id, g.courses.map((c) => c._id)])).toEqual([
      ["superteam-brasil", ["course-x"]],
      ["greed-academy", ["course-greed-b", "course-greed-a"]],
      ["partners", ["course-visao-geral-solana"]],
    ]);
  });

  it("leaves out a collection with no courses", () => {
    expect(groupByCollection([{ _id: "course-x" }]).map((g) => g.id)).toEqual([
      "superteam-brasil",
    ]);
  });
});

describe("catalog view URLs", () => {
  it.each(["collections", "all", "paths", ...COLLECTION_IDS] as const)(
    "round-trips %s",
    (view) => {
      const url = new URL(catalogHref("en", view), "https://example.test");
      expect(url.pathname).toBe("/en/courses");
      expect(parseCatalogView(url.searchParams.get("view"))).toBe(view);
    }
  );

  it("opens the chooser for an unknown view", () => {
    expect(parseCatalogView("nope")).toBe("collections");
  });
});
