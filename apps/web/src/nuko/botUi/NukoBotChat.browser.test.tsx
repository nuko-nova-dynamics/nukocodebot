import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { applyThemeCss } from "../../themeCss";
import { NukoBotChatStyles } from "./NukoBotChat";

const bot = {
  id: "bot-styles-1",
  title: "Scout",
  botConfig: {},
  lineage: { parentThreadId: null },
};

it("ignores unrelated head and root mutations and updates when theme changes", async () => {
  const baseStyle = document.createElement("style");
  baseStyle.textContent = `
    .bg-message { background-color: rgb(240, 244, 248); color: rgb(15, 23, 42); }
    .dark .bg-message { background-color: rgb(30, 41, 59); color: rgb(241, 245, 249); }
  `;
  document.head.append(baseStyle);
  document.documentElement.classList.remove("dark");

  let renders = 0;
  function Host() {
    renders += 1;
    return <NukoBotChatStyles color="#2563eb" bot={bot} />;
  }

  const origGetComputedStyle = window.getComputedStyle.bind(window);
  let computedStyleCalls = 0;
  const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
    if (el instanceof HTMLElement && el.classList.contains("bg-message")) {
      computedStyleCalls += 1;
    }
    return origGetComputedStyle(el, pseudo);
  });

  try {
    await using screen = await render(<Host />);
    const initialCalls = computedStyleCalls;
    const initialRenders = renders;
    expect(initialCalls).toBeGreaterThan(0);

    const styleTag = () => screen.container.querySelector("style")?.textContent ?? "";
    const lightRule = styleTag();
    expect(lightRule).toContain("bot-styles-1");

    const origTitle = document.title;
    document.title = "Unread (1) - Scout";
    document.title = "Unread (2) - Scout";
    const favicon = document.createElement("link");
    favicon.rel = "icon";
    favicon.href = "data:image/png;base64,AA==";
    document.head.append(favicon);
    const meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.content = "#111111";
    document.head.append(meta);
    document.documentElement.dataset.unrelatedProbe = "1";
    document.documentElement.classList.add("no-transitions");
    document.documentElement.classList.remove("no-transitions");

    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(computedStyleCalls).toBe(initialCalls);
    expect(renders).toBe(initialRenders);

    document.documentElement.classList.add("dark");
    await vi.waitFor(() => expect(styleTag()).not.toBe(lightRule));
    const darkRule = styleTag();
    expect(computedStyleCalls).toBe(initialCalls + 1);

    applyThemeCss(".dark .bg-message { background-color: rgb(10, 20, 30); }");
    await vi.waitFor(() => expect(styleTag()).not.toBe(darkRule));

    applyThemeCss(undefined);
    document.documentElement.classList.remove("dark");
    delete document.documentElement.dataset.unrelatedProbe;
    favicon.remove();
    meta.remove();
    document.title = origTitle;
  } finally {
    styleSpy.mockRestore();
    baseStyle.remove();
    applyThemeCss(undefined);
    document.documentElement.classList.remove("dark");
  }
});
