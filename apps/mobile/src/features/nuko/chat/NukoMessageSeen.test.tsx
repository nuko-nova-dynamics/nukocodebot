import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it } from "vite-plus/test";

import { nukoRowViewAmount, useNukoFeed, useNukoRowOnScreen } from "./nukoMessageSeen.logic";
import { nukoIsSentMessage, nukoMarkSentMessage } from "./sentMessageId";

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

it("keeps marked sent-message rows across >500 newer sent messages and skips redundant updates", async () => {
  const itemId = "sent-item-1";
  const oldMessage = { id: itemId };
  nukoMarkSentMessage(oldMessage);
  for (let i = 0; i < 600; i += 1) {
    nukoMarkSentMessage({ id: `newer-sent-${i}` });
  }
  expect(nukoIsSentMessage(oldMessage)).toBe(true);

  let feedId = "";
  let watcherRenders = 0;
  let lastOnScreen = false;

  function WatcherProbe(props: { readonly feed: string }) {
    watcherRenders += 1;
    lastOnScreen = useNukoRowOnScreen(props.feed, itemId);
    return <p>{lastOnScreen ? "seen" : "hidden"}</p>;
  }

  function FeedHarness(props: { readonly shown: boolean; readonly mountWatcher: boolean }) {
    const feed = useNukoFeed(props.shown);
    feedId = feed;
    return props.mountWatcher ? <WatcherProbe feed={feed} /> : null;
  }

  const container = document.createElement("div");
  const root = createRoot(container);

  await act(async () => root.render(<FeedHarness shown={false} mountWatcher={false} />));

  if (nukoIsSentMessage(oldMessage)) {
    nukoRowViewAmount(feedId, itemId, { sizeVisible: 60, size: 80, scrollSize: 400 });
  }

  await act(async () => root.render(<FeedHarness shown={true} mountWatcher={true} />));
  expect(lastOnScreen).toBe(true);
  expect(container.textContent).toBe("seen");

  const rendersAfterSeen = watcherRenders;
  await act(async () => {
    nukoRowViewAmount(feedId, itemId, { sizeVisible: 70, size: 80, scrollSize: 400 });
    nukoRowViewAmount(feedId, itemId, { sizeVisible: 80, size: 80, scrollSize: 400 });
  });
  expect(watcherRenders).toBe(rendersAfterSeen);

  await act(async () => {
    nukoRowViewAmount(feedId, itemId, { sizeVisible: 10, size: 80, scrollSize: 400 });
  });
  expect(lastOnScreen).toBe(false);
  expect(watcherRenders).toBe(rendersAfterSeen + 1);

  await act(async () => root.unmount());
});
