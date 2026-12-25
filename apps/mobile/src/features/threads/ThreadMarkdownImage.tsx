import { useAtomRefresh, useAtomValue } from "@effect/atom-react"; // nuko:
import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { Image } from "expo-image";
import { T, useGT } from "gt-react-native";
import { createContext, useContext, useId, useState, type ReactElement } from "react";
import { fetch } from "expo/fetch";
import { parse, SvgAst, type JsxAST, type Middleware } from "react-native-svg";
import { Pressable, StyleSheet, View, type ViewStyle } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { useFilePreviewGallery } from "../../components/ui/FilePreviewGallery";
import { AppText as Text } from "../../components/ui/AppText";
import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { MediaActionsMenu } from "../../components/MediaActionsMenu";
import { PresentationSource } from "../../components/ui/NativePresentation";
import { useMediaActions } from "../../state/mediaActions";
import type { MediaActionsSource } from "../../lib/mediaActionsSource";
import { useImageAssetUrlState, useRefreshAssetUrl } from "../../state/assets"; // nuko:
import { NukoMediaNotice } from "../nuko/media/NukoMediaNotice"; // nuko:
import { useNukoLoadTimeout } from "../nuko/media/useNukoLoadTimeout"; // nuko:
import { WorkspaceMutationIdContext } from "./workspaceMutationIdContext";
import { ZoomableImagePressable } from "./ZoomableImagePressable";
import { filePreviewSourceIdentifier } from "../../lib/filePreviewGallery";
import {
  decodeDataUriComponent,
  INLINE_SVG_DATA_URL,
  SVG_BASE64_MARKER,
} from "../../lib/svgDataUrl";
import {
  MARKDOWN_IMAGE_MAX_WIDTH,
  type MarkdownImageDisplaySize,
  resolveMarkdownImageDisplaySize,
  resolveSvgImageSize,
} from "./markdownImageSize";

/** Use known feed width immediately; later image measurement would move already-positioned rows. */
export const MarkdownImageAvailableWidthContext = createContext(0);

type ImageSize = { readonly width: number; readonly height: number };

class SvgLoadError extends Schema.TaggedError<SvgLoadError>()("SvgLoadError", {
  cause: Schema.Defect(),
}) {}

async function readSvgXml(uri: string, signal: AbortSignal): Promise<string> {
  if (INLINE_SVG_DATA_URL.test(uri)) {
    const comma = uri.indexOf(",");
    const content = uri.slice(comma + 1);
    if (!SVG_BASE64_MARKER.test(uri.slice(0, comma))) return decodeDataUriComponent(content);
    const base64 = decodeURIComponent(content.split("#", 1)[0]!);
    return new TextDecoder().decode(
      Uint8Array.from(atob(base64), (character) => character.charCodeAt(0)),
    );
  }
  // expo/fetch, not the runtime HttpClient: it is the one that reads file:// URIs.
  const response = await fetch(uri, { signal });
  if (!response.ok && !(response.status === 0 && uri.startsWith("file://")))
    throw new Error(`SVG request failed: ${response.status}`);
  return response.text();
}

type SvgDocument = { readonly ast: JsxAST; readonly size: ImageSize | null };

function parseSvgXml(xml: string, applyStylesheet: Middleware | undefined): JsxAST | null {
  if (applyStylesheet) {
    try {
      return parse(xml, applyStylesheet);
    } catch {
      // css-select rejects some valid CSS (e.g. namespace selectors); render without the stylesheet.
    }
  }
  return parse(xml);
}

// Feed rows unmount as they scroll away. Only parsed documents outlive their
// readers (for the row that scrolls back); a failed load is dropped with its last
// reader so the next mount fetches again.
const parsedSvgDocumentAtom = Atom.family((_uri: string) =>
  Atom.make<SvgDocument | null>(null).pipe(
    Atom.setIdleTTL(60_000),
    Atom.withLabel("mobile:thread-markdown-svg-parsed"),
  ),
);

const svgDocumentAtom = Atom.family((uri: string) =>
  Atom.make((get) => {
    const parsed = parsedSvgDocumentAtom(uri);
    const cached = get(parsed);
    if (cached !== null) return Effect.succeed(cached);
    return Effect.tryPromise({
      try: async (signal): Promise<SvgDocument> => {
        const xml = await readSvgXml(uri, signal);
        // parse() ignores <style> without this middleware, which is loaded on demand because
        // its CSS parser is too large to evaluate at launch.
        const applyStylesheet = xml.includes("<style")
          ? (await import("react-native-svg/css")).inlineStyles
          : undefined;
        signal.throwIfAborted();
        const ast = parseSvgXml(xml, applyStylesheet);
        if (!ast) throw new Error("SVG has no root element");
        return { ast, size: resolveSvgImageSize(ast.props) };
      },
      catch: (cause) => new SvgLoadError({ cause }),
    }).pipe(Effect.tap((document) => Effect.sync(() => get.set(parsed, document))));
  }).pipe(Atom.withLabel("mobile:thread-markdown-svg")),
);

