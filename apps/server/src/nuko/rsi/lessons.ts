export const CORRECTION_CAUSES = {
  asked_again: "asked for something already settled",
  no_follow_up: "did not answer or report back",
  came_back: "a fixed problem or stopped behavior came back",
  acted_unasked: "did or decided something nobody asked for",
  pushed_back: "handed over work the Bot could do",
  stale_facts: "relied on outdated or wrong facts",
  wrong_model: "used the wrong model or wasted usage",
  not_as_asked: "delivered something other than what was asked",
} as const;
export type CorrectionCause = keyof typeof CORRECTION_CAUSES;

export const correctionFingerprint = (cause: CorrectionCause) => `owner_correction:${cause}`;

export interface Lesson {
  readonly weakness: string;
  readonly targetArtifact: string;
  readonly title: string;
  readonly rule: string;
}

const forCause = (cause: CorrectionCause, title: string, rule: string): Lesson => ({
  weakness: correctionFingerprint(cause),
  targetArtifact: `hypothesis:behavior:owner-correction:${cause}`,
  title,
  rule,
});

export const LESSONS: ReadonlyArray<Lesson> = [
  {
    weakness: "day_review:unsettled_thread:*",
    targetArtifact: "hypothesis:behavior:day-review:unsettled_thread",
    title: "Check thread settlement before handing back results",
    rule: "After reading the result of a finished worker or routine run you are responsible for, check its settlement status and settle the thread if it is still open.",
  },
  forCause(
    "asked_again",
    "Read earlier answers before posting a card",
    "Before posting a question card, read the owner's earlier answers on the same job and follow the one that already settles it.",
  ),
  forCause(
    "no_follow_up",
    "Report every finished job",
    "When a job finishes or stops, report its result to the owner in that same turn, and answer each question in the owner's last message.",
  ),
  forCause(
    "came_back",
    "Prove a returned problem is fixed",
    "When a fixed problem returns, reproduce it and find its root cause, then check the fix on the running system before reporting it fixed.",
  ),
  forCause(
    "acted_unasked",
    "Stay inside what was asked",
    "Do only the work the owner asked for, and ask the owner before adding an extra change, message or decision to it.",
  ),
  forCause(
    "pushed_back",
    "Finish what your tools can do",
    "Try each step your own tools can do before handing work to the owner, and hand over only a sign-in or a decision that belongs to the owner.",
  ),
  forCause(
    "stale_facts",
    "Check facts at their source",
    "Check a product, price, date or status at its current source before stating it, and use the owner's latest correction over an older note.",
  ),
  forCause(
    "wrong_model",
    "Check each worker's model",
    "After launching a worker, compare its provider and model with the ones the owner named, and stop the worker when they differ.",
  ),
  forCause(
    "not_as_asked",
    "Compare the result with the request",
    "Before delivering work, compare it with each point of the owner's request and name every point that is not done.",
  ),
];

export const isLessonRule = (rule: string) => LESSONS.some((lesson) => lesson.rule === rule.trim());

export const lessonFor = (cause: CorrectionCause): Lesson =>
  LESSONS.find((lesson) => lesson.weakness === correctionFingerprint(cause))!;
