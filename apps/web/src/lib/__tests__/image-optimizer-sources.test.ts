import { readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ImageOptimizerCache } from "next/dist/server/image-optimizer";
import { imageConfigDefault } from "next/dist/shared/lib/image-config";
import type { NextConfigComplete } from "next/dist/server/config-shared";
import { CONTENT_BLOB_BASE_URL } from "@/lib/content/blob-store.mjs";

// /_next/image bills each source URL, width, quality and format once, so the
// optimizer is off. These pin that, and run Next's own request check against
// the patterns kept for the day it is turned back on.
let nextConfig: NextConfigComplete;

beforeAll(async () => {
  const { default: config } = (await import("../../../next.config.mjs")) as {
    default: { images: Partial<NextConfigComplete["images"]> };
  };
  nextConfig = {
    images: { ...imageConfigDefault, ...config.images },
  } as NextConfigComplete;
});

function check(url: string, q = "75"): string | undefined {
  const result = ImageOptimizerCache.validateParams(
    { headers: {} } as IncomingMessage,
    { url, w: "640", q },
    nextConfig,
    false
  );
  return "errorMessage" in result ? result.errorMessage : undefined;
}

const THUMBNAIL = `${CONTENT_BLOB_BASE_URL}/content/${"a".repeat(64)}.webp`;

describe("image optimizer sources", () => {
  it("is off, so /_next/image answers 404", () => {
    expect(nextConfig.images.unoptimized).toBe(true);
  });

  it.each([
    ["a course thumbnail", THUMBNAIL],
    ["a public/ file", "/cover.png"],
  ])("accepts %s", (_label, url) => {
    expect(check(url)).toBeUndefined();
  });

  it.each([
    ["a thumbnail with a query string", `${THUMBNAIL}?v=1`],
    ["a public/ file with a query string", "/cover.png?v=1"],
    ["a public/ file nobody renders", "/og-image.png"],
    [
      "a route that renders an image for any id",
      "/en/certificates/any-id/opengraph-image-abc123",
    ],
    [
      "a teach-preview image",
      "/api/teach/preview/12/assets/courses%2Fx%2Fa.png",
    ],
    ["another path on the blob store", `${CONTENT_BLOB_BASE_URL}/other/a.webp`],
    [
      "another Supabase project",
      "https://abcdefghijklmnop.supabase.co/storage/v1/object/public/x/a.png",
    ],
    ["a Google-hosted image", "https://lh3.googleusercontent.com/a/abc=s4000"],
    ["a GitHub avatar", "https://avatars.githubusercontent.com/u/1?v=4"],
    ["Arweave", "https://arweave.net/abc"],
  ])("refuses %s", (_label, url) => {
    expect(check(url)).toBe('"url" parameter is not allowed');
  });

  it("accepts one quality only", () => {
    expect(check(THUMBNAIL, "75")).toBeUndefined();
    expect(check(THUMBNAIL, "74")).toMatch(/"q" parameter \(quality\)/);
  });

  it("accepts every local raster image a next/image renders", () => {
    const root = join(__dirname, "../..");
    const files = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((f) => /\.tsx$/.test(f) && !f.includes("__tests__"))
      .map((f) => readFileSync(join(root, f), "utf8"))
      .filter((src) => src.includes('from "next/image"'));
    const paths = files.flatMap((src) =>
      [...src.matchAll(/"(\/[\w./-]+\.(?:png|jpe?g|webp|gif|avif))"/g)].flatMap(
        (m) => (m[1] ? [m[1]] : [])
      )
    );

    expect(paths).toContain("/cover.png");
    for (const path of new Set(paths))
      expect(check(path), path).toBeUndefined();
  });
});