const noSvgDocumentAtom = Atom.make(AsyncResult.initial<SvgDocument, SvgLoadError>());

export function ThreadMarkdownImageView(props: {
  readonly uri: string | null;
  readonly sourceKey: string;
  /** Where the viewer closes after a swipe to this image's gallery page, which has no tapped copy. */
  readonly galleryIdentifier?: string;
  readonly cacheKey?: string | undefined;
  readonly unavailable: boolean;
  readonly unavailableDetail?: string | undefined;
  readonly alt: string | null;
  readonly knownSize?: { readonly width: number; readonly height: number } | undefined;
  readonly format?: "svg";
  readonly actionsSource?: MediaActionsSource;
  readonly onPressPreview: (source: FilePreviewSource) => void;
  readonly nukoRenewUri?: (() => Promise<string | null>) | undefined; // nuko:
}) {
  const gt = useGT();
  // nuko: Retry asks for a new address and uses the one it gets, also when the old one looks valid.
  const [renewal, setRenewal] = useState<{
    readonly from: string | null;
    readonly uri: string | null;
  } | null>(null);
  const uri = renewal !== null && renewal.from === props.uri ? renewal.uri : props.uri;
  const renewing = uri === null && props.uri !== null;
  const withGallery = useFilePreviewGallery();
  const sourceIdentifier = useId();
  const mediaActions = useMediaActions(props.actionsSource);
  const contextWidth = useContext(MarkdownImageAvailableWidthContext);
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const availableWidth =
    measuredWidth > 0 && contextWidth > 0
      ? Math.min(contextWidth, measuredWidth)
      : contextWidth || measuredWidth;
  const svgAtom = props.format === "svg" && uri !== null ? svgDocumentAtom(uri) : noSvgDocumentAtom;
  const svg = useAtomValue(svgAtom);
  const refreshSvg = useAtomRefresh(svgAtom); // nuko:
  const svgDocument = AsyncResult.isSuccess(svg) ? svg.value : null;
  // Keyed by source so a new source drops the previous image's decoded dimensions.
  const [decoded, setDecoded] = useState<{ sourceKey: string; size: ImageSize } | null>(null);
  const decodedSize =
    svgDocument?.size ?? (decoded?.sourceKey === props.sourceKey ? decoded.size : null);
  // A failure belongs to one URI; any URI change, including through null, retries.
  const [failure, setFailure] = useState({ uri: uri, failed: false });
  if (failure.uri !== uri) setFailure({ uri: uri, failed: false });

  // nuko: a picture that failed, or that has not come after 20 seconds, is asked for again on tap.
  const [attempt, setAttempt] = useState(0);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const loaded = svgDocument !== null || loadedKey === props.sourceKey;
  const tooLong = useNukoLoadTimeout(
    uri === null && !renewing ? null : `${props.uri}|${attempt}`,
    loaded,
  );
  const retry = async () => {
    const from = props.uri;
    setLoadedKey(null);
    setFailure({ uri: null, failed: false });
    setAttempt((value) => value + 1);
    refreshSvg();
    if (props.nukoRenewUri === undefined) return;
    setRenewal({ from, uri: null });
    const fresh = await props.nukoRenewUri().catch(() => null);
    setRenewal({ from, uri: fresh ?? from });
  };

  const sourceSize = decodedSize ?? props.knownSize ?? null;
  const displaySize: MarkdownImageDisplaySize | null =
    sourceSize === null || availableWidth <= 0
      ? null
      : resolveMarkdownImageDisplaySize({
          sourceWidth: sourceSize.width,
          sourceHeight: sourceSize.height,
          availableWidth,
        });
  const failed =
    props.unavailable ||
    (uri !== null && failure.uri === uri && failure.failed) ||
    AsyncResult.isFailure(svg);
  const placeholderWidth: ViewStyle["width"] =
    availableWidth > 0 ? Math.min(availableWidth, MARKDOWN_IMAGE_MAX_WIDTH) : "100%";
  const canRetry = failed && !props.unavailable; // nuko:
  // nuko: a small or flat picture makes room for its message and Retry.
  const noticeSize = (canRetry || tooLong) &&
    displaySize !== null && {
      width: Math.min(availableWidth, Math.max(displaySize.width, 220)),
      height: Math.max(displaySize.height, 104),
    };
  const frameStyle: ViewStyle = noticeSize ||
    displaySize || { width: placeholderWidth, aspectRatio: 16 / 9 };

  return (
    <View
      onLayout={(event) => setMeasuredWidth(event.nativeEvent.layout.width)}
      style={{ alignSelf: "stretch", gap: 6 }}
    >
      {uri === null || failed ? (
        <MediaActionsMenu media={mediaActions}>
          <Pressable
            onPress={canRetry || tooLong ? () => void retry() : undefined} // nuko:
            accessibilityRole="imagebutton"
            // nuko: says why the picture is missing.
            accessibilityLabel={
              canRetry
                ? gt`${{ name: props.alt ?? gt`Markdown image` }}. Image unavailable. Retry`
                : (props.alt ?? gt`Markdown image`)
            }
            accessibilityHint={
              mediaActions.actions.length > 0 ? gt`Touch and hold for media actions` : undefined
            }
            className="items-center justify-center rounded-[10px] bg-md-code-bg"
            style={frameStyle}
          >
            {canRetry /* nuko: */ ? (
              <NukoMediaNotice text={gt`Image unavailable`} />
            ) : failed ? (
              <Text className="px-3 text-center text-xs text-foreground-muted">
                {props.unavailableDetail
                  ? gt`Image unavailable. ${{ detail: props.unavailableDetail }}`
                  : gt`Image unavailable`}
              </Text>
            ) : renewing /* nuko: */ ? (
              <ThreadMarkdownImageLoading tooLong={tooLong} />
            ) : (
              <AppActivityIndicator />
            )}
          </Pressable>
        </MediaActionsMenu>
      ) : (
        <GalleryPresentationSource identifier={props.galleryIdentifier}>
          <PresentationSource identifier={sourceIdentifier} style={{ alignSelf: "flex-start" }}>
            <MediaActionsMenu media={mediaActions}>
              <ZoomableImagePressable
                key={props.sourceKey}
                accessibilityRole="imagebutton"
                // nuko: says why the picture is missing.
                accessibilityLabel={
                  tooLong
                    ? gt`${{ name: props.alt ?? gt`Markdown image` }}. The image is taking too long to load. Retry`
                    : (props.alt ?? gt`Markdown image`)
                }
                accessibilityHint={
                  mediaActions.actions.length > 0 ? gt`Touch and hold for media actions` : undefined
                }
                onPress={() => {
                  if (tooLong) return void retry(); // nuko:
                  if (attempt > 0 && !loaded) return; // nuko: the second tap of a double tap on Retry
                  props.onPressPreview(
                    withGallery({
                      kind: "image",
                      uri: uri,
                      name: props.actionsSource?.name ?? props.alt ?? gt`Image`,
                      sourceIdentifier,
                      actionsSource: props.actionsSource,
                    }),
                  );
                }}
                className="overflow-hidden rounded-[10px] bg-md-code-bg"
                style={{ alignSelf: "flex-start", ...frameStyle }}
              >
                {props.format === "svg" ? (
                  <ThreadMarkdownSvg ast={svgDocument?.ast ?? null} tooLong={tooLong} /> // nuko:
                ) : (
                  <ThreadMarkdownImageRequest
                    key={attempt} // nuko:
                    tooLong={tooLong} // nuko:
                    uri={uri}
                    cacheKey={props.cacheKey}
                    onLoad={(size) => {
                      setLoadedKey(props.sourceKey); // nuko:
                      // Only the first decode counts: later loads report the bitmap
                      // downsampled for the current frame (969 vs 970 wide), so keeping
                      // them resizes the frame, which reloads the image, and so on.
                      setDecoded((current) =>
                        current?.sourceKey === props.sourceKey
                          ? current
                          : { sourceKey: props.sourceKey, size },
                      );
                    }} // nuko:
                    onError={() => setFailure({ uri: uri, failed: true })}
                  />
                )}
              </ZoomableImagePressable>
            </MediaActionsMenu>
          </PresentationSource>
        </GalleryPresentationSource>
      )}
      {props.alt ? (
        <Text selectable className="text-xs text-foreground-muted">
          {props.alt}
        </Text>
      ) : null}
    </View>
  );
}

