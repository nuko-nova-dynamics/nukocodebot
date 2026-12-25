import { formatRsiDelta, formatRsiPercent } from "@t3tools/client-runtime/nuko/rsi";
import type { RsiEvalSplit, RsiEvalSuite, RsiHillClimbPoint } from "@t3tools/contracts/nuko/rsi";
import { formatDateTimeShort } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale, Var } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";

const VIEW_WIDTH = 640;
const VIEW_HEIGHT = 180;
const PAD_X = 12;
const PAD_TOP = 14;
const PAD_BOTTOM = 14;
const PLOT_WIDTH = VIEW_WIDTH - PAD_X * 2;
const PLOT_HEIGHT = VIEW_HEIGHT - PAD_TOP - PAD_BOTTOM;

export type RsiHillClimbDotStatus = "passed" | "pending" | "failed";

export interface PlottedHillClimbPoint {
  readonly index: number;
  readonly x: number;
  readonly y: number;
  readonly baselineY: number;
  readonly xPercent: number;
  readonly yPercent: number;
  readonly status: RsiHillClimbDotStatus;
  readonly point: RsiHillClimbPoint;
}

export interface HillClimbSeries {
  readonly sorted: readonly RsiHillClimbPoint[];
  readonly minScore: number;
  readonly maxScore: number;
  readonly ticks: readonly number[];
  readonly baselinePath: string;
  readonly candidatePath: string;
  readonly candidateAreaPath: string;
  readonly plotted: readonly PlottedHillClimbPoint[];
  readonly latestScore: number | null;
  readonly firstBaseline: number | null;
  readonly overallDelta: number | null;
}

