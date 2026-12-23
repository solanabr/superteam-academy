/**
 * Course collections: the catalog grouped by who made the course.
 *
 * An app-side table, like `SEGMENT_ENTRY_COURSE`: content carries no author
 * group, and the `creator` wallet cannot stand in for one because several
 * collections are published from the same wallet.
 */

export const COLLECTION_IDS = [
  "superteam-brasil",
  "greed-academy",
  "partners",
] as const;
export type CollectionId = (typeof COLLECTION_IDS)[number];

/**
 * Art for a collection's card, front cover first. Course banners set their
 * words to the left, which the card's fan cuts off, so these are centred.
 * Only the front cover carries a word: the fan would slice one on the others.
 * A collection without its own art shows its courses' banners.
 */
export const COLLECTION_COVERS: Partial<Record<CollectionId, string[]>> = {
  "superteam-brasil": [
    "/collections/superteam-brasil-1.webp",
    "/collections/superteam-brasil-2.webp",
    "/collections/superteam-brasil-3.webp",
  ],
  "greed-academy": [
    "/collections/greed-academy-1.webp",
    "/collections/greed-academy-2.webp",
    "/collections/greed-academy-2.webp",
  ],
};

const GREED_COURSE_PREFIX = "course-greed-";

/** Add a partner's course here. */
const PARTNER_COURSE_IDS: ReadonlySet<string> = new Set([
  "course-visao-geral-solana",
  "course-intro-web3-blockchain",
]);

/**
 * The one collection a course belongs to. An unlisted id falls back to the
 * house collection, so a content release never drops a course from the page.
 */
export function collectionForCourse(courseId: string): CollectionId {
  if (courseId.startsWith(GREED_COURSE_PREFIX)) return "greed-academy";
  if (PARTNER_COURSE_IDS.has(courseId)) return "partners";
  return "superteam-brasil";
}

export interface CourseCollection<T> {
  id: CollectionId;
  courses: T[];
}

/** Collections in display order, each in catalog order. Empty ones are left out. */
export function groupByCollection<T extends { _id: string }>(
  courses: readonly T[]
): CourseCollection<T>[] {
  return COLLECTION_IDS.map((id) => ({
    id,
    courses: courses.filter((c) => collectionForCourse(c._id) === id),
  })).filter((collection) => collection.courses.length > 0);
}

/** What `/courses?view=` selects. No param is the collection chooser. */
export type CatalogView = "collections" | "all" | "paths" | CollectionId;

export function isCollectionId(value: string): value is CollectionId {
  return (COLLECTION_IDS as readonly string[]).includes(value);
}

export function parseCatalogView(value: string | null): CatalogView {
  if (value === "all" || value === "paths") return value;
  return value !== null && isCollectionId(value) ? value : "collections";
}

export function catalogHref(locale: string, view: CatalogView): string {
  const base = `/${locale}/courses`;
  return view === "collections" ? base : `${base}?view=${view}`;
}