// The tapped copy opens and closes through its own identifier, so a repeated image stays apart;
// only gallery pages without a tapped copy resolve this shared one, to whichever copy is visible.
function GalleryPresentationSource(props: {
  readonly identifier: string | undefined;
  readonly children: ReactElement;
}) {
  return props.identifier === undefined ? (
    props.children
  ) : (
    <PresentationSource identifier={props.identifier} style={{ alignSelf: "flex-start" }}>
      {props.children}
    </PresentationSource>
  );
}

function ThreadMarkdownImageRequest(props: {
  readonly tooLong: boolean; // nuko:
  readonly uri: string;
  readonly cacheKey: string | undefined;
  readonly onLoad: (sourceSize: ImageSize) => void;
  readonly onError: () => void;
}) {
  const [loaded, setLoaded] = useState(false);

  return (
    <>
      <Image
        source={{ uri: props.uri, cacheKey: props.cacheKey }}
        contentFit="contain"
        cachePolicy="memory-disk"
        accessible={false}
        onLoad={(event) => {
          setLoaded(true);
          props.onLoad(event.source);
        }}
        onError={props.onError}
        style={{ width: "100%", height: "100%", opacity: loaded ? 1 : 0 }}
      />
      {loaded ? null : <ThreadMarkdownImageLoading tooLong={props.tooLong} />}
    </>
  );
}

