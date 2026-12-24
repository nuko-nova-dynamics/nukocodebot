import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { AudioPreview } from "./AudioPreview";

describe("AudioPreview", () => {
  it("cancels the metadata request when an audio chip closes", async () => {
    const session = cdp();
    // nuko: these events come through the test server, which can be busy for seconds in a full run.
    const requested = Promise.withResolvers<string | undefined>();
    const cancelled = Promise.withResolvers<void>();
    const paused = vi.fn((event: { networkId?: string }) => requested.resolve(event.networkId));
    let requestId: string | undefined;
    const failed = (event: { requestId: string; canceled?: boolean }) => {
      if (event.canceled && event.requestId === requestId) cancelled.resolve();
    };
    session.on("Fetch.requestPaused", paused);
    session.on("Network.loadingFailed", failed);
    await session.send("Network.enable");
    try {
      await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/pending-audio.mp3" }] });
      await using screen = await render(
        <StrictMode>
          <AudioPreview src="/pending-audio.mp3" name="pending-audio.mp3" compact />
        </StrictMode>,
      );
      requestId = await requested.promise;
      expect(requestId).toBeDefined();
      await screen.unmount();
      await cancelled.promise;
      expect(paused).toHaveBeenCalledTimes(1);
    } finally {
      session.off("Fetch.requestPaused", paused);
      session.off("Network.loadingFailed", failed);
      await session.send("Fetch.disable");
      await session.send("Network.disable");
    }
  });

  it("plays a paused compact audio chip from its renewed signed URL", async () => {
    const original =
      "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
    const renewed = `${original}#renewed`;
    const preview = (src: string) => (
      <AudioPreview compact name="clip.wav" src={src} revision="clip-v1" />
    );
    await using screen = await render(preview(original));
    const audio = screen.container.querySelector("audio")!;
    await act(() => audio.dispatchEvent(new Event("loadedmetadata")));
    await screen.rerender(preview(renewed));
    const play = vi.spyOn(audio, "play").mockResolvedValue();
    await screen.getByRole("button", { name: "Play clip.wav" }).click();
    expect(play).toHaveBeenCalledOnce();
    expect(audio.getAttribute("src")).toBe(renewed);
  });
});
