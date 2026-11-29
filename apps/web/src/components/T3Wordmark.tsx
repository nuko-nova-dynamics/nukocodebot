import type { SVGProps } from "react";

// nuko: use the placeholder N mark.
export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 58 64" xmlns="http://www.w3.org/2000/svg">
      <path d="M0 0h15l28 42V0h15v64H43L15 22v42H0Z" fill="currentColor" />
    </svg>
  );
}
