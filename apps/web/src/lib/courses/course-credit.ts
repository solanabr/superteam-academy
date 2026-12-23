import type { VerifiedKind } from "@/lib/profiles/public-profile";

/** The author a course page names when that is not the creator wallet's owner. */
export interface CourseCredit {
  name: string;
  verifiedKind: VerifiedKind;
}

/**
 * Courses published from a wallet that is not their author's. The on-chain
 * `Course.creator` cannot change after creation, so the credit is kept here.
 */
const COURSE_CREDITS: Readonly<Record<string, CourseCredit>> = {
  "course-intro-web3-blockchain": {
    name: "Marcos Crivelaro",
    verifiedKind: "partner",
  },
};

export function creditForCourse(courseId: string): CourseCredit | null {
  return COURSE_CREDITS[courseId] ?? null;
}