function ThreadMarkdownImageLoading(props: { readonly tooLong: boolean /* nuko: */ }) {
  const gt = useGT(); // nuko:
  return (
    <View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, { alignItems: "center", justifyContent: "center" }]}
    >
      {/* nuko: a download that hangs says so. */}
      {props.tooLong ? (
        <NukoMediaNotice text={gt`The image is taking too long to load.`} />
      ) : (
        <Text className="text-xs text-foreground-muted">
          <T>Loading image…</T>
        </Text>
      )}
    </View>
  );
}

function ThreadMarkdownSvg(props: {
  readonly ast: JsxAST | null;
  readonly tooLong: boolean; // nuko:
}) {
  return props.ast === null ? (
    <ThreadMarkdownImageLoading tooLong={props.tooLong} />
  ) : (
    <SvgAst ast={props.ast} override={{ width: "100%", height: "100%", accessible: false }} />
  );
}

export function ThreadMarkdownImage(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: Extract<
    AssetResource,
    { readonly _tag: "attachment" | "media-file" | "draft-workspace-file" | "tool-output-image" }
  >;
  readonly alt: string | null;
  /** The size its message recorded, used until the asset URL brings the file's own. */
  readonly storedSize?: { readonly width: number; readonly height: number } | undefined;
  readonly srcFragment?: string;
  readonly actionsSource?: MediaActionsSource;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const gt = useGT();
  const withGallery = useFilePreviewGallery();
  const workspaceMutationId = useContext(WorkspaceMutationIdContext);
  const assetUrl = useImageAssetUrlState(
    props.environmentId,
    props.resource,
    props.resource._tag === "media-file" ? workspaceMutationId : undefined,
  );
  const refreshUrl = useRefreshAssetUrl(props.environmentId, props.resource); // nuko:
  const resourceKey =
    props.resource._tag === "attachment"
      ? `attachment:${props.resource.attachmentId}`
      : props.resource._tag === "tool-output-image"
        ? `tool-output:${props.resource.itemId}:${props.resource.index}`
        : `workspace:${props.resource.path}`;
  // The view keeps the first decoded size per key, so a file edited in place needs a
  // new key; a re-signed URL for the same revision must not get one.
  const sourceKey =
    assetUrl._tag === "Success" && assetUrl.fileRevision !== undefined
      ? `${resourceKey}@${assetUrl.fileRevision}`
      : resourceKey;

  return (
    <ThreadMarkdownImageView
      uri={assetUrl._tag === "Success" ? assetUrl.url + (props.srcFragment ?? "") : null}
      cacheKey={
        assetUrl._tag === "Success"
          ? assetImageCacheKey(props.environmentId, props.resource, assetUrl.fileRevision)
          : undefined
      }
      sourceKey={sourceKey}
      // nuko: the fragment is not part of the signed address
      nukoRenewUri={async () => {
        const url = await refreshUrl();
        return url === null ? null : url + (props.srcFragment ?? "");
      }}
      galleryIdentifier={filePreviewSourceIdentifier({
        kind: "image",
        environmentId: props.environmentId,
        resource: props.resource,
      })}
      unavailable={assetUrl._tag === "Failure"}
      unavailableDetail={
        assetUrl._tag === "Failure" && assetUrl.reason === "missing-file-access"
          ? gt`This connection cannot read host files. Pair again with a new link to view it.`
          : undefined
      }
      knownSize={
        (assetUrl._tag === "Success" ? assetUrl.imageDimensions : undefined) ?? props.storedSize
      }
      format={
        (props.resource._tag === "media-file" || props.resource._tag === "draft-workspace-file") &&
        /\.svg$/i.test(props.resource.path)
          ? "svg"
          : undefined
      }
      alt={props.alt}
      actionsSource={props.actionsSource}
      onPressPreview={(source) => {
        const { uri: _uri, ...rest } = source as FilePreviewSource & { uri?: string };
        props.onPressPreview(
          withGallery({
            ...rest,
            gallery: undefined,
            environmentId: props.environmentId,
            resource: props.resource,
            ...(props.srcFragment === undefined ? {} : { srcFragment: props.srcFragment }),
          }),
        );
      }}
    />
  );
}

export function ThreadMarkdownImageUnavailable(props: { readonly alt: string | null }) {
  return (
    <ThreadMarkdownImageView
      uri={null}
      sourceKey="unavailable"
      unavailable
      alt={props.alt}
      onPressPreview={() => undefined}
    />
  );
}
