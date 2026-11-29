import type { SVGProps } from "react";

// nuko: Nuko's cat mark (assets/nuko/mark.svg), the same one the phone app draws. The title
// beside it says "Nuko".
const NUKO_MARK_PATH =
  "M260 190 L764 190 A196 196 0 0 1 960 386 L960 796 A196 196 0 0 1 764 992 L260 992 A196 196 0 0 1 64 796 L64 386 A196 196 0 0 1 260 190 Z M128.0 330.0 L212.0 66.0 L392.0 214.0 Z M632.0 214.0 L812.0 66.0 L896.0 330.0 Z M243.3 461.6 L386.5 552.0 L243.3 642.4 L280.7 701.6 L517.5 552.0 L280.7 402.4 Z M566.0 672.0 L812.0 672.0 L812.0 604.0 L566.0 604.0 Z M512.0 846.0 L572.0 760.0 L452.0 760.0 Z";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 40 1024 970" xmlns="http://www.w3.org/2000/svg">
      <path d={NUKO_MARK_PATH} fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}
