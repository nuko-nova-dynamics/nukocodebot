import { THREAD_FEED_MAINTAIN_SCROLL_AT_END } from "../../threads/threadFeedEndFollow";

export const NUKO_FOLLOW_ASKS = {
  ...THREAD_FEED_MAINTAIN_SCROLL_AT_END,
  on: { ...THREAD_FEED_MAINTAIN_SCROLL_AT_END.on, footerLayout: true },
} as const;
