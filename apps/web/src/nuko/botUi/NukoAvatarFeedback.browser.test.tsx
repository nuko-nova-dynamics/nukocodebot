import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, render } from "../../../test/render";
import { NUKO_DOZE_AFTER_MS, NukoAvatarFeedback } from "./NukoAvatarFeedback";
import { nukoReportSendFailed } from "@t3tools/shared/nuko/sendFailures";

const BOT = "bot-feedback";

function Chat(props: { readonly idle: boolean }) {
  return (
    <div data-chat-column="">
      <div data-chat-header="">
        <NukoAvatarFeedback threadId={BOT} idle={props.idle}>
          <span>avatar</span>
        </NukoAvatarFeedback>
      </div>
      <div data-chat-composer-stack="">
        <textarea aria-label="Composer" />
      </div>
      <div data-side-chat-pane="">
        <div data-chat-composer-stack="">
          <textarea aria-label="Side chat composer" />
        </div>
      </div>
    </div>
  );
}

const host = () => document.querySelector<HTMLElement>("[data-nuko-avatar-feedback]")!;
const moving = () => host().getAnimations().length > 0;
const type = (label: string) =>
  document
    .querySelector(`textarea[aria-label="${label}"]`)!
    .dispatchEvent(new InputEvent("input", { bubbles: true, data: "h" }));

/** Answers the Reduce Motion query as the system would with the setting on. */
function reduceMotion() {
  const original = window.matchMedia.bind(window);
  return vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) =>
      original(query.includes("prefers-reduced-motion") ? "all" : query),
    );
}

it("perks up when Julio starts typing to the Bot, not in a side chat", async () => {
  await using _screen = await render(<Chat idle />);
  type("Side chat composer");
  expect(moving()).toBe(false);
  type("Composer");
  expect(moving()).toBe(true);
});

it("shakes when a send to this Bot fails, not another Bot's", async () => {
  await using _screen = await render(<Chat idle />);
  nukoReportSendFailed("another-bot");
  expect(moving()).toBe(false);
  nukoReportSendFailed(BOT);
  expect(moving()).toBe(true);
});

it("dozes once idle and left alone, and wakes when Julio types", async () => {
  using _timers = fakeTimers();
  await using _screen = await render(<Chat idle />);
  vi.advanceTimersByTime(NUKO_DOZE_AFTER_MS - 1);
  expect(host().hasAttribute("data-nuko-dozing")).toBe(false);
  vi.advanceTimersByTime(1);
  expect(host().hasAttribute("data-nuko-dozing")).toBe(true);
  type("Composer");
  expect(host().hasAttribute("data-nuko-dozing")).toBe(false);
});

it("does not doze while the Bot is busy", async () => {
  using _timers = fakeTimers();
  await using _screen = await render(<Chat idle={false} />);
  vi.advanceTimersByTime(NUKO_DOZE_AFTER_MS * 2);
  expect(host().hasAttribute("data-nuko-dozing")).toBe(false);
});

it("keeps still under Reduce Motion: no perk, shake or doze", async () => {
  using _reduced = reduceMotion();
  using _timers = fakeTimers();
  await using _screen = await render(<Chat idle />);
  type("Composer");
  nukoReportSendFailed(BOT);
  vi.advanceTimersByTime(NUKO_DOZE_AFTER_MS * 2);
  expect(moving()).toBe(false);
  expect(host().hasAttribute("data-nuko-dozing")).toBe(false);
});
