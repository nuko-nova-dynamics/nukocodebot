import { useSyncExternalStore } from "react";

import { observeResize } from "../lib/observeResize";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import { RIGHT_PANEL_INLINE_MIN_WORKSPACE_WIDTH } from "./usePreviewPanelInlineSize";

// Element fullscreen grows the viewport to the screen. Switching layout then would remount
// the panel, and removing the fullscreen element (e.g. a video) makes the browser exit fullscreen.
let sheetLayoutBeforeFullscreen = false;

function subscribe(callback: () => void) {
  const mql = window.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  mql.addEventListener("change", callback);
  document.addEventListener("fullscreenchange", callback);
  return () => {
    mql.removeEventListener("change", callback);
    document.removeEventListener("fullscreenchange", callback);
  };
}

function getSnapshot() {
  if (document.fullscreenElement) return sheetLayoutBeforeFullscreen;
  sheetLayoutBeforeFullscreen = window.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY).matches;
  return sheetLayoutBeforeFullscreen;
}

function getServerSnapshot() {
  return false;
}

export function useRightPanelSheetLayout(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

// The last answer per workspace, kept while an element is fullscreen, as above.
const workspaceTooNarrowBeforeFullscreen = new WeakMap<HTMLElement, boolean>();
// The workspaces a mounted chat measures, so code outside React can ask the same question.
const measuredWorkspaces = new Set<HTMLElement>();

function readWorkspaceTooNarrow(workspace: HTMLElement | null): boolean {
  if (workspace === null) return false;
  if (document.fullscreenElement) return workspaceTooNarrowBeforeFullscreen.get(workspace) ?? false;
  const width = workspace.clientWidth;
  // A workspace that is not laid out yet measures 0; it says nothing about the room it will have.
  const tooNarrow = width > 0 && width < RIGHT_PANEL_INLINE_MIN_WORKSPACE_WIDTH;
  workspaceTooNarrowBeforeFullscreen.set(workspace, tooNarrow);
  return tooNarrow;
}

/**
 * Whether the measured workspace is too narrow for the chat column and an inline right panel side
 * by side. The window-width query above misses what the app shell takes beside the workspace (the
 * rail, the list column and the gutters between floating panels), so the workspace itself decides
 * too.
 */
export function useWorkspaceTooNarrowForInlinePanel(workspace: HTMLElement | null): boolean {
  return useSyncExternalStore(
    (callback) => {
      if (workspace === null) return () => {};
      measuredWorkspaces.add(workspace);
      const stopObserving = observeResize(workspace, callback);
      document.addEventListener("fullscreenchange", callback);
      return () => {
        measuredWorkspaces.delete(workspace);
        stopObserving();
        document.removeEventListener("fullscreenchange", callback);
      };
    },
    () => readWorkspaceTooNarrow(workspace),
    getServerSnapshot,
  );
}

/**
 * The right panel's sheet decision for code outside React, such as the device watcher: the window
 * query, or a mounted chat's workspace too narrow for an inline panel.
 */
export function readRightPanelSheetLayout(): boolean {
  if (getSnapshot()) return true;
  for (const workspace of measuredWorkspaces) {
    // A maximized right panel renders inline whatever the room, as the chat decides.
    if (workspace.querySelector('[data-chat-column-maximized-away="true"]') !== null) continue;
    if (readWorkspaceTooNarrow(workspace)) return true;
  }
  return false;
}
