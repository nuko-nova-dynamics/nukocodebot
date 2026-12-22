import type { ReactNode } from "react";

import { useAnswerGuard } from "./useAnswerGuard";

export function AnswerGuard(props: {
  readonly request: string;
  readonly children: (guard: ReturnType<typeof useAnswerGuard>) => ReactNode;
}) {
  return props.children(useAnswerGuard(props.request));
}