interface ChartPoint {
  readonly x: number;
  readonly y: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function classifyHillClimbPointStatus(
  point: RsiHillClimbPoint,
  pendingImprovementIds?: ReadonlySet<string>,
): RsiHillClimbDotStatus {
  if (point.improvementId !== null && pendingImprovementIds?.has(point.improvementId)) {
    return "pending";
  }
  return point.passed ? "passed" : "failed";
}

export function sortHillClimbPoints(
  points: ReadonlyArray<RsiHillClimbPoint>,
): readonly RsiHillClimbPoint[] {
  return points
    .map((point, index) => ({ point, index, time: Date.parse(point.at) }))
    .toSorted((left, right) => {
      const leftFinite = Number.isFinite(left.time);
      const rightFinite = Number.isFinite(right.time);
      if (leftFinite && rightFinite && left.time !== right.time) {
        return left.time - right.time;
      }
      return left.index - right.index;
    })
    .map((entry) => entry.point);
}

function monotoneTangents(points: readonly ChartPoint[]): readonly number[] {
  const count = points.length;
  if (count < 2) return [0];

  const slopes: number[] = [];
  for (let index = 0; index < count - 1; index += 1) {
    const dx = (points[index + 1]?.x ?? 0) - (points[index]?.x ?? 0);
    const dy = (points[index + 1]?.y ?? 0) - (points[index]?.y ?? 0);
    slopes.push(dx === 0 ? 0 : dy / dx);
  }

  const tangents: number[] = Array.from({ length: count }, () => 0);
  tangents[0] = slopes[0] ?? 0;
  tangents[count - 1] = slopes[count - 2] ?? 0;
  for (let index = 1; index < count - 1; index += 1) {
    const previous = slopes[index - 1] ?? 0;
    const next = slopes[index] ?? 0;
    tangents[index] = previous * next <= 0 ? 0 : (previous + next) / 2;
  }

  for (let index = 0; index < count - 1; index += 1) {
    const slope = slopes[index] ?? 0;
    if (slope === 0) {
      tangents[index] = 0;
      tangents[index + 1] = 0;
      continue;
    }
    const a = (tangents[index] ?? 0) / slope;
    const b = (tangents[index + 1] ?? 0) / slope;
    const magnitude = a * a + b * b;
    if (magnitude > 9) {
      const scale = 3 / Math.sqrt(magnitude);
      tangents[index] = scale * a * slope;
      tangents[index + 1] = scale * b * slope;
    }
  }

  return tangents;
}

function buildSmoothCurvePath(points: readonly ChartPoint[]): string {
  const first = points[0];
  if (first === undefined || points.length < 2) return "";
  const tangents = monotoneTangents(points);
  let path = `M${first.x.toFixed(2)},${first.y.toFixed(2)}`;
  for (let index = 0; index < points.length - 1; index += 1) {
    const from = points[index];
    const to = points[index + 1];
    if (from === undefined || to === undefined) continue;
    const dx = to.x - from.x;
    const c1x = from.x + dx / 3;
    const c1y = from.y + ((tangents[index] ?? 0) * dx) / 3;
    const c2x = to.x - dx / 3;
    const c2y = to.y - ((tangents[index + 1] ?? 0) * dx) / 3;
    path += ` C${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${to.x.toFixed(2)},${to.y.toFixed(2)}`;
  }
  return path;
}

function buildLinearPath(points: readonly ChartPoint[]): string {
  const first = points[0];
  if (first === undefined || points.length < 2) return "";
  let path = `M${first.x.toFixed(2)},${first.y.toFixed(2)}`;
  for (let index = 1; index < points.length; index += 1) {
    const point = points[index];
    if (point === undefined) continue;
    path += ` L${point.x.toFixed(2)},${point.y.toFixed(2)}`;
  }
  return path;
}

function computeScoreDomain(points: readonly RsiHillClimbPoint[]): {
  readonly minScore: number;
  readonly maxScore: number;
  readonly ticks: readonly number[];
} {
  if (points.length === 0) {
    return { minScore: 0, maxScore: 1, ticks: [0, 0.25, 0.5, 0.75, 1] };
  }
  let rawMin = 1;
  let rawMax = 0;
  for (const point of points) {
    const candidate = clamp01(point.score);
    const baseline = clamp01(point.baselineScore);
    rawMin = Math.min(rawMin, candidate, baseline);
    rawMax = Math.max(rawMax, candidate, baseline);
  }
  let minScore = Math.max(0, Math.floor((rawMin - 0.05) * 10) / 10);
  let maxScore = Math.min(1, Math.ceil((rawMax + 0.05) * 10) / 10);
  if (maxScore - minScore < 0.2) {
    const center = (minScore + maxScore) / 2;
    minScore = Math.max(0, Math.round((center - 0.1) * 10) / 10);
    maxScore = Math.min(1, Math.round((minScore + 0.2) * 10) / 10);
    if (maxScore - minScore < 0.2) {
      minScore = Math.max(0, Math.round((maxScore - 0.2) * 10) / 10);
    }
  }
  const step = (maxScore - minScore) / 4;
  const ticks = [0, 1, 2, 3, 4].map((index) => Math.round((minScore + step * index) * 1000) / 1000);
  return { minScore, maxScore, ticks };
}

function scoreToY(score: number, minScore: number, maxScore: number): number {
  const span = maxScore - minScore;
  const normalized = span <= 0 ? 0.5 : (clamp01(score) - minScore) / span;
  return PAD_TOP + (1 - normalized) * PLOT_HEIGHT;
}

export function computeHillClimbSeries(
  points: ReadonlyArray<RsiHillClimbPoint>,
  pendingImprovementIds?: ReadonlySet<string>,
): HillClimbSeries {
  const sorted = sortHillClimbPoints(points);
  const { minScore, maxScore, ticks } = computeScoreDomain(sorted);

  const count = sorted.length;
  const plotted: PlottedHillClimbPoint[] = sorted.map((point, index) => {
    const x = count <= 1 ? PAD_X + PLOT_WIDTH / 2 : PAD_X + (index / (count - 1)) * PLOT_WIDTH;
    const y = scoreToY(point.score, minScore, maxScore);
    const baselineY = scoreToY(point.baselineScore, minScore, maxScore);
    return {
      index,
      x,
      y,
      baselineY,
      xPercent: (x / VIEW_WIDTH) * 100,
      yPercent: (y / VIEW_HEIGHT) * 100,
      status: classifyHillClimbPointStatus(point, pendingImprovementIds),
      point,
    };
  });

  const candidatePath = buildSmoothCurvePath(plotted.map((entry) => ({ x: entry.x, y: entry.y })));
  const baselinePath = buildLinearPath(
    plotted.map((entry) => ({ x: entry.x, y: entry.baselineY })),
  );
  const firstPoint = plotted[0];
  const lastPoint = plotted.at(-1);
  const candidateAreaPath =
    candidatePath !== "" && firstPoint !== undefined && lastPoint !== undefined
      ? `${candidatePath} L${lastPoint.x.toFixed(2)},${(PAD_TOP + PLOT_HEIGHT).toFixed(2)} L${firstPoint.x.toFixed(2)},${(PAD_TOP + PLOT_HEIGHT).toFixed(2)} Z`
      : "";

  const first = sorted[0] ?? null;
  const latest = sorted.at(-1) ?? null;
  const latestScore = latest === null ? null : latest.score;
  const firstBaseline = first === null ? null : first.baselineScore;
  const overallDelta =
    latest === null || first === null
      ? null
      : sorted.length >= 2
        ? Math.round((latest.score - first.baselineScore) * 1000) / 1000
        : latest.deltaScore;

  return {
    sorted,
    minScore,
    maxScore,
    ticks,
    baselinePath,
    candidatePath,
    candidateAreaPath,
    plotted,
    latestScore,
    firstBaseline,
    overallDelta,
  };
}

const DOT_FILL_BY_STATUS: Record<RsiHillClimbDotStatus, string> = {
  passed: "var(--success)",
  pending: "var(--warning)",
  failed: "var(--destructive)",
};

const DOT_CLASS_BY_STATUS: Record<RsiHillClimbDotStatus, string> = {
  passed: "bg-success",
  pending: "bg-warning",
  failed: "bg-destructive",
};

const STATUS_TEXT_CLASS: Record<RsiHillClimbDotStatus, string> = {
  passed: "text-success-foreground",
  pending: "text-warning-foreground",
  failed: "text-destructive-foreground",
};

function deltaToneClass(delta: number | null): string {
  if (delta === null || !Number.isFinite(delta) || Math.round(delta * 1000) === 0) {
    return "text-muted-foreground";
  }
  return delta > 0 ? "text-success-foreground" : "text-destructive-foreground";
}

function suiteText(suite: RsiEvalSuite, gt: ReturnType<typeof useGT>): string {
  switch (suite) {
    case "memory":
      return gt`Memory`;
    case "dreaming":
      return gt`Dreaming`;
    case "knowledge":
      return gt`Knowledge`;
    case "behavior":
      return gt`Behavior`;
    case "software":
      return gt`Software`;
    case "autonomy":
      return gt`Autonomy`;
    case "efficiency":
      return gt`Efficiency`;
    case "all":
      return gt`All suites`;
  }
}

function splitText(split: RsiEvalSplit, gt: ReturnType<typeof useGT>): string {
  return split === "holdout" ? gt`Holdout` : gt`Train`;
}

function dotStatusText(status: RsiHillClimbDotStatus, gt: ReturnType<typeof useGT>): string {
  switch (status) {
    case "passed":
      return gt`Passed`;
    case "pending":
      return gt`Pending`;
    case "failed":
      return gt`Failed`;
  }
}

export interface RsiHillClimbChartProps {
  readonly points: ReadonlyArray<RsiHillClimbPoint>;
  readonly pendingImprovementIds?: ReadonlySet<string>;
  readonly className?: string;
}

/**
 * Responsive SVG hill-climbing chart showing baseline (dashed) vs candidate (solid) evaluation
 * scores over time, with passed/pending/failed status dots and interactive hover tooltips.
 */
export function RsiHillClimbChart({
  points,
  pendingImprovementIds,
  className,
}: RsiHillClimbChartProps) {
  const gt = useGT();
  const locale = useLocale();
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const series = computeHillClimbSeries(points, pendingImprovementIds);
  const activePoint =
    hoveredIndex !== null && hoveredIndex < series.plotted.length
      ? (series.plotted[hoveredIndex] ?? null)
      : null;

  const formatTimestamp = (iso: string) => formatDateTimeShort(iso, undefined, true, locale);

  return (
    <div
      className={cn(
        "flex flex-col gap-3 rounded-xl border border-border/55 bg-foreground/[0.02] p-3.5 dark:bg-white/[0.025]",
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <h4 className="text-xs font-semibold text-foreground">
              <T>Hill-climbing trajectory</T>
            </h4>
            {series.sorted.length > 0 ? (
              <span className="text-2xs text-muted-foreground tabular-nums">
                {series.sorted.length === 1
                  ? gt`1 evaluation`
                  : gt`${{ count: series.sorted.length }} evaluations`}
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-2xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden
                className="inline-block w-3.5 border-t border-dashed border-muted-foreground/75"
              />
              <T>Baseline</T>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden className="inline-block h-0.5 w-3.5 rounded-full bg-info" />
              <T>Candidate</T>
            </span>
            <span className="inline-flex items-center gap-1">
              <span aria-hidden className="size-1.5 rounded-full bg-success" />
              <T>Passed</T>
            </span>
            <span className="inline-flex items-center gap-1">
              <span aria-hidden className="size-1.5 rounded-full bg-warning" />
              <T>Pending</T>
            </span>
            <span className="inline-flex items-center gap-1">
              <span aria-hidden className="size-1.5 rounded-full bg-destructive" />
              <T>Failed</T>
            </span>
          </div>
        </div>

        <div className="flex items-baseline gap-2">
          <span className="text-lg font-semibold tabular-nums text-foreground">
            {formatRsiPercent(series.latestScore)}
          </span>
          {series.overallDelta !== null ? (
            <span
              className={cn(
                "rounded-md bg-foreground/[0.04] px-1.5 py-0.5 text-xs font-medium tabular-nums dark:bg-white/[0.06]",
                deltaToneClass(series.overallDelta),
              )}
            >
              {formatRsiDelta(series.overallDelta, gt`no measurable change`)}
            </span>
          ) : null}
        </div>
      </div>

      {series.sorted.length === 0 ? (
        <div className="flex h-44 flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-border/60 bg-background/40 px-4 text-center">
          <p className="text-xs font-medium text-foreground/85">
            <T>No evaluation runs recorded yet</T>
          </p>
          <p className="max-w-sm text-2xs text-muted-foreground">
            <T>Run an evaluation suite to establish a baseline and track score gains over time.</T>
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <div className="flex gap-2">
            <div aria-hidden className="relative h-44 w-9 shrink-0">
              {series.ticks.map((tick) => {
                const y = scoreToY(tick, series.minScore, series.maxScore);
                return (
                  <span
                    key={tick}
                    className="absolute right-0 -translate-y-1/2 text-3xs text-muted-foreground tabular-nums"
                    style={{ top: `${(y / VIEW_HEIGHT) * 100}%` }}
                  >
                    {formatRsiPercent(tick)}
                  </span>
                );
              })}
            </div>

            <div
              className="relative h-44 min-w-0 flex-1"
              onMouseLeave={() => setHoveredIndex(null)}
            >
              <svg
                role="img"
                aria-label={gt`Evaluation score trajectory over time`}
                className="h-full w-full overflow-visible"
                viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
                preserveAspectRatio="none"
              >
                <defs>
                  <linearGradient id="rsi-hill-climb-fill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="var(--info)" stopOpacity="0.20" />
                    <stop offset="100%" stopColor="var(--info)" stopOpacity="0.01" />
                  </linearGradient>
                </defs>

                {series.ticks.map((tick) => {
                  const y = scoreToY(tick, series.minScore, series.maxScore);
                  return (
                    <line
                      key={tick}
                      x1={PAD_X}
                      x2={VIEW_WIDTH - PAD_X}
                      y1={y}
                      y2={y}
                      stroke="currentColor"
                      strokeWidth={1}
                      className="text-border/60"
                      vectorEffect="non-scaling-stroke"
                    />
                  );
                })}

                {series.plotted.length === 1 && series.plotted[0] !== undefined ? (
                  <>
                    <line
                      x1={PAD_X}
                      x2={VIEW_WIDTH - PAD_X}
                      y1={series.plotted[0].baselineY}
                      y2={series.plotted[0].baselineY}
                      stroke="currentColor"
                      strokeWidth={1.5}
                      strokeDasharray="4 4"
                      className="text-muted-foreground/75"
                      vectorEffect="non-scaling-stroke"
                    />
                    <line
                      x1={series.plotted[0].x}
                      x2={series.plotted[0].x}
                      y1={series.plotted[0].baselineY}
                      y2={series.plotted[0].y}
                      stroke="var(--info)"
                      strokeWidth={2}
                      vectorEffect="non-scaling-stroke"
                    />
                  </>
                ) : (
                  <>
                    {series.candidateAreaPath !== "" ? (
                      <path d={series.candidateAreaPath} fill="url(#rsi-hill-climb-fill)" />
                    ) : null}
                    {series.baselinePath !== "" ? (
                      <path
                        d={series.baselinePath}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={1.5}
                        strokeDasharray="4 4"
                        className="text-muted-foreground/75"
                        vectorEffect="non-scaling-stroke"
                      />
                    ) : null}
                    {series.candidatePath !== "" ? (
                      <path
                        d={series.candidatePath}
                        fill="none"
                        stroke="var(--info)"
                        strokeWidth={2}
                        vectorEffect="non-scaling-stroke"
                      />
                    ) : null}
                  </>
                )}

                {activePoint !== null ? (
                  <line
                    x1={activePoint.x}
                    x2={activePoint.x}
                    y1={PAD_TOP}
                    y2={PAD_TOP + PLOT_HEIGHT}
                    stroke="currentColor"
                    strokeWidth={1}
                    className="text-muted-foreground/50"
                    vectorEffect="non-scaling-stroke"
                  />
                ) : null}
              </svg>

              {/* Interactive dot overlay positioned in CSS percentage space so circles never distort under preserveAspectRatio="none". */}
              {series.plotted.map((entry) => {
                const isActive = hoveredIndex === entry.index;
                const summaryLine = gt`${{ suite: suiteText(entry.point.suite, gt) }} (${{ split: splitText(entry.point.split, gt) }}): ${{ baseline: formatRsiPercent(entry.point.baselineScore) }} to ${{ candidate: formatRsiPercent(entry.point.score) }} (${{ delta: formatRsiDelta(entry.point.deltaScore, gt`no measurable change`) }})`;
                return (
                  <button
                    key={`${entry.point.at}:${entry.index}`}
                    type="button"
                    aria-label={summaryLine}
                    onMouseEnter={() => setHoveredIndex(entry.index)}
                    onFocus={() => setHoveredIndex(entry.index)}
                    onBlur={() =>
                      setHoveredIndex((current) => (current === entry.index ? null : current))
                    }
                    className="group absolute -translate-x-1/2 -translate-y-1/2 flex size-5 cursor-pointer items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    style={{
                      left: `${entry.xPercent}%`,
                      top: `${entry.yPercent}%`,
                    }}
                  >
                    <svg className="size-3.5 overflow-visible" viewBox="0 0 14 14" aria-hidden>
                      <title>{summaryLine}</title>
                      <circle
                        cx={7}
                        cy={7}
                        r={isActive ? 5 : 3.5}
                        fill={DOT_FILL_BY_STATUS[entry.status]}
                        stroke="var(--background)"
                        strokeWidth={1.75}
                      />
                    </svg>
                  </button>
                );
              })}

              {activePoint !== null ? (
                <div
                  className="surface-glass pointer-events-none absolute top-2 z-10 min-w-44 rounded-lg border border-border/60 px-2.5 py-2 text-2xs shadow-lg"
                  style={
                    activePoint.xPercent > 58
                      ? { right: `${Math.max(2, 100 - activePoint.xPercent + 3)}%` }
                      : { left: `${Math.max(2, activePoint.xPercent + 3)}%` }
                  }
                >
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      {suiteText(activePoint.point.suite, gt)}
                    </span>
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 font-medium",
                        STATUS_TEXT_CLASS[activePoint.status],
                      )}
                    >
                      <span
                        aria-hidden
                        className={cn(
                          "size-1.5 rounded-full",
                          DOT_CLASS_BY_STATUS[activePoint.status],
                        )}
                      />
                      {dotStatusText(activePoint.status, gt)}
                    </span>
                  </div>
                  <div className="mb-1 text-3xs text-muted-foreground">
                    {formatTimestamp(activePoint.point.at)} ·{" "}
                    {splitText(activePoint.point.split, gt)}
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-muted-foreground">
                      <T>Baseline</T>
                    </span>
                    <span className="tabular-nums text-foreground">
                      {formatRsiPercent(activePoint.point.baselineScore)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-muted-foreground">
                      <T>Candidate</T>
                    </span>
                    <span className="font-medium tabular-nums text-foreground">
                      {formatRsiPercent(activePoint.point.score)}
                    </span>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-3 border-t border-border/50 pt-1">
                    <span className="text-muted-foreground">
                      <T>Delta</T>
                    </span>
                    <span
                      className={cn(
                        "font-medium tabular-nums",
                        deltaToneClass(activePoint.point.deltaScore),
                      )}
                    >
                      {formatRsiDelta(activePoint.point.deltaScore, gt`no measurable change`)}
                    </span>
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          {series.sorted.length === 1 && series.sorted[0] !== undefined ? (
            <p className="pl-11 text-2xs text-muted-foreground">
              <T>
                Single data point at <Var>{formatTimestamp(series.sorted[0].at)}</Var>: baseline{" "}
                <Var>{formatRsiPercent(series.sorted[0].baselineScore)}</Var>, candidate{" "}
                <Var>{formatRsiPercent(series.sorted[0].score)}</Var> (
                <Var>{formatRsiDelta(series.sorted[0].deltaScore, gt`no measurable change`)}</Var>).
                Run another evaluation to plot progression.
              </T>
            </p>
          ) : (
            <div aria-hidden className="flex justify-between pl-11 text-3xs text-muted-foreground">
              <span>
                {series.sorted[0] === undefined ? "" : formatTimestamp(series.sorted[0].at)}
              </span>
              <span>
                {series.sorted.length >= 3
                  ? formatTimestamp(series.sorted[Math.floor(series.sorted.length / 2)]?.at ?? "")
                  : ""}
              </span>
              <span>
                {series.sorted.at(-1) === undefined
                  ? ""
                  : formatTimestamp(series.sorted.at(-1)?.at ?? "")}
              </span>
            </div>
          )}

          <div className="sr-only">
            <table>
              <caption>
                <T>Hill-climbing evaluation trajectory</T>
              </caption>
              <thead>
                <tr>
                  <th scope="col">
                    <T>Time</T>
                  </th>
                  <th scope="col">
                    <T>Suite</T>
                  </th>
                  <th scope="col">
                    <T>Split</T>
                  </th>
                  <th scope="col">
                    <T>Baseline</T>
                  </th>
                  <th scope="col">
                    <T>Candidate</T>
                  </th>
                  <th scope="col">
                    <T>Delta</T>
                  </th>
                  <th scope="col">
                    <T>Status</T>
                  </th>
                </tr>
              </thead>
              <tbody>
                {series.plotted.map((entry) => (
                  <tr key={`${entry.point.at}:${entry.index}`}>
                    <th scope="row">{formatTimestamp(entry.point.at)}</th>
                    <td>{suiteText(entry.point.suite, gt)}</td>
                    <td>{splitText(entry.point.split, gt)}</td>
                    <td>{formatRsiPercent(entry.point.baselineScore)}</td>
                    <td>{formatRsiPercent(entry.point.score)}</td>
                    <td>{formatRsiDelta(entry.point.deltaScore, gt`no measurable change`)}</td>
                    <td>{dotStatusText(entry.status, gt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
