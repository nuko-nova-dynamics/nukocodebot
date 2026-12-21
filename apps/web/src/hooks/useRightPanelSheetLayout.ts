import { useSyncExternalStore } from "react";

import { observeResize } from "../lib/observeResize";
import { useOwnerWindow } from "../lib/ownerWindow";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import { RIGHT_PANEL_INLINE_MIN_WORKSPACE_WIDTH } from "./usePreviewPanelInlineSize";

// Element fullscreen grows the viewport to the screen. Switching layout then would remount
// the panel, and removing the fullscreen element (e.g. a video) makes the browser exit fullscreen.
// Kept per window, so a thread pop-out follows its own size.
const sheetLayoutBeforeFullscreen = new WeakMap<Window, boolean>();

function readSheetLayout(view: Window) {
  if (view.document.fullscreenElement) return sheetLayoutBeforeFullscreen.get(view) ?? false;
  const sheetLayout = view.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY).matches;
  sheetLayoutBeforeFullscreen.set(view, sheetLayout);
  return sheetLayout;
}

function getServerSnapshot() {
  return false;
}

export function useRightPanelSheetLayout(): boolean {
  const view = useOwnerWindow();
  const subscribe = (callback: () => void) => {
    const mql = view.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
    mql.addEventListener("change", callback);
    view.document.addEventListener("fullscreenchange", callback);
    return () => {
      mql.removeEventListener("change", callback);
      view.document.removeEventListener("fullscreenchange", callback);
    };
  };
  return useSyncExternalStore(subscribe, () => readSheetLayout(view), getServerSnapshot);
}

// The last answer per workspace, kept while an element is fullscreen, as above.
const workspaceTooNarrowBeforeFullscreen = new WeakMap<HTMLElement, boolean>();
// The workspaces a mounted chat measures, so code outside React can ask the same question.
const measuredWorkspaces = new Set<HTMLElement>();

function readWorkspaceTooNarrow(workspace: HTMLElement | null): boolean {
  if (workspace === null) return false;
  if (workspace.ownerDocument.fullscreenElement)
    return workspaceTooNarrowBeforeFullscreen.get(workspace) ?? false;
  const width = workspace.clientWidth;
  // A workspace that is not laid out yet measures 0; it says nothing about the room it will have.
  const tooNarrow = width > 0 && width < RIGHT_PANEL_INLINE_MIN_WORKSPACE_WIDTH;
  workspaceTooNarrowBeforeFullscreen.set(workspace, tooNarrow);
  return tooNarrow;
}

/**
 * Whether the measured workspace is too narrow for the chat column and an inline right panel side
 * by side. The window-width query above misses what the app shell takes beside the workspace (a
 * widened sidebar), so the workspace itself decides too.
 */
export function useWorkspaceTooNarrowForInlinePanel(workspace: HTMLElement | null): boolean {
  return useSyncExternalStore(
    (callback) => {
      if (workspace === null) return () => {};
      measuredWorkspaces.add(workspace);
      const stopObserving = observeResize(workspace, callback);
      // A thread pop-out's workspace lives in its own window and document.
      const ownerDocument = workspace.ownerDocument;
      ownerDocument.addEventListener("fullscreenchange", callback);
      return () => {
        measuredWorkspaces.delete(workspace);
        stopObserving();
        ownerDocument.removeEventListener("fullscreenchange", callback);
      };
    },
    () => readWorkspaceTooNarrow(workspace),
    getServerSnapshot,
  );
}

/**
 * The right panel's sheet decision in one window for code outside React, such as the device watcher
 * or a thread row: the window query, or a mounted chat's workspace too narrow for an inline panel.
 */
export function readRightPanelSheetLayout(view: Window = window): boolean {
  if (readSheetLayout(view)) return true;
  for (const workspace of measuredWorkspaces) {
    // A thread pop-out decides for its own window, not for previews the main window opens.
    if (workspace.ownerDocument !== view.document) continue;
    // A maximized right panel renders inline whatever the room, as the chat decides.
    if (workspace.querySelector('[data-chat-column-maximized-away="true"]') !== null) continue;
    if (readWorkspaceTooNarrow(workspace)) return true;
  }
  return false;
}
