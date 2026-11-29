import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

// nuko: use the placeholder N mark.
export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 58 / 64;
  return (
    <Svg
      accessibilityLabel="Nuko"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="0 0 58 64"
    >
      <ThemedPath
        d="M0 0h15l28 42V0h15v64H43L15 22v42H0Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
