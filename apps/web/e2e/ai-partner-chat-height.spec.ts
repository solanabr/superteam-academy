import { test, expect, type Locator } from "@playwright/test";
import { serveMonacoLocally } from "./harness/monaco";
import { answerQuizStepper } from "./harness/quiz";
import { signInAsLearner } from "./harness/session";
import { LAYOUT_LESSONS } from "./harness/targets";

/**
 * A long AI Partner history with diff cards must not add empty space below the
 * lesson. Each diff row has screen-reader-only text, which is absolutely
 * positioned: unless something in the chat is a positioned box, it escapes the
 * chat's scroll clip and stretches the left panel (desktop) or the page
 * (phone) by the full height of the history.
 *
 * The history is seeded through the log route, so no AI call is made. The
 * edits do not match the starter code, so every card shows its edits as rows.
 * The pane mounts only after the lesson's quiz is answered.
 */
const proposal = (i: number) => ({
  role: "ai",
  response: {
    type: "propose",
    rationale: `Seeded change ${i}`,
    edits: [
      {
        search: "this line is not in the starter\n".repeat(4),
        replace: "nor is this one\n".repeat(4),
      },
    ],
    check: { question: "Which is it?", options: ["a", "b", "c"] },
    checkToken: `seeded-token-${i}`,
  },
});

const LOG = Array.from({ length: 12 }, (_, i) => [
  { role: "user", text: `Seeded question ${i}` },
  proposal(i),
]).flat();

const target = LAYOUT_LESSONS.aiPartner;

/**
 * Empty space below the last laid-out box of the container that scrolls the
 * chat: the left panel on desktop, the page on a phone.
 */
function gapBelowContent(chat: Locator, desktop: boolean): Promise<number> {
  return chat.evaluate((chatText, desktop) => {
    const lastBottom = (children: Element[], originTop: number) =>
      Math.max(...children.map((c) => c.getBoundingClientRect().bottom)) -
      originTop;
    if (desktop) {
      const panel = chatText.closest<HTMLElement>(
        '[class*="lg:overflow-auto"]'
      );
      if (!panel) throw new Error("left panel not found");
      const top = panel.getBoundingClientRect().top - panel.scrollTop;
      return panel.scrollHeight - lastBottom([...panel.children], top);
    }
    const doc = document.scrollingElement as HTMLElement;
    const top = -window.scrollY;
    return doc.scrollHeight - lastBottom([...document.body.children], top);
  }, desktop);
}

test.describe("AI Partner chat with diff cards", () => {
  test.beforeEach(async ({ context, page }) => {
    await signInAsLearner(context);
    await serveMonacoLocally(page);
    await page.route("**/api/ai/partner/log**", (route) =>
      route.fulfill({
        json: {
          log: LOG,
          counts: { free: 0, metered: 0, socratic: 0 },
          resetState: "none",
        },
      })
    );
  });

  for (const width of [1280, 375]) {
    test(`adds no empty space below the lesson at ${width}px`, async ({
      page,
    }) => {
      if (!target) {
        test.skip(
          true,
          "the bundle has no lesson with one code block and one quiz"
        );
        return;
      }
      await page.setViewportSize({ width, height: 900 });
      await page.goto(
        `/en/courses/${target.courseSlug}/lessons/${target.lessonSlug}`
      );
      await answerQuizStepper(page, target.answers);
      const chat = page.getByText("Seeded change 11");
      await expect(chat).toBeAttached();

      expect(await gapBelowContent(chat, width >= 1024)).toBeLessThanOrEqual(
        40
      );
    });
  }
});
