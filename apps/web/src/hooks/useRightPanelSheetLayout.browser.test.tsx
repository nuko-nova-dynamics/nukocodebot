import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import {
  readRightPanelSheetLayout,
  useRightPanelSheetLayout,
  useWorkspaceTooNarrowForInlinePanel,
} from "./useRightPanelSheetLayout";

function Layout() {
  return <output>{useRightPanelSheetLayout() ? "sheet" : "inline"}</output>;
}

function Workspace(props: { width: number; panelMaximized?: boolean }) {
  const [workspace, setWorkspace] = useState<HTMLDivElement | null>(null);
  const tooNarrow = useWorkspaceTooNarrowForInlinePanel(workspace);
  return (
    <div ref={setWorkspace} style={{ width: props.width }}>
      <div data-chat-column-maximized-away={props.panelMaximized === true ? "true" : "false"} />
      <output>{tooNarrow ? "sheet" : "inline"}</output>
    </div>
  );
}

it("keeps the sheet layout while an element is fullscreen and the viewport grows", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(900, 700);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  let fullscreenElement: Element | null = null;
  Object.defineProperty(document, "fullscreenElement", {
    configurable: true,
    get: () => fullscreenElement,
  });
  using _fullscreen = {
    [Symbol.dispose]: () => {
      Reflect.deleteProperty(document, "fullscreenElement");
    },
  };
  await using screen = await render(<Layout />);
  const output = screen.getByRole("status");
  await expect.element(output).toHaveTextContent("sheet");

  await act(() => {
    fullscreenElement = document.body;
    document.dispatchEvent(new Event("fullscreenchange"));
  });
  const query = window.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const queryChanged = new Promise((resolve) =>
    query.addEventListener("change", resolve, { once: true }),
  );
  await page.viewport(1400, 900);
  await act(() => queryChanged);
  expect(output.element().textContent).toBe("sheet");

  await act(() => {
    fullscreenElement = null;
    document.dispatchEvent(new Event("fullscreenchange"));
  });
  await expect.element(output).toHaveTextContent("inline");
});

it("asks for the sheet when the workspace is too narrow for the chat and the panel", async () => {
  await using screen = await render(<Workspace width={676} />);
  const output = screen.getByRole("status");
  await expect.element(output).toHaveTextContent("sheet");

  await screen.rerender(<Workspace width={760} />);
  await expect.element(output).toHaveTextContent("inline");
});

it("gives code outside React the same decision while a narrow workspace is mounted", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1400, 900);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  expect(readRightPanelSheetLayout()).toBe(false);

  await using screen = await render(<Workspace width={676} />);
  await expect.element(screen.getByRole("status")).toHaveTextContent("sheet");
  expect(readRightPanelSheetLayout()).toBe(true);

  await screen.unmount();
  expect(readRightPanelSheetLayout()).toBe(false);
});

it("leaves a maximized right panel inline for code outside React, as the chat does", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1400, 900);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await using screen = await render(<Workspace width={676} panelMaximized />);
  await expect.element(screen.getByRole("status")).toHaveTextContent("sheet");
  expect(readRightPanelSheetLayout()).toBe(false);
});
