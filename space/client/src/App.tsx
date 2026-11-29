import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
createChart,
createSeriesMarkers,
CandlestickSeries,
HistogramSeries,
LineSeries,
LineStyle,
type IChartApi,
type IPriceLine,
type ISeriesApi,
type Logical,
type LogicalRange,
type MouseEventParams,
type SeriesMarker,
type SeriesType,
type Time,
type UTCTimestamp,
} from "lightweight-charts";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type Overview = ApiResponse<typeof api, "getOverview">;
type WatchItem = Overview["items"][number];
type ChartData = ApiResponse<typeof api, "getChart">;

// Longbridge built-in groups are not display sections in the watchlist.
// Older syncs stored group names like "all" on most rows, so anything
// under a system name counts as ungrouped until a fresh sync assigns the
// user's custom groups.
const SYSTEM_GROUP_NAMES = new Set([
  "all",
  "us",
  "hk",
  "funds",
  "va",
  "holdings",
]);
// The two synced Longbridge groups are PERMANENT tabs (user, 2026-11-27:
// 无论增删股票都不应该消失）: their sections are always built — 主要持仓
// first, 观察持仓 second — and never filtered out, even at zero members
// (e.g. right after every stock leaves 主要持仓， or before the first
// sync). Deleting a stock or syncing can empty a group, never remove it.
const PERMANENT_GROUP_NAMES = ["主要持仓", "观察持仓"] as const;
type Candle = ChartData["candles"][number];

// Only the periods the user currently wants are shown and fetched: day and
// week. There is no standalone intraday tab anymore — today's intraday line
// is embedded as a panel inside the day view. The minute/month/year periods
// stay available in the server's ingest path (old cached rows are kept) but
// are no longer offered in the UI or pulled on refresh.
const PERIODS = [
  { key: "day", label: "日K" },
  { key: "week", label: "周K" },
] as const;
type PeriodKey = (typeof PERIODS)[number]["key"];

// Day chart default visible window: ~126 trading days ≈ the last six
// months (user, 2026-11-27). The full history (~500 candles) stays loaded;
// this only sets the initial viewport, right-aligned on the newest candle.
const DAY_DEFAULT_VISIBLE_BARS = 126;

// Shared price-axis width for the stacked charts (今日分时 panel above,
// 日K/周K candles below) and for the thermometer chart's RIGHT axis under
// the candles (user, 2026-11-28: 温度计左右坐标调换 — the thermometer
// started the day on a left axis and the user swapped it to the right
// once it became a standalone chart). Each chart
// used to auto-size its axis to its own longest label — percent labels
// on the intraday panel, price labels on the candle chart — so the plot
// areas ended at different x positions and their frames visibly
// misaligned (user, 2026-11-27). Pinning every axis to the same
// minimumWidth makes the plot areas share the exact same right edge,
// and the intraday panel is additionally shifted right by this width
// (it has no left axis of its own) so the LEFT edges coincide too —
// all three plot areas span the same [62, width − 62] band (user,
// 2026-11-28: 分时图跟日K线、温度计对齐）. Every chart's left price
// scale is hidden and its element inset by this width instead, leaving
// the same blank left column on all three; the thermometer's real axis
// sits on the right at the same pinned width, and its control stack
// lives inside that blank left column, vertically centered on the
// thermometer chart's height. The axis font is 10px (see the layout options of both
// charts) and 62px fits the longest realistic label at that size
// without truncation: a five-figure price with decimals ("90000.00",
// BTC) or the latest-price tag ("61459.61") on the candle axis, a
// percent move ("+2.50%") on the intraday axis, and the thermometer's
// "42.85%" last-value tag on its right axis, each with the library's ~14px of
// border/tick/padding overhead to spare. (Narrowed from 76px at 11px
// per the user, 2026-11-27: the axis was crowding the plot.)
const CHART_AXIS_WIDTH = 62;

// Crosshair value tags on the right axis (user, 2026-11-28: 拖动历史
// 数据显示的 746.040 和 52.29%，底色从黑色改成浅黄色，并用一样的虚线
// 围绕一圈）. The library draws its crosshair axis labels on canvas
// with a solid dark fill and offers no border control, so on all three
// charts the native horizontal-line label is switched off
// (crosshair.horzLine.labelVisible: false) and an HTML tag takes its
// place: light-yellow fill, dark text, and a 1px dashed border in the
// crosshair line's own gray (#9598A1, the library default the dashed
// crosshair lines already use). The text comes from the series' own
// price formatter, so it is byte-identical to the native label it
// replaces (746.040 on the candles, 52.29% on the thermometer,
// +x.xx% on the intraday panel). Direct interaction drives a chart's
// tag from its crosshair-move events; the position the cross-chart
// sync sets on the other chart is placed by the sync wiring itself,
// because the library emits no event for synthetic positions.
// The at-rest last-value tags (red price tag, green temperature tag)
// are series labels, not crosshair labels, and stay untouched.
const CROSSHAIR_TAG_BG = "#fff59d";
const CROSSHAIR_TAG_TEXT = "#131722";
const CROSSHAIR_TAG_BORDER = "1px dashed #9598A1";
const CROSSHAIR_TAG_HEIGHT = 18;

/** Shared inline style for a crosshair value tag; the mount-effect
 * handler only moves it (top / opacity / textContent) via the ref. */
const crosshairTagStyle: CSSProperties = {
  width: CHART_AXIS_WIDTH,
  height: CROSSHAIR_TAG_HEIGHT,
  top: 0,
  opacity: 0,
  backgroundColor: CROSSHAIR_TAG_BG,
  color: CROSSHAIR_TAG_TEXT,
  border: CROSSHAIR_TAG_BORDER,
  borderRadius: 3,
  fontSize: 11,
  fontWeight: 600,
  transform: "translateY(-50%)",
  transition: "opacity 80ms linear",
};

/**
 * Positions one chart's HTML crosshair tag (see CROSSHAIR_TAG_*
 * above): text set by the caller (already formatted by the series'
 * own price formatter — exactly the native label's text), vertically
 * centered on y and clamped inside the pane.
 */
function positionCrosshairTag(
  chart: IChartApi,
  el: HTMLDivElement,
  text: string,
  y: number,
): void {
  el.textContent = text;
  const paneH = chart.panes()[0]?.getHeight() ?? 0;
  const half = CROSSHAIR_TAG_HEIGHT / 2;
  const clamped =
    paneH > CROSSHAIR_TAG_HEIGHT
      ? Math.max(half, Math.min(y, paneH - half))
      : y;
  el.style.top = `${clamped}px`;
  el.style.opacity = "1";
}

/**
 * Shows one chart's HTML crosshair tag for a known VALUE (the
 * cross-chart sync path): the y comes from the series' own price →
 * coordinate conversion. A null value or an unconvertible one hides
 * the tag instead.
 *
 * This entry point exists because the library emits NO
 * crosshair-move event for positions set via setCrosshairPosition
 * (its synthetic-position path skips the event), so the synced
 * chart's tag can never be driven by that chart's own subscription —
 * the sync code that sets the position must place the tag itself.
 */
function showCrosshairTagForValue(
  chart: IChartApi,
  series: () => ISeriesApi<SeriesType> | null,
  tag: () => HTMLDivElement | null,
  value: number | null,
): void {
  const el = tag();
  if (!el) return;
  const s = series();
  if (!s || value == null || !Number.isFinite(value)) {
    el.style.opacity = "0";
    return;
  }
  let y: number | null = null;
  try {
    y = s.priceToCoordinate(value);
  } catch {
    y = null;
  }
  if (y == null) {
    el.style.opacity = "0";
    return;
  }
  positionCrosshairTag(chart, el, s.priceFormatter().format(value), y);
}

// Snapped horizontal crosshair line for the candle / thermometer pair
// (user, 2026-11-28: 为什么我在日K线上面拖动价格，标签不是跳转到K线
// 上面的，而是虚线在下方？). The library's native horzLine follows the
// pointer's free Y, so while dragging across the candles the dashed
// line floated wherever the finger happened to be — visibly BELOW the
// candle the yellow tag was quoting (the tag read the hovered bar's
// price level, the line sat at finger height). Both pair charts
// therefore switch the native horzLine OFF (visible: false; its label
// was already off) and draw the horizontal line as a dashed price line
// on the chart's main series, repositioned by the same code — and from
// the same VALUE — that places the yellow tag: the hovered time's own
// value (candle close above, temperature below). Line and tag are set
// from one variable in both the direct handler and the cross-chart
// sync, so they cannot drift apart again, and the line lands exactly
// on the candle / temperature point at the dragged time, in sync with
// the other chart's line and tag. The native vertLine (and its time
// label) is untouched. The intraday panel keeps the free native line:
// there the tag reads the pointer's own Y too, so the pair already
// agrees, and a minute line has no single "bar value" to snap to.
const SNAP_LINE_COLOR = "#9598A1";

/** Lazily-created dashed price line standing in for one pair chart's
 * native crosshair horzLine (see SNAP_LINE_COLOR above). The series
 * effect recreates the series on every data / toggle change, which
 * destroys the old series' price lines with it, so the state remembers
 * which series instance its line belongs to and drops the stale handle
 * untouched when the instance changes. */
interface SnapLineState {
  series: ISeriesApi<SeriesType> | null;
  line: IPriceLine | null;
}

/**
 * Moves one pair chart's snapped horizontal line to VALUE (the hovered
 * time's candle close / temperature), or hides it for a null value.
 * Called with the same value that places the chart's yellow tag, from
 * both the direct-interaction handler and the cross-chart sync.
 */
function placeSnapLine(
  snap: SnapLineState,
  series: ISeriesApi<SeriesType> | null,
  value: number | null,
): void {
  if (!series) {
    snap.series = null;
    snap.line = null;
    return;
  }
  if (snap.series !== series) {
    // The old line died with the old series instance; never touch it.
    snap.series = series;
    snap.line = null;
  }
  if (value == null || !Number.isFinite(value)) {
    snap.line?.applyOptions({ lineVisible: false });
    return;
  }
  if (!snap.line) {
    snap.line = series.createPriceLine({
      price: value,
      color: SNAP_LINE_COLOR,
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: false,
      title: "",
    });
    return;
  }
  snap.line.applyOptions({ price: value, lineVisible: true });
}

/**
 * Builds the crosshair-move handler that drives one chart's HTML
 * crosshair tag (see CROSSHAIR_TAG_* above) for DIRECT interaction
 * with that chart: the value comes from the series' own coordinate
 * conversion at the crosshair's y, formatted by the series' own
 * price formatter. Anything else — pointer left, crosshair cleared,
 * series mid-rebuild — hides the tag. (The SYNCED position on the
 * other chart is placed by showCrosshairTagForValue from the sync
 * wiring, since programmatic sets emit no event.)
 */
function makeCrosshairTagHandler(
  chart: IChartApi,
  series: () => ISeriesApi<SeriesType> | null,
  tag: () => HTMLDivElement | null,
): (param: MouseEventParams<Time>) => void {
  return (param) => {
    const el = tag();
    if (!el) return;
    const s = series();
    const y = param.point?.y ?? null;
    if (!s || param.time === undefined || y == null) {
      el.style.opacity = "0";
      return;
    }
    let value: number | null = null;
    try {
      value = s.coordinateToPrice(y);
    } catch {
      value = null;
    }
    if (value == null || !Number.isFinite(value)) {
      el.style.opacity = "0";
      return;
    }
    positionCrosshairTag(chart, el, s.priceFormatter().format(value), y);
  };
}

/**
 * Half-blank pan clamp (user, 2026-11-28: 往左拉动图表，最多空白
 * 区域只有一半）: dragging a chart left shoves the data toward the
 * left edge and opens blank space on the right of the last bar. That
 * blank may take at most half the visible width — equivalently, the
 * range's right end may overshoot the last bar's index by at most
 * half the visible bar count. Past that the range is shifted back,
 * width untouched (zoom level preserved), so the view stops dead at
 * the half-blank position; dragging back right and normal browsing
 * are unaffected (the clamp only ever pulls `to` down). Shared by
 * the pair charts' range sync, the manual drag wiring below, and
 * the intraday panel.
 */
function clampHalfBlankRange(
  range: LogicalRange,
  barCount: number,
): LogicalRange {
  if (!barCount || barCount <= 0) return range;
  const width = range.to - range.from;
  if (!(width > 0)) return range;
  const maxTo = barCount - 1 + width / 2;
  if (range.to <= maxTo + 1e-9) return range;
  const shift = range.to - maxTo;
  return {
    from: (range.from - shift) as Logical,
    to: maxTo as Logical,
  };
}

interface ClampedDragOptions {
  /** The visible logical range the drag starts from / reads. */
  getRange: () => LogicalRange | null;
  /** Applies a (already clamped) range. */
  setRange: (range: LogicalRange) => void;
  /** Bars on the chart's time scale, for the half-blank clamp. */
  getBarCount: () => number;
  /** Plot width in px (the time scale's width), for px→bar math. */
  getPlotWidth: () => number;
  /** Height of the time-axis strip at the element's bottom: drags
   * starting there belong to the library's axis scaling, not to
   * scrolling (0 when the chart hides its time axis). Drags starting
   * on the right price-axis strip are likewise left to the library. */
  bottomStripPx?: number;
  /** Called on every pointerdown that may start a drag. */
  onGestureStart?: () => void;
  /** Consulted once per gesture, at the first move: returning false
   * makes the whole gesture a non-scroll (the touch long-press
   * crosshair tracking mode — see the wiring in the chart effects).
   * Receives the gesture's pointer type: mouse drags always scroll
   * (the library sets the crosshair on pressed mouse moves too, so
   * a crosshair event proves nothing there). */
  shouldScroll?: (pointerType: string) => boolean;
}

/**
 * Manual horizontal drag scrolling with the half-blank clamp built
 * into every move (user, 2026-11-28: 推到一半的时候，再往左推一下，
 * 就会出现图片，一会儿又复原了到一半）. The chart library's own
 * drag CANNOT be clamped from outside: its time-scale scroll math
 * recomputes the offset on every move event from a snapshot taken
 * at the gesture's start (rightOffset = gesture-start offset +
 * total displacement), so a correction applied through
 * setVisibleLogicalRange while the finger is down is overwritten by
 * the very next move event. The dragged chart sailed on to the
 * library's internal bound — only ~2 bars left visible; the user's
 * screenshot shows exactly that: the candle pane empty but for a
 * sliver while the synced thermometer, which only ever received the
 * clamped range, sat correctly at half blank — and only when the
 * finger lifted did the subscription clamp get the final word and
 * the chart snap back to half （一会儿又复原）. So the charts are
 * created with the library's drag scrolling off (handleScroll's
 * pressedMouseMove / horzTouchDrag / vertTouchDrag; wheel scrolling
 * and pinch / axis scaling stay with the library, backstopped by
 * the range-subscription clamp) and this wiring drives the visible
 * range itself from pointer events, running every candidate range
 * through clampHalfBlankRange BEFORE it is set: an overshoot state
 * is never handed to the chart, so it can never be painted, however
 * far or fast the drag goes. A flick keeps the library's kinetic
 * feel: the release velocity glides on a decaying rAF tail through
 * the same clamped setter and stops dead at the boundary.
 *
 * The library keeps the rest of the gesture: on mouse drags its
 * pressed-move handler still sets the crosshair position (that call
 * is not gated by the scroll options), and on touch the long-press
 * tracking mode still moves the crosshair without scrolling — the
 * chart effects detect it (a crosshair-move event with a time
 * arrives while the finger is held still, before any drag move)
 * and report it through shouldScroll so this wiring stands down
 * for that gesture. The element needs `touch-action: none` so the
 * browser never takes the gesture over as a page scroll.
 */
function attachClampedDrag(
  el: HTMLElement,
  opts: ClampedDragOptions,
): () => void {
  let drag: {
    pointerId: number;
    pointerType: string;
    startX: number;
    startRange: LogicalRange;
    decided: boolean;
    scrolling: boolean;
    movedPx: number;
    samples: { t: number; shift: number }[];
  } | null = null;
  let activePointers = 0;
  let kineticRaf = 0;

  const stopKinetic = () => {
    if (kineticRaf) cancelAnimationFrame(kineticRaf);
    kineticRaf = 0;
  };

  const startKinetic = (velocityBarsPerMs: number, fromRange: LogicalRange) => {
    stopKinetic();
    let last = performance.now();
    let range = fromRange;
    let v = velocityBarsPerMs;
    const step = (now: number) => {
      kineticRaf = 0;
      const dt = Math.min(100, now - last);
      last = now;
      if (dt <= 0) {
        kineticRaf = requestAnimationFrame(step);
        return;
      }
      const shift = v * dt;
      v *= Math.pow(0.997, dt);
      const candidate = clampHalfBlankRange(
        {
          from: (range.from + shift) as Logical,
          to: (range.to + shift) as Logical,
        },
        opts.getBarCount(),
      );
      const moved =
        Math.abs(candidate.from - range.from) > 1e-9 ||
        Math.abs(candidate.to - range.to) > 1e-9;
      if (moved) {
        range = candidate;
        try {
          opts.setRange(candidate);
        } catch {
          return; // chart disposed mid-glide
        }
      }
      const plotWidth = opts.getPlotWidth();
      const widthBars = range.to - range.from;
      const barSpacingPx = widthBars > 0 ? plotWidth / widthBars : 0;
      const minV = barSpacingPx > 0 ? 0.15 / barSpacingPx : 0;
      // Stop at the clamp boundary (a push that no longer moves the
      // range) or when the glide decays to the library's own
      // minimum kinetic speed.
      if (!moved || Math.abs(v) < minV) return;
      kineticRaf = requestAnimationFrame(step);
    };
    kineticRaf = requestAnimationFrame(step);
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    activePointers += 1;
    stopKinetic();
    if (activePointers > 1) {
      // A second finger means pinch zoom — the library's gesture,
      // not this wiring's. Abandon any drag in progress.
      drag = null;
      return;
    }
    opts.onGestureStart?.();
    const rect = el.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;
    const plotWidth = opts.getPlotWidth();
    if (
      plotWidth > 0 &&
      (localX > plotWidth || localY > rect.height - (opts.bottomStripPx ?? 0))
    ) {
      // Started on the right price axis or the time-axis strip:
      // the library's axis scaling owns those drags.
      drag = null;
      return;
    }
    const startRange = opts.getRange();
    if (!startRange) {
      drag = null;
      return;
    }
    drag = {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      startX: e.clientX,
      startRange,
      decided: false,
      scrolling: false,
      movedPx: 0,
      samples: [],
    };
  };

  const onPointerMove = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!drag.decided) {
      drag.decided = true;
      drag.scrolling = opts.shouldScroll
        ? opts.shouldScroll(drag.pointerType)
        : true;
    }
    if (!drag.scrolling) return;
    const plotWidth = opts.getPlotWidth();
    const widthBars = drag.startRange.to - drag.startRange.from;
    if (plotWidth <= 0 || !(widthBars > 0)) return;
    const dx = e.clientX - drag.startX;
    drag.movedPx = Math.max(drag.movedPx, Math.abs(dx));
    // Finger moves left (dx < 0) → the window moves toward the
    // future: the range shifts up by the dragged bar count.
    const shift = (-dx * widthBars) / plotWidth;
    const now = performance.now();
    drag.samples.push({ t: now, shift });
    while (drag.samples.length > 2 && now - drag.samples[0]!.t > 120) {
      drag.samples.shift();
    }
    const candidate = clampHalfBlankRange(
      {
        from: (drag.startRange.from + shift) as Logical,
        to: (drag.startRange.to + shift) as Logical,
      },
      opts.getBarCount(),
    );
    try {
      opts.setRange(candidate);
    } catch {
      // chart disposed mid-drag
    }
  };

  const onPointerEnd = (e: PointerEvent) => {
    activePointers = Math.max(0, activePointers - 1);
    if (!drag || e.pointerId !== drag.pointerId) return;
    const finished = drag;
    drag = null;
    if (!finished.scrolling || finished.movedPx < 12) return;
    // Release velocity from the recent samples, in bars per ms,
    // capped at the library kinetic animation's own maximum speed.
    const samples = finished.samples;
    const first = samples[0];
    const lastSample = samples[samples.length - 1];
    if (!first || !lastSample || lastSample.t <= first.t) return;
    const current = opts.getRange();
    if (!current) return;
    const plotWidth = opts.getPlotWidth();
    const widthBars = current.to - current.from;
    const barSpacingPx = widthBars > 0 ? plotWidth / widthBars : 0;
    if (barSpacingPx <= 0) return;
    let v = (lastSample.shift - first.shift) / (lastSample.t - first.t);
    const maxV = 6 / barSpacingPx;
    if (Math.abs(v) > maxV) v = Math.sign(v) * maxV;
    if (Math.abs(v) < 0.15 / barSpacingPx) return;
    startKinetic(v, current);
  };

  el.addEventListener("pointerdown", onPointerDown);
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerEnd);
  window.addEventListener("pointercancel", onPointerEnd);
  return () => {
    stopKinetic();
    el.removeEventListener("pointerdown", onPointerDown);
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerEnd);
    window.removeEventListener("pointercancel", onPointerEnd);
  };
}

// The thermometer is its own chart under the candle chart (user,
// 2026-11-28, after repeated rounds of the in-chart pane still coming
// out a different size per symbol on device: 温度计依然有大小的问题，
// 尽量缩小到跟分时图）. Its height is plain CSS — the same
// h-[108px] / sm:h-[150px] as the 今日分时 panel above — so no
// chart-library layout pass can ever resize it, for any symbol or
// period; the candle chart flexes over whatever height remains. The
// two charts share one time axis by syncing their visible logical
// ranges both ways (the thermometer chart carries the visible axis at
// the very bottom; the candle chart's own axis is hidden) and their
// crosshairs are synced too, so the pair behaves as one chart.
//
// The locked 0–100 right axis must keep rendering exactly the ticks
// {0, 25, 50, 75, 100}. The library derives the tick span from the
// plot band between the scale margins: with tickMarkDensity d the
// span resolves to 25 exactly when the band (px) lies in
// [4·⌈10d⌉, 5·⌈10d⌉), and the top margin must stay under a quarter
// of the band so no 125 tick appears above 100. The plot height is
// the CSS height minus the ~26px time axis, so at mount and on every
// resize the code measures the single pane's height — a plain read
// of the chart's own layout, with no pane distribution to fight —
// and picks the density + margins that land the band in range:
//   phone plot ≈ 82px → density 1.4, band ≈ 66px, top ≈ 12px
//   desktop plot ≈ 124px → density 2.5, band ≈ 104px, top ≈ 16px
// with the bottom reserve below in both cases, so the 0 tick renders
// as an ordinary mark and no −25 tick ever appears.
const THERMO_BOTTOM_RESERVE_PX = 4;

// Refresh-start failure notices. Kept as named constants because a later
// successful refresh clears exactly its own notice (and no other error
// sharing the same display slot) by comparing against these strings.
const CHART_REFRESH_START_ERROR = "图表刷新没能启动，请稍后再试";
const QUOTES_REFRESH_START_ERROR = "刷新任务没能启动，请稍后再试";
// A refresh-start notice appears only after this many CONSECUTIVE failed
// starts; a single transient failure (or one that lost a start race while
// its twin succeeded) never surfaces.
const REFRESH_FAIL_NOTICE_THRESHOLD = 2;

const MA_DEFS = [
  { n: 5, color: "#e8b13c" },
  { n: 30, color: "#5b8def" },
  { n: 120, color: "#a06cd5" },
  { n: 225, color: "#43b581" },
] as const;

// lightweight-charts cannot resolve CSS var() values, so the candle colors
// are passed as literals matching the --up/--down theme tokens (红涨绿跌).
const UP = "#f23645";
const DOWN = "#089981";

type ThermoSettings = ApiResponse<typeof api, "getOverview">["settings"];

// Code defaults of the user's Pine 温度计指标， mirrored client-side only
// as a pre-load fallback — the server's saved settings are the truth and
// every payload (overview / chart) carries them.
const THERMO_DEFAULTS_CLIENT: ThermoSettings = {
  len: 14,
  bg: true,
  bg2: true,
  cool1: 25,
  cool2: 15,
  longplot: false,
  long: 120,
  showThreshold1: false,
  threshold1: 80,
  showThreshold2: true,
  threshold2: 25,
};

type Rgb = readonly [number, number, number];

/** Pine color.from_gradient: linear interpolation, clamped at both ends. */
function gradientColor(v: number, min: number, max: number, c1: Rgb, c2: Rgb): string {
  const t = Math.min(1, Math.max(0, (v - min) / (max - min)));
  const r = Math.round(c1[0] + (c2[0] - c1[0]) * t);
  const g = Math.round(c1[1] + (c2[1] - c1[1]) * t);
  const b = Math.round(c1[2] + (c2[2] - c1[2]) * t);
  return `rgb(${r},${g},${b})`;
}

/**
 * The Pine script's linecolor: below 30 the gradient runs blue → lime
 * over 20–35 (rgb literals in the code), 30–70 runs color.green (#008000)
 * → color.yellow, and from 70 it runs yellow → rgb(255,15,15) over
 * 70–80. Used for the sub-chart line segments, the optional barcolor
 * candle painting, and the watchlist temperature values.
 */
function tempColor(v: number): string {
  if (v < 30) return gradientColor(v, 20, 35, [0, 0, 255], [0, 255, 0]);
  if (v < 70) return gradientColor(v, 30, 70, [0, 128, 0], [255, 255, 0]);
  return gradientColor(v, 70, 80, [255, 255, 0], [255, 15, 15]);
}

function priceDigits(v: number | null | undefined): number {
  if (v == null) return 2;
  return Math.abs(v) < 1 ? 3 : 2;
}
function fmtPrice(v: number | null | undefined): string {
  if (v == null) return "—";
  return v.toLocaleString("zh-CN", {
    minimumFractionDigits: priceDigits(v),
    maximumFractionDigits: priceDigits(v),
  });
}
/**
 * US equities — everything ending in .US except the .HAS crypto symbols
 * (BTCUSD.HAS.US / ETHUSD.HAS.US, Coinbase) — display prices at 3
 * fraction digits everywhere: quote header, watchlist rows, candle
 * axis ticks and the latest-price tag (user, 2026-11-28: 把空间价格
 * 改成 3 位小数，跟长桥完全一致）. The stored data already carries
 * the third decimal (e.g. a 650.642 post-market print); only the
 * display layer used to round it away. Crypto and all other symbols
 * keep the existing priceDigits rule untouched.
 */
function isUsEquity(symbol: string): boolean {
  return symbol.endsWith(".US") && !symbol.includes(".HAS");
}
function fmtPriceSym(symbol: string, v: number | null | undefined): string {
  if (v == null) return "—";
  if (!isUsEquity(symbol)) return fmtPrice(v);
  return v.toLocaleString("zh-CN", {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
  });
}
function fmtSigned(v: number | null | undefined): string {
  if (v == null) return "—";
  const s = fmtPrice(Math.abs(v));
  return `${v >= 0 ? "+" : "-"}${s}`;
}
function fmtPct(v: number | null | undefined): string {
  if (v == null) return "—";
  return `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
}
function changeClass(v: number | null | undefined): string {
  if (v == null || v === 0) return "text-[var(--dim)]";
  return v > 0 ? "text-[var(--up)]" : "text-[var(--down)]";
}
const dtf = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const dtfFull = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
function fmtTime(tsSec: number | null | undefined, full = false): string {
  if (tsSec == null) return "—";
  return (full ? dtfFull : dtf).format(new Date(tsSec * 1000));
}
const dtfDate = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
});
const dtfClock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
/** Phone quote-header time, split for the two-line stack (user,
 *  2026-11-28): date on the first line, clock on the second. */
function fmtDatePart(tsSec: number | null | undefined): string {
  if (tsSec == null) return "—";
  return dtfDate.format(new Date(tsSec * 1000));
}
function fmtClockPart(tsSec: number | null | undefined): string {
  if (tsSec == null) return "";
  return dtfClock.format(new Date(tsSec * 1000));
}

/** lightweight-charts renders times as UTC; shift instants so the axis shows viewer-local wall time. */
function toChartTime(ts: number): UTCTimestamp {
  const d = new Date(ts * 1000);
  return (ts - d.getTimezoneOffset() * 60) as UTCTimestamp;
}

/** Same shift, but pinned to Asia/Shanghai wall time regardless of the viewer's own timezone. */
function toShanghaiTime(ts: number): UTCTimestamp {
  return (ts + tzOffsetSeconds("Asia/Shanghai", ts)) as UTCTimestamp;
}

function maPoints(candles: Candle[], n: number): { time: UTCTimestamp; value: number }[] {
  const out: { time: UTCTimestamp; value: number }[] = [];
  let sum = 0;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (!c) continue;
    sum += c.close;
    if (i >= n) sum -= candles[i - n]?.close ?? 0;
    if (i >= n - 1) out.push({ time: toChartTime(c.time), value: sum / n });
  }
  return out;
}

/**
 * Regular trading-session segments per market suffix, in exchange-local
 * wall time. The intraday panel pads the time axis with whitespace points
 * out to the session close, so the whole session is always on screen and
 * the elapsed line only occupies its share of the day (at the midday break
 * the afternoon is already laid out, blank).
 */
const MARKET_SESSIONS: Record<
  string,
  { tz: string; segments: readonly (readonly [string, string])[] }
> = {
  HK: {
    tz: "Asia/Hong_Kong",
    segments: [
      ["09:30", "12:00"],
      ["13:00", "16:00"],
    ],
  },
  SH: {
    tz: "Asia/Shanghai",
    segments: [
      ["09:30", "11:30"],
      ["13:00", "15:00"],
    ],
  },
  SZ: {
    tz: "Asia/Shanghai",
    segments: [
      ["09:30", "11:30"],
      ["13:00", "15:00"],
    ],
  },
  US: { tz: "America/New_York", segments: [["09:30", "16:00"]] },
  SG: { tz: "Asia/Singapore", segments: [["09:00", "17:00"]] },
};

/** Offset (seconds east of UTC) of an IANA timezone at an instant. */
function tzOffsetSeconds(tz: string, unixSec: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(unixSec * 1000));
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  const wallAsUtc =
    Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      get("hour") % 24,
      get("minute"),
      get("second"),
    ) / 1000;
  return wallAsUtc - unixSec;
}

interface SessionBounds {
  start: number;
  end: number;
  segments: [number, number][];
}

/** Full-session bounds (unix seconds) for a symbol on its session date. */
function sessionBounds(
  symbol: string,
  dateStr: string | null,
): SessionBounds | null {
  if (!dateStr) return null;
  const def = MARKET_SESSIONS[symbol.split(".").pop() ?? ""];
  if (!def) return null;
  const [y = 1970, mo = 1, d = 1] = dateStr.split("-").map(Number);
  const toUnix = (hhmm: string): number => {
    const [hh = 0, mm = 0] = hhmm.split(":").map(Number);
    const wall = Date.UTC(y, mo - 1, d, hh, mm) / 1000;
    // Resolve the zone offset at the target wall time (two passes settle
    // DST-transition days).
    const firstGuess = wall - tzOffsetSeconds(def.tz, wall);
    return wall - tzOffsetSeconds(def.tz, firstGuess);
  };
  const segments = def.segments.map(
    ([a, b]) => [toUnix(a), toUnix(b)] as [number, number],
  );
  const firstSeg = segments[0];
  const lastSeg = segments[segments.length - 1];
  if (!firstSeg || !lastSeg) return null;
  return { start: firstSeg[0], end: lastSeg[1], segments };
}

/**
 * Full 24-hour US trading cycle for a session (ET trading) date: overnight
 * from 20:00 ET the previous evening, then pre-market, regular and
 * post-market through 20:00 ET on the trading date. One continuous segment
 * — the panel pads every unelapsed minute with whitespace, so the whole
 * cycle is always on screen and the part still to come stays blank. The
 * panel renders the axis in China time (the cycle runs 09:00→09:00 CST
 * under EST, 08:00→08:00 under EDT).
 */
function usCycleBounds(dateStr: string | null): SessionBounds | null {
  if (!dateStr) return null;
  const def = MARKET_SESSIONS.US;
  if (!def) return null;
  const [y = 1970, mo = 1, d = 1] = dateStr.split("-").map(Number);
  const prev = new Date(Date.UTC(y, mo - 1, d - 1));
  const toUnix = (yy: number, mm: number, dd: number, hhmm: string): number => {
    const [hh = 0, mi = 0] = hhmm.split(":").map(Number);
    const wall = Date.UTC(yy, mm - 1, dd, hh, mi) / 1000;
    const firstGuess = wall - tzOffsetSeconds(def.tz, wall);
    return wall - tzOffsetSeconds(def.tz, firstGuess);
  };
  const start = toUnix(
    prev.getUTCFullYear(),
    prev.getUTCMonth() + 1,
    prev.getUTCDate(),
    "20:00",
  );
  const end = toUnix(y, mo, d, "20:00");
  return { start, end, segments: [[start, end]] };
}

// ---------------------------------------------------------------------------
// Latest-timestamp quote display (user, 2026-11-28: 这个值一直是最新的，
// 以时间最新为准，并给予对应的标签）. US stocks only — the stored quote
// carries Longbridge's pre_market / post_market / overnight sub-quotes
// alongside the regular quote, each with its own exchange timestamp.
// The main display is whichever of the four quotes has the NEWEST
// timestamp, labelled 盘中 (regular) / 盘前 / 盘后 / 夜盘. There is no
// current-time session window and no same-day gate anymore: the old
// window logic hid Friday's post-market quote all weekend (the window
// had passed and weekends short-circuited to regular), even though its
// timestamp was the newest. Picking the max timestamp is itself the
// staleness guard — a days-old sub-quote can only win when every other
// quote is older still, i.e. when it genuinely is the latest print.
// Change conventions stay as agreed: 盘中 is measured against the
// previous close; an extended-hours winner （盘前/盘后/夜盘） is measured
// against the latest regular close, which rides along as the small
// secondary line. Crypto symbols (BTCUSD.HAS.US / ETHUSD.HAS.US,
// Coinbase, 24h) never get a session badge.
// ---------------------------------------------------------------------------

interface SessionQuoteFields {
  lastDone: number | null;
  prevClose: number | null;
  quoteTs: number | null;
  preLastDone: number | null;
  preTs: number | null;
  postLastDone: number | null;
  postTs: number | null;
  nightLastDone: number | null;
  nightTs: number | null;
}

const etDateFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** ET calendar date (YYYY-MM-DD) of a unix-second timestamp. */
function etDateOf(tsSec: number): string {
  const get = (t: string) =>
    etDateFmt.formatToParts(new Date(tsSec * 1000)).find((p) => p.type === t)
      ?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

type SessionBadge = "盘中" | "盘前" | "盘后" | "夜盘";

interface DisplayQuote {
  badge: SessionBadge | null;
  /** True when the winning quote is an extended-hours one （盘前/盘后/
   * 夜盘）: its change is measured against the regular close and the
   * regular close + its change ride along as secondary. 盘中 and the
   * badgeless (non-US) display are not extended. */
  extended: boolean;
  price: number | null;
  change: number | null;
  pct: number | null;
  ts: number | null;
  /** Regular-session price + change, shown small beside the main display. */
  secondary: { price: number | null; pct: number | null } | null;
}

function resolveDisplayQuote(
  symbol: string,
  q: SessionQuoteFields | null,
): DisplayQuote {
  const regularPct =
    q?.lastDone != null && q?.prevClose != null && q.prevClose !== 0
      ? ((q.lastDone - q.prevClose) / q.prevClose) * 100
      : null;
  const regular: DisplayQuote = {
    badge: null,
    extended: false,
    price: q?.lastDone ?? null,
    change:
      q?.lastDone != null && q?.prevClose != null
        ? q.lastDone - q.prevClose
        : null,
    pct: regularPct,
    ts: q?.quoteTs ?? null,
    secondary: null,
  };
  if (!q) return regular;
  // US equities only; the crypto symbols also end in .US but trade 24h.
  if (!isUsEquity(symbol)) return regular;
  // The four candidate quotes, each with its own exchange timestamp.
  // The regular quote competes on its quoteTs (a missing timestamp
  // counts as oldest); a sub-quote competes only when it carries both
  // a price and a timestamp.
  const candidates: { badge: SessionBadge; price: number; ts: number }[] = [];
  if (q.lastDone != null) {
    candidates.push({ badge: "盘中", price: q.lastDone, ts: q.quoteTs ?? -1 });
  }
  if (q.preLastDone != null && q.preTs != null) {
    candidates.push({ badge: "盘前", price: q.preLastDone, ts: q.preTs });
  }
  if (q.postLastDone != null && q.postTs != null) {
    candidates.push({ badge: "盘后", price: q.postLastDone, ts: q.postTs });
  }
  if (q.nightLastDone != null && q.nightTs != null) {
    candidates.push({ badge: "夜盘", price: q.nightLastDone, ts: q.nightTs });
  }
  const first = candidates[0];
  if (!first) return regular;
  let winner = first;
  for (const c of candidates) {
    if (c.ts > winner.ts) winner = c;
  }
  if (winner.badge === "盘中") {
    return { ...regular, badge: "盘中" };
  }
  // Extended-hours winner: change against the latest regular close
  // (during pre-market that IS the previous session's close; during
  // post-market / overnight it is the most recent regular close).
  return {
    badge: winner.badge,
    extended: true,
    price: winner.price,
    change: q.lastDone != null ? winner.price - q.lastDone : null,
    pct:
      q.lastDone != null && q.lastDone !== 0
        ? ((winner.price - q.lastDone) / q.lastDone) * 100
        : null,
    ts: winner.ts,
    secondary: { price: q.lastDone, pct: regularPct },
  };
}

function ChartView({
  data,
  period,
  maOn,
  barColorOn,
  onBarColorChange,
  onOpenThermoSettings,
}: {
  data: ChartData;
  period: PeriodKey;
  maOn: Record<number, boolean>;
  /** Pine barcolor: paint each candle with its temperature gradient color. */
  barColorOn: boolean;
  /** The 温度染色 toggle sits in the thermometer chart's control stack,
   * a vertical stack vertically centered in that chart's blank left
   * margin column. */
  onBarColorChange: (on: boolean) => void;
  onOpenThermoSettings: () => void;
}) {
  const candleElRef = useRef<HTMLDivElement>(null);
  const thermoElRef = useRef<HTMLDivElement>(null);
  const candleChartRef = useRef<IChartApi | null>(null);
  const thermoChartRef = useRef<IChartApi | null>(null);
  // Live series handles for the crosshair sync (the series effect
  // recreates the series whenever data / toggles change).
  const candleSeriesRef = useRef<ISeriesApi<SeriesType> | null>(null);
  const thermoSeriesRef = useRef<ISeriesApi<SeriesType> | null>(null);
  // HTML crosshair value tags on the right axis (light yellow, dashed
  // border — see CROSSHAIR_TAG_*), positioned by direct style writes
  // from the crosshair-move handlers, never through React state.
  const candleTagRef = useRef<HTMLDivElement>(null);
  const thermoTagRef = useRef<HTMLDivElement>(null);
  // Latest values by chart time, for crosshair lookups: hovering one
  // chart places the other's crosshair on the same time with that
  // chart's own value (close on the candles, temperature below).
  const crosshairDataRef = useRef<{
    closeByTime: Map<number, number>;
    thermoByTime: Map<number, number>;
  }>({ closeByTime: new Map(), thermoByTime: new Map() });
  // The default visible range is applied exactly once per mount. This
  // component is keyed by (symbol, period) in the parent, so opening the
  // page, switching symbol, and switching week -> day all remount and get
  // the default range; auto-refresh only replaces the data inside the same
  // mount, so it can never drag a user who scrolled into history back to
  // the default view.
  const rangeAppliedRef = useRef(false);
  // The visible logical range captured just before a series rebuild
  // tears the old series down (see the series effect's cleanup). The
  // rebuild itself corrupts the shared time axis: with every series
  // momentarily gone, the range-sync subscriptions shuttle a range
  // computed against an empty time scale back and forth, and the
  // charts come back showing the FIRST bars of the dataset shoved
  // against the right edge (QQQ rendered at its Dec-2024 prices
  // ~502–516, the temperature line — which starts after its warm-up —
  // entirely outside the window). That is what checking 温度染色 did:
  // the toggle re-runs the series effect, and rangeAppliedRef blocked
  // the default range from being re-applied afterwards. The cleanup
  // snapshots the range while the old series are still in place and
  // the effect body restores it after the new data is set.
  const savedRangeRef = useRef<LogicalRange | null>(null);
  // Bar count of the currently loaded series, read by the mount
  // effect's pan clamp (below). A ref, not state: the charts are
  // created once per mount while the series effect swaps data in
  // underneath them (refresh, toggles), and the clamp must always
  // measure against the bars actually on the time scale.
  const barCountRef = useRef(0);
  const maKey = MA_DEFS.map((d) => (maOn[d.n] ? d.n : 0)).join(",");

  useEffect(() => {
    const candleEl = candleElRef.current;
    const thermoEl = thermoElRef.current;
    if (!candleEl || !thermoEl) return;
    const layout = {
      background: { color: "#131722" },
      textColor: "#787b86",
      fontSize: 10,
      // Hide the chart library's built-in TradingView attribution logo.
      attributionLogo: false,
    };
    const grid = {
      vertLines: { color: "#1e2530" },
      horzLines: { color: "#1e2530" },
    };
    // Candle chart: right axis only. Its left price scale is hidden and
    // the element is inset by CHART_AXIS_WIDTH from the left in the
    // render below, leaving the same blank left column the thermometer
    // chart leaves underneath (its own axis is on the right), so the
    // two plots share their left edge. Its time axis is hidden — the
    // one shared axis lives at the bottom of the thermometer chart.
    const candleChart = createChart(candleEl, {
      width: candleEl.clientWidth,
      height: candleEl.clientHeight,
      layout,
      grid,
      // Native crosshair price label off — the HTML tag below renders
      // it instead (light yellow, dashed border). The native horzLine
      // is off too: it follows the pointer's free Y and drifted away
      // from the tag while dragging (user, 2026-11-28: 虚线在下方） —
      // a snapped dashed price line takes its place (see
      // placeSnapLine). The time-axis label (vertLine) keeps the
      // native look.
      crosshair: { horzLine: { labelVisible: false, visible: false } },
      // Drag scrolling is OURS, not the library's (see
      // attachClampedDrag): its gesture-anchored scroll math cannot
      // be clamped mid-drag. Wheel scrolling stays with the library.
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: false,
        horzTouchDrag: false,
        vertTouchDrag: false,
      },
      leftPriceScale: { visible: false },
      rightPriceScale: {
        borderColor: "#2a2e39",
        // Fixed axis width shared with the intraday panel above, so
        // the plot areas' right edges form one vertical line.
        minimumWidth: CHART_AXIS_WIDTH,
      },
      timeScale: {
        visible: false,
        timeVisible: false,
        secondsVisible: false,
      },
    });
    // Thermometer chart (user, 2026-11-28: 把温度计直接替换到交易量
    // 上，成交量隐藏 — the volume histogram is not drawn at all; the
    // stored data is untouched, only the rendering): the temperature
    // line on a locked 0–100 RIGHT axis (user, 2026-11-28: 温度计左右
    // 坐标调换 — it is a standalone chart now, so its ticks and
    // last-value tag moved from the left axis to the right). Its left
    // price scale is hidden and the element is inset by
    // CHART_AXIS_WIDTH from the left in the render below, so its plot
    // spans the same [62, width − 62] band as the candles; the control
    // stack sits inside that blank left column, vertically centered.
    const thermoChart = createChart(thermoEl, {
      width: thermoEl.clientWidth,
      height: thermoEl.clientHeight,
      layout,
      grid,
      // Same snapped-line treatment as the candle chart above: the
      // native horzLine (free pointer Y) is off, a dashed price line
      // on the temperature series carries the horizontal line.
      crosshair: { horzLine: { labelVisible: false, visible: false } },
      // Same manual drag treatment as the candle chart above.
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: false,
        horzTouchDrag: false,
        vertTouchDrag: false,
      },
      leftPriceScale: { visible: false },
      rightPriceScale: {
        visible: true,
        borderColor: "#2a2e39",
        minimumWidth: CHART_AXIS_WIDTH,
      },
      timeScale: {
        borderColor: "#2a2e39",
        timeVisible: false,
        secondsVisible: false,
      },
    });
    candleChartRef.current = candleChart;
    thermoChartRef.current = thermoChart;

    // One shared time axis: sync the visible logical range both ways.
    // A programmatic set fires the other chart's subscription with the
    // range it already shows, so the equality check swallows the echo
    // and the pair can never chase each other.
    //
    // The half-blank clamp (clampHalfBlankRange) runs here as the
    // BACKSTOP for every range change that does not come from the
    // manual drag wiring below — mouse-wheel scrolling, pinch zoom,
    // axis scaling, programmatic restores: none of those is anchored
    // to a gesture snapshot, so a correction issued here sticks. The
    // drag itself is driven by attachClampedDrag further down, which
    // clamps every candidate range before setting it (the library's
    // own drag overwrote corrections mid-gesture — see its comment).
    let clampingRange = false;
    const syncRangeTo =
      (source: IChartApi, target: IChartApi) =>
      (range: LogicalRange | null) => {
        if (!range || clampingRange) return;
        const clamped = clampHalfBlankRange(range, barCountRef.current);
        if (clamped.from !== range.from || clamped.to !== range.to) {
          // Over the half-blank limit: pin BOTH charts to the clamped
          // range. The guard swallows the subscriptions these sets
          // fire, so the pair settles exactly on the boundary instead
          // of echoing back and forth.
          clampingRange = true;
          try {
            source.timeScale().setVisibleLogicalRange(clamped);
            target.timeScale().setVisibleLogicalRange(clamped);
          } finally {
            clampingRange = false;
          }
          return;
        }
        const cur = target.timeScale().getVisibleLogicalRange();
        if (
          cur &&
          Math.abs(cur.from - clamped.from) < 0.001 &&
          Math.abs(cur.to - clamped.to) < 0.001
        ) {
          return;
        }
        target.timeScale().setVisibleLogicalRange(clamped);
      };
    const onCandleRange = syncRangeTo(candleChart, thermoChart);
    const onThermoRange = syncRangeTo(thermoChart, candleChart);
    candleChart.timeScale().subscribeVisibleLogicalRangeChange(onCandleRange);
    thermoChart.timeScale().subscribeVisibleLogicalRangeChange(onThermoRange);

    // Manual drag scrolling (see attachClampedDrag): a drag on
    // either chart drives BOTH charts' ranges, each candidate
    // clamped before it is set, so no overshoot state ever reaches
    // either chart. Touch long-press tracking detection: while a
    // touch is held still, the library enters crosshair tracking
    // mode and fires crosshair-move events carrying a time; a plain
    // touch scroll drag fires none (its touch-move path never sets
    // the crosshair). The flag resets at every gesture start and is
    // consulted at the first drag move — set means the gesture is
    // crosshair tracking, and the drag wiring stands down so the
    // crosshair keeps the finger to itself. Mouse drags always
    // scroll: there the library sets the crosshair on pressed moves
    // as well, so both happen together, exactly as before.
    let touchCrosshairSeen = false;
    const noteCrosshair = (param: MouseEventParams<Time>) => {
      if (param.time !== undefined) touchCrosshairSeen = true;
    };
    candleChart.subscribeCrosshairMove(noteCrosshair);
    thermoChart.subscribeCrosshairMove(noteCrosshair);
    const setPairRange = (range: LogicalRange) => {
      candleChart.timeScale().setVisibleLogicalRange(range);
      thermoChart.timeScale().setVisibleLogicalRange(range);
    };
    const dragShouldScroll = (pointerType: string) =>
      pointerType === "mouse" || !touchCrosshairSeen;
    const resetCrosshairSeen = () => {
      touchCrosshairSeen = false;
    };
    // Plot width for the drag math. NOT chart.timeScale().width():
    // that reads the time-axis WIDGET's size, and the library zeroes
    // the widget's width when the time axis is hidden (chart-widget:
    // `width: timeAxisVisible ? paneWidth : 0`). The candle chart
    // hides its time axis (the shared axis lives on the thermometer),
    // so its timeScale().width() is 0 — attachClampedDrag read that
    // as "no plot" and stood down on every move, leaving the candle
    // chart undraggable while the thermometer (visible axis, real
    // width) scrolled fine (user, 2026-11-28: 滑动温度计是可以滑动
    // 的，但是拖动日K图没有反应）. Derive it from the element
    // instead: element width minus the right price axis (the left
    // scale is hidden on both pair charts) — the same derivation the
    // intraday panel uses for its label clamping.
    const plotWidthOf = (chart: IChartApi, el: HTMLElement) => {
      let axisW = CHART_AXIS_WIDTH;
      try {
        axisW = chart.priceScale("right").width() || axisW;
      } catch {
        // chart disposed — keep the fallback width
      }
      return Math.max(0, el.clientWidth - axisW);
    };
    const detachCandleDrag = attachClampedDrag(candleEl, {
      getRange: () => candleChart.timeScale().getVisibleLogicalRange(),
      setRange: setPairRange,
      getBarCount: () => barCountRef.current,
      getPlotWidth: () => plotWidthOf(candleChart, candleEl),
      onGestureStart: resetCrosshairSeen,
      shouldScroll: dragShouldScroll,
    });
    const detachThermoDrag = attachClampedDrag(thermoEl, {
      getRange: () => thermoChart.timeScale().getVisibleLogicalRange(),
      setRange: setPairRange,
      getBarCount: () => barCountRef.current,
      // Same derivation as the candle chart (identical value here —
      // element minus right axis equals the pane width its visible
      // time-axis widget reports — but immune to the hidden-axis
      // zero-width trap if this chart's axis is ever hidden too).
      getPlotWidth: () => plotWidthOf(thermoChart, thermoEl),
      // The thermometer carries the pair's visible time axis: drags
      // starting on it belong to the library's axis scaling.
      bottomStripPx: 26,
      onGestureStart: resetCrosshairSeen,
      shouldScroll: dragShouldScroll,
    });

    // One crosshair across both charts: hovering either places the
    // other's crosshair on the same time with that chart's own value
    // (user, 2026-11-28 follow-up: 在任一图上拖动，另一图的十字线与
    // 右轴数值标签都要同步出现，移出时两边一起消失）. lastSync records
    // the position this wiring last set, so an event echoing back
    // from a programmatic set is recognized and dropped.
    // The target chart's HTML crosshair tag is placed HERE, alongside
    // setCrosshairPosition: the library emits no crosshair-move
    // event for synthetic positions, so the target's own tag handler
    // would never see them (see showCrosshairTagForValue).
    let lastSync: { target: "candle" | "thermo"; time: number | null } | null =
      null;
    // Snapped horizontal lines (see placeSnapLine): one per pair
    // chart, moved by this sync wiring for the TARGET chart and by the
    // direct handlers below for the chart under the pointer — always
    // from the same value as that chart's yellow tag.
    const candleSnap: SnapLineState = { series: null, line: null };
    const thermoSnap: SnapLineState = { series: null, line: null };
    const makeCrosshairSync =
      (
        targetName: "candle" | "thermo",
        target: IChartApi,
        series: () => ISeriesApi<SeriesType> | null,
        values: () => Map<number, number>,
        tag: () => HTMLDivElement | null,
        snap: SnapLineState,
      ) =>
      (param: MouseEventParams<Time>) => {
        const time = (param.time as UTCTimestamp | undefined) ?? null;
        if (
          lastSync &&
          lastSync.target !== targetName &&
          lastSync.time === (time as number | null)
        ) {
          return; // echo of our own programmatic set on the other chart
        }
        const s = series();
        const value = time != null ? values().get(time as number) : undefined;
        lastSync = { target: targetName, time: time as number | null };
        if (!s || time == null || value == null) {
          target.clearCrosshairPosition();
          placeSnapLine(snap, s, null);
          showCrosshairTagForValue(target, series, tag, null);
        } else {
          target.setCrosshairPosition(value, time, s);
          placeSnapLine(snap, s, value);
          showCrosshairTagForValue(target, series, tag, value);
        }
      };
    const onCandleCrosshair = makeCrosshairSync(
      "thermo",
      thermoChart,
      () => thermoSeriesRef.current,
      () => crosshairDataRef.current.thermoByTime,
      () => thermoTagRef.current,
      thermoSnap,
    );
    const onThermoCrosshair = makeCrosshairSync(
      "candle",
      candleChart,
      () => candleSeriesRef.current,
      () => crosshairDataRef.current.closeByTime,
      () => candleTagRef.current,
      candleSnap,
    );
    candleChart.subscribeCrosshairMove(onCandleCrosshair);
    thermoChart.subscribeCrosshairMove(onThermoCrosshair);

    // Direct interaction with a pair chart: the chart's own snapped
    // line and yellow tag both take the hovered time's own value (the
    // candle's close / the temperature at that time) — never the
    // pointer's free Y — so the dashed line sits ON the candle /
    // temperature point at the dragged time and the tag reads that
    // same value (user, 2026-11-28: 标签不是跳转到K线上面的，而是
    // 虚线在下方）. The synced position on the other chart is placed
    // by the sync wiring above, from the same per-time values.
    const makeSnappedHandler =
      (
        chart: IChartApi,
        series: () => ISeriesApi<SeriesType> | null,
        values: () => Map<number, number>,
        tag: () => HTMLDivElement | null,
        snap: SnapLineState,
      ) =>
      (param: MouseEventParams<Time>) => {
        const s = series();
        const time = (param.time as UTCTimestamp | undefined) ?? null;
        const value = time != null ? values().get(time as number) : undefined;
        if (!s || time == null || value == null) {
          placeSnapLine(snap, s, null);
          showCrosshairTagForValue(chart, series, tag, null);
          return;
        }
        placeSnapLine(snap, s, value);
        showCrosshairTagForValue(chart, series, tag, value);
      };
    const onCandleTag = makeSnappedHandler(
      candleChart,
      () => candleSeriesRef.current,
      () => crosshairDataRef.current.closeByTime,
      () => candleTagRef.current,
      candleSnap,
    );
    const onThermoTag = makeSnappedHandler(
      thermoChart,
      () => thermoSeriesRef.current,
      () => crosshairDataRef.current.thermoByTime,
      () => thermoTagRef.current,
      thermoSnap,
    );
    candleChart.subscribeCrosshairMove(onCandleTag);
    thermoChart.subscribeCrosshairMove(onThermoTag);

    // Keep the thermometer's locked-axis band inside the tick-span
    // window (see the constants comment by THERMO_BOTTOM_RESERVE_PX):
    // measure the single pane's height — a plain read of this chart's
    // own layout, no pane distribution to fight — and pick the tick
    // density + scale margins that land the band in range for it.
    const applyThermoScale = () => {
      const paneH = thermoChart.panes()[0]?.getHeight() ?? 0;
      if (paneH <= 0) return;
      let density: number;
      let band: number;
      if (paneH < 118) {
        density = 1.4;
        band = Math.min(69, Math.max(56, paneH - 16));
      } else {
        density = 2.5;
        band = Math.min(124, Math.max(100, paneH - 20));
      }
      const top = Math.max(6, paneH - band - THERMO_BOTTOM_RESERVE_PX);
      thermoChart.priceScale("right").applyOptions({
        tickMarkDensity: density,
        scaleMargins: {
          top: top / paneH,
          bottom: THERMO_BOTTOM_RESERVE_PX / paneH,
        },
      });
    };
    applyThermoScale();

    const ro = new ResizeObserver(() => {
      candleChart.applyOptions({
        width: candleEl.clientWidth,
        height: candleEl.clientHeight,
      });
      thermoChart.applyOptions({
        width: thermoEl.clientWidth,
        height: thermoEl.clientHeight,
      });
      applyThermoScale();
    });
    ro.observe(candleEl);
    ro.observe(thermoEl);
    return () => {
      ro.disconnect();
      detachCandleDrag();
      detachThermoDrag();
      candleChart.unsubscribeCrosshairMove(noteCrosshair);
      thermoChart.unsubscribeCrosshairMove(noteCrosshair);
      candleChart
        .timeScale()
        .unsubscribeVisibleLogicalRangeChange(onCandleRange);
      thermoChart
        .timeScale()
        .unsubscribeVisibleLogicalRangeChange(onThermoRange);
      candleChart.unsubscribeCrosshairMove(onCandleCrosshair);
      thermoChart.unsubscribeCrosshairMove(onThermoCrosshair);
      candleChart.unsubscribeCrosshairMove(onCandleTag);
      thermoChart.unsubscribeCrosshairMove(onThermoTag);
      candleChart.remove();
      thermoChart.remove();
      candleChartRef.current = null;
      thermoChartRef.current = null;
      candleSeriesRef.current = null;
      thermoSeriesRef.current = null;
    };
    // Charts are created once per (symbol, period) mount; the parent keys this component.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const candleChart = candleChartRef.current;
    const thermoChart = thermoChartRef.current;
    if (!candleChart || !thermoChart) return;
    const created: { chart: IChartApi; series: unknown }[] = [];
    const track = <T,>(chart: IChartApi, series: T): T => {
      created.push({ chart, series });
      return series;
    };

    {
      const settings = data.settings;
      // The pan clamp in the mount effect measures overshoot against
      // the bars actually loaded (the thermometer's whitespace spacer
      // carries the same candle times, so one count serves both).
      barCountRef.current = data.candles.length;
      const thermoByTime = new Map(data.thermo.map((t) => [t.time, t]));
      crosshairDataRef.current = {
        closeByTime: new Map(
          data.candles.map((c) => [toChartTime(c.time) as number, c.close]),
        ),
        thermoByTime: new Map(
          data.thermo
            .filter((t) => t.value != null)
            .map((t) => [toChartTime(t.time) as number, t.value as number]),
        ),
      };
      // Pine bgcolor, drawn first so the candles paint over it: a
      // full-height histogram on its own hidden overlay scale. Bull
      // cool zone (close ≥ SMA(long), temperature < cool1) is green,
      // bear cool zone (close ≤ SMA(long), temperature < cool2) is red;
      // the bear call comes second in the script, so red wins a tie.
      // Pine's transparency 40 is alpha 0.6.
      if (settings.bg || settings.bg2) {
        const bgSeries = track(
          candleChart,
          candleChart.addSeries(HistogramSeries, {
            priceScaleId: "bg",
            lastValueVisible: false,
            priceLineVisible: false,
          }),
        );
        candleChart.priceScale("bg").applyOptions({
          scaleMargins: { top: 0, bottom: 0 },
        });
        const bands: { time: UTCTimestamp; value: number; color: string }[] = [];
        for (const c of data.candles) {
          const t = thermoByTime.get(c.time);
          if (!t || t.value == null || t.sma == null) continue;
          let color: string | null = null;
          if (settings.bg2 && c.close <= t.sma && t.value < settings.cool2) {
            color = "rgba(225,15,15,0.6)";
          } else if (settings.bg && c.close >= t.sma && t.value < settings.cool1) {
            color = "rgba(15,225,15,0.6)";
          }
          if (color) bands.push({ time: toChartTime(c.time), value: 1, color });
        }
        bgSeries.setData(bands);
      }
      // US equities: the candle axis ticks and the latest-price tag
      // format at 3 decimals, matching Longbridge (see fmtPriceSym).
      // Every series sharing this price scale carries the same format
      // so the axis never mixes precisions. Crypto keeps the library
      // default (2 decimals).
      const priceFormat3 = isUsEquity(data.symbol)
        ? {
            priceFormat: {
              type: "price" as const,
              precision: 3,
              minMove: 0.001,
            },
          }
        : {};
      const candleSeries = track(
        candleChart,
        candleChart.addSeries(CandlestickSeries, {
          upColor: UP,
          downColor: DOWN,
          borderVisible: false,
          wickUpColor: UP,
          wickDownColor: DOWN,
          ...priceFormat3,
        }),
      );
      candleSeriesRef.current = candleSeries;
      candleSeries.setData(
        data.candles.map((c) => {
          // Pine barcolor (space-side toggle, default off): the whole
          // candle takes the day's temperature gradient color, replacing
          // 红涨绿跌 while enabled. Bars still in the warm-up stretch
          // keep the normal colors.
          const t = thermoByTime.get(c.time);
          const color =
            barColorOn && t?.value != null ? tempColor(t.value) : undefined;
          return {
            time: toChartTime(c.time),
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            ...(color
              ? { color, wickColor: color, borderColor: color }
              : {}),
          };
        }),
      );
      candleSeries.priceScale().applyOptions({
        scaleMargins: { top: 0.06, bottom: 0.04 },
      });
      for (const def of MA_DEFS) {
        if (!maOn[def.n]) continue;
        const maSeries = track(
          candleChart,
          candleChart.addSeries(LineSeries, {
            color: def.color,
            lineWidth: 1,
            priceLineVisible: false,
            lastValueVisible: false,
            crosshairMarkerVisible: false,
            ...priceFormat3,
          }),
        );
        maSeries.setData(maPoints(data.candles, def.n));
      }
      // The Pine script's long MA overlay: SMA(close, long) in
      // rgb(220,15,15), driven by the settings' longplot switch (the
      // code default hides it at 90% transparency). Points come from
      // the server's thermometer computation, aligned by candle time.
      if (settings.longplot) {
        const smaSeries = track(
          candleChart,
          candleChart.addSeries(LineSeries, {
            color: "#dc0f0f",
            lineWidth: 1,
            priceLineVisible: false,
            lastValueVisible: false,
            crosshairMarkerVisible: false,
            ...priceFormat3,
          }),
        );
        smaSeries.setData(
          data.thermo
            .filter((t) => t.sma != null)
            .map((t) => ({
              time: toChartTime(t.time),
              value: t.sma as number,
            })),
        );
      }
      // Display-only percent formatting (user, 2026-11-28): the
      // temperature value itself stays a plain 0–100 number (the
      // calculation, the threshold lines and the settings inputs are
      // untouched) — only how the right axis reads changes: the tick
      // marks show whole percents ("0%", "25%", …, "100%") via
      // tickmarksFormatter, while the latest-value tag keeps two
      // decimals ("42.85%") via formatter.
      //
      // This format MUST ride on EVERY series sharing the "right"
      // scale, the whitespace spacer included: the library takes a
      // price scale's formatter from the lowest-z-order source on
      // that scale (the spacer, added first), so the previous build —
      // which set the % formatter only on the temperature line —
      // rendered the axis and the last-value tag with the spacer's
      // default price format instead (100.00 / 42.85, no % anywhere).
      const thermoPriceFormat = {
        type: "custom" as const,
        minMove: 0.01,
        formatter: (v: number) => `${v.toFixed(2)}%`,
        tickmarksFormatter: (prices: number[]) =>
          prices.map((v) => `${Math.round(v)}%`),
      };
      // Thermometer chart series. First a whitespace spacer carrying
      // every candle time (the temperature line itself starts later,
      // after its warm-up): this chart's time scale then holds exactly
      // the candle chart's points, so the synced logical ranges align
      // bar for bar and the temperature stays exactly under its candle.
      track(
        thermoChart,
        thermoChart.addSeries(LineSeries, {
          priceScaleId: "right",
          color: "rgba(0,0,0,0)",
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
          priceFormat: thermoPriceFormat,
        }),
      ).setData(data.candles.map((c) => ({ time: toChartTime(c.time) })));
      // The composite temperature line in the Pine gradient colors
      // (each point carries its own color, so the line shifts blue →
      // green → yellow → red exactly like the TV plot), the dotted
      // threshold lines from the settings （低温线 blue, shown by
      // default; 高温线 red, hidden by default), and a fixed 0–100 scale on the
      // chart's RIGHT axis — no autoscaling to the visible data, so a
      // temperature of 50 sits at the same height for PLTR, NVDA,
      // QQQ, day or week alike. The scale's margins and tick density
      // are set by the mount effect's applyThermoScale, which sizes
      // the band between them so the axis renders exactly
      // {0, 25, 50, 75, 100} at this chart's fixed height.
      const thermoSeries = track(
        thermoChart,
        thermoChart.addSeries(LineSeries, {
          priceScaleId: "right",
          lineWidth: 2,
          priceLineVisible: false,
          lastValueVisible: true,
          crosshairMarkerVisible: true,
          // Same shared percent format as the spacer above (see
          // thermoPriceFormat): integer-% tick marks, 2-decimal
          // latest-value tag.
          priceFormat: thermoPriceFormat,
          autoscaleInfoProvider: () => ({
            priceRange: { minValue: 0, maxValue: 100 },
          }),
        }),
      );
      thermoSeriesRef.current = thermoSeries;
      const thermoPoints = data.thermo
        .filter((t) => t.value != null)
        .map((t) => ({
          time: toChartTime(t.time),
          value: t.value as number,
          color: tempColor(t.value as number),
        }));
      thermoSeries.setData(thermoPoints);
      // Latest-value connector line (user, 2026-11-28: 我想要一条跟
      // 日K线一样的红色虚线，让温度计连接到标签上最新走势；最新的
      // 什么颜色的标签，那就用什么样的虚线）: the temperature
      // curve's last point used to stop short of its right-axis
      // last-value tag, leaving the two visually disconnected. Draw a
      // dashed price line at the latest temperature — the same style
      // as the candle series' built-in last-price line (1px dashed,
      // the library default the day-K line uses) — running from the
      // curve's end across to the tag. Its color is the latest
      // point's own gradient color, which is exactly the color the
      // library paints the last-value tag with, so line and tag
      // always match and both shift together when the temperature
      // moves to another band. No axis label of its own: the tag
      // already reads the value. The candle chart's own last-price
      // line is untouched.
      const latestThermo = thermoPoints[thermoPoints.length - 1];
      if (latestThermo) {
        thermoSeries.createPriceLine({
          price: latestThermo.value,
          color: tempColor(latestThermo.value),
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: false,
          title: "",
        });
      }
      // Threshold lines as price lines on the temperature series:
      // dotted, 1px, no axis label (the 0–100 axis already reads
      // clearly), colored with the temperature gradient's own ends
      // (user, 2026-11-28): the 高温线 takes the hot-end red
      // (rgb(255,15,15), the gradient's 80+ color) and the 低温线
      // the cold-end blue (rgb(0,0,255), the gradient's 20 color) —
      // they used to both be white solid lines.
      if (data.settings.showThreshold2) {
        thermoSeries.createPriceLine({
          price: data.settings.threshold2,
          color: "#0000ff",
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: false,
          title: "",
        });
      }
      if (data.settings.showThreshold1) {
        thermoSeries.createPriceLine({
          price: data.settings.threshold1,
          color: "#ff0f0f",
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: false,
          title: "",
        });
      }
    }

    if (!rangeAppliedRef.current && data.candles.length > 0) {
      rangeAppliedRef.current = true;
      if (period === "day" && data.candles.length > DAY_DEFAULT_VISIBLE_BARS) {
        // Day chart default view: roughly the last six months of trading
        // days, right-aligned on the latest candle with a small right
        // margin. Older candles stay loaded — the user scrolls/drags left
        // to reach them. Applied to both charts (the range sync would
        // propagate it anyway; setting both keeps the first paint
        // aligned).
        const count = data.candles.length;
        const range = { from: count - DAY_DEFAULT_VISIBLE_BARS, to: count - 1 + 2 };
        candleChart.timeScale().setVisibleLogicalRange(range);
        thermoChart.timeScale().setVisibleLogicalRange(range);
      } else {
        candleChart.timeScale().fitContent();
        thermoChart.timeScale().fitContent();
      }
    } else if (rangeAppliedRef.current && savedRangeRef.current) {
      // Series rebuild (a toggle like 温度染色， an MA switch, a
      // settings save, a data refresh): the teardown in the previous
      // cleanup left the shared time axis in the corrupted state
      // described by savedRangeRef — restore the exact range the user
      // was looking at, on both charts (the range sync would propagate
      // it anyway; setting both keeps the first repaint aligned).
      candleChart.timeScale().setVisibleLogicalRange(savedRangeRef.current);
      thermoChart.timeScale().setVisibleLogicalRange(savedRangeRef.current);
    }

    return () => {
      // Snapshot the visible range BEFORE the series come off: once
      // they are gone the time scale is empty and the range reads
      // back corrupted (see savedRangeRef). The charts themselves are
      // still alive here — they are only removed by the mount
      // effect's cleanup, which does not run on a series rebuild.
      try {
        const current = candleChart.timeScale().getVisibleLogicalRange();
        if (current) savedRangeRef.current = current;
      } catch {
        // chart already disposed
      }
      for (const { chart, series } of created) {
        try {
          chart.removeSeries(series as ISeriesApi<SeriesType>);
        } catch {
          // chart already disposed
        }
      }
      candleSeriesRef.current = null;
      thermoSeriesRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, maKey, barColorOn]);

  return (
    <div className="absolute inset-0 flex flex-col">
      {/* Candle chart: flexes over whatever height the thermometer
          chart's fixed band below leaves. */}
      <div className="relative min-h-0 flex-1">
        <div
          ref={candleElRef}
          className="absolute inset-0"
          style={{ left: CHART_AXIS_WIDTH, touchAction: "none" }}
          aria-label="K线图表"
        />
        {/* Crosshair value tag over the right axis (light yellow,
            dashed border), driven by the mount effect's handler. */}
        <div
          ref={candleTagRef}
          aria-hidden="true"
          className="num pointer-events-none absolute right-0 z-20 flex items-center justify-center whitespace-nowrap"
          style={crosshairTagStyle}
        />
      </div>
      {/* Thermometer chart: FIXED height, the same as the 今日分时
          panel above (user, 2026-11-28: 尽量缩小到跟分时图） — plain
          CSS, identical for every symbol and period. Its control
          stack （温度染色 / 设置） sits in the blank LEFT margin
          column (the chart itself starts at CHART_AXIS_WIDTH, since
          its real axis moved to the right), VERTICALLY CENTERED on
          this chart's height (user, 2026-11-28: 温度染色、设置改成
          上下居中……是放在左边 — moved from the right edge, where it
          covered the curve's tail), with 温度染色's toggle above its
          label (user, 2026-11-28: 按钮在上面，文字在下面）. This
          column is the same CHART_AXIS_WIDTH wide and starts at the
          same inset as the upper left control column （日K / 周K /
          自动刷新 / MA) — this container sits inside the parent's
          mx-1 chart box, that column at the parent's left-1 — so
          both stacks' horizontal centers fall on one vertical line
          (user, 2026-11-28: 是跟上面的日K、周K还有MA5这些居中对齐）.
          The stack carries ONLY these two controls: the 「温度计 57.01」
          readout text stays hidden — the current temperature already
          reads off the green last-value tag on the chart's RIGHT
          axis. The stack itself lets pointer events through to the
          chart; only the controls take them. */}
      <div className="relative h-[108px] shrink-0 border-t border-[var(--border)] sm:h-[150px]">
        <div
          ref={thermoElRef}
          className="absolute inset-0"
          style={{ left: CHART_AXIS_WIDTH, touchAction: "none" }}
          aria-label="温度计图表"
        />
        <div
          ref={thermoTagRef}
          aria-hidden="true"
          className="num pointer-events-none absolute right-0 z-20 flex items-center justify-center whitespace-nowrap"
          style={crosshairTagStyle}
        />
        <div
          className="pointer-events-none absolute top-1/2 z-10 flex -translate-y-1/2 justify-center"
          style={{ left: 0, width: CHART_AXIS_WIDTH }}
          aria-label="温度计"
        >
          <span className="pointer-events-auto flex flex-col items-center gap-1 rounded bg-[#131722]/45 px-1 py-1">
            <label className="flex cursor-pointer flex-col items-center gap-0.5 text-[10px] whitespace-nowrap text-[var(--dim)] sm:text-[11px]">
              <input
                type="checkbox"
                checked={barColorOn}
                onChange={(e) => onBarColorChange(e.target.checked)}
                className="h-3.5 w-3.5 shrink-0 accent-[#00b2a9]"
              />
              温度染色
            </label>
            <button
              type="button"
              onClick={onOpenThermoSettings}
              aria-label="温度计设置"
              className="min-h-5 shrink-0 rounded px-1.5 py-0.5 text-[10px] whitespace-nowrap text-[var(--dim)] hover:text-[var(--text)] sm:text-[11px]"
            >
              设置
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * Today's intraday line, embedded above the day candles. The vertical axis
 * shows the day's return in percent relative to the previous close (not the
 * price): a dotted 0% baseline marks the prev close, the dashed line is the
 * session average in the same percent units, and the session's highest /
 * lowest return points are dotted red / green with their value labels drawn
 * as HTML overlays — the highest above its dot, the lowest below its dot —
 * horizontally centered on the dot but
 * clamped inside the panel, so a label on a point at the very start of the
 * session is never clipped off the left edge of the panel the way a
 * centered chart marker label was. When no prev close is known the panel
 * falls back to raw prices.
 * The time axis always spans the full trading session: minutes after the
 * last traded point (and before the first) are padded with whitespace, so
 * mid-session the not-yet-traded part of the day stays blank instead of
 * the elapsed line stretching across the whole panel.
 * US symbols span the full 24-hour trading cycle instead (overnight from
 * 20:00 ET the previous evening through the post-market close at 20:00
 * ET), with the axis pinned to China time (Asia/Shanghai).
 * Keyed by the parent per (symbol, session date).
 */
function IntradayPanel({ data }: { data: ChartData }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  // Live price-series handle for the crosshair tag's coordinate
  // conversion (the series is recreated by the data effect), and the
  // HTML crosshair value tag itself (light yellow, dashed border —
  // same treatment as the candle / thermometer charts).
  const priceSeriesRef = useRef<ISeriesApi<SeriesType> | null>(null);
  const tagRef = useRef<HTMLDivElement>(null);
  // Point count of the line series (session minutes + whitespace
  // padding), published by the data effect for the mount effect's
  // manual drag clamp (see attachClampedDrag).
  const pointCountRef = useRef(0);
  // Pixel positions of the extreme-return labels, computed from the chart's
  // own coordinate conversion and rendered as HTML overlays (highest above
  // its dot, lowest below its dot).
  const [extremeLabels, setExtremeLabels] = useState<{
    hi: { left: number; top: number; text: string } | null;
    lo: { left: number; top: number; text: string } | null;
  }>({ hi: null, lo: null });
  // US stocks: full 24-hour cycle (overnight included) on a China-time
  // axis, so every point time in this panel goes through the Shanghai
  // shift instead of the viewer's own timezone shift.
  const isUS = data.symbol.endsWith(".US");
  const toTime = isUS ? toShanghaiTime : toChartTime;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const chart = createChart(el, {
      width: el.clientWidth,
      height: el.clientHeight,
      layout: {
        background: { color: "#131722" },
        textColor: "#787b86",
        fontSize: 10,
        // Hide the chart library's built-in TradingView attribution logo.
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: "#1e2530" },
        horzLines: { color: "#1e2530" },
      },
      // Native crosshair price label off — the HTML tag renders it
      // instead (light yellow, dashed border), like the charts below.
      crosshair: { horzLine: { labelVisible: false } },
      // Drag scrolling is manual, clamped before every set, exactly
      // like the candle / thermometer pair below (see
      // attachClampedDrag): the library's gesture-anchored drag
      // could not be clamped mid-drag and overshot past the
      // half-blank limit until the finger lifted. The user asked for
      // the same guarantee here （全天时分图也是一样的效果）.
      // Wheel scrolling stays with the library.
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: false,
        horzTouchDrag: false,
        vertTouchDrag: false,
      },
      rightPriceScale: {
        borderColor: "#2a2e39",
        // Fixed axis width shared with the candle chart below, so the
        // two plot areas' right edges form one vertical line.
        minimumWidth: CHART_AXIS_WIDTH,
      },
      timeScale: {
        borderColor: "#2a2e39",
        timeVisible: true,
        secondsVisible: false,
        // Keep a couple of bars of air at the right edge so the final
        // time tick label is not clipped by the panel edge.
        rightOffset: 2,
        // A full US 24-hour cycle is ~1470 one-minute bars; at the
        // default 0.5px minimum bar spacing they cannot fit a phone-width
        // panel, and the visible range gets clamped to the cycle's tail.
        // A line series reads fine at much thinner spacing.
        minBarSpacing: 0.1,
      },
    });
    chartRef.current = chart;
    const onTag = makeCrosshairTagHandler(
      chart,
      () => priceSeriesRef.current,
      () => tagRef.current,
    );
    chart.subscribeCrosshairMove(onTag);
    // Manual clamped drag (see attachClampedDrag), with the same
    // touch long-press tracking stand-down as the pair charts: a
    // crosshair-move event with a time while the touch is held
    // still means tracking mode, and the wiring does not scroll
    // that gesture.
    let touchCrosshairSeen = false;
    const noteCrosshair = (param: MouseEventParams<Time>) => {
      if (param.time !== undefined) touchCrosshairSeen = true;
    };
    chart.subscribeCrosshairMove(noteCrosshair);
    const detachDrag = attachClampedDrag(el, {
      getRange: () => chart.timeScale().getVisibleLogicalRange(),
      setRange: (range) => chart.timeScale().setVisibleLogicalRange(range),
      getBarCount: () => pointCountRef.current,
      getPlotWidth: () => chart.timeScale().width(),
      // This panel's own time axis is visible: drags starting on it
      // belong to the library's axis scaling.
      bottomStripPx: 26,
      onGestureStart: () => {
        touchCrosshairSeen = false;
      },
      shouldScroll: (pointerType) =>
        pointerType === "mouse" || !touchCrosshairSeen,
    });
    const ro = new ResizeObserver(() => {
      chart.applyOptions({ width: el.clientWidth, height: el.clientHeight });
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      detachDrag();
      chart.unsubscribeCrosshairMove(noteCrosshair);
      chart.unsubscribeCrosshairMove(onTag);
      chart.remove();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const created: unknown[] = [];
    let markersApi: { detach: () => void } | null = null;

    // Percent mode: every value is the return vs the previous close, so the
    // axis reads directly as 收益率. Falls back to raw prices without one.
    const prevClose = data.quote?.prevClose ?? null;
    const pctMode = prevClose != null && prevClose !== 0;
    const toVal = (price: number) =>
      pctMode
        ? ((price - (prevClose as number)) / (prevClose as number)) * 100
        : price;

    const priceSeries = chart.addSeries(LineSeries, {
      color: "#4f8ff7",
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      ...(pctMode
        ? {
            priceFormat: {
              type: "custom" as const,
              minMove: 0.01,
              formatter: (v: number) =>
                `${v > 0 ? "+" : ""}${v.toFixed(2)}%`,
            },
          }
        : isUsEquity(data.symbol)
          ? {
              // Raw-price fallback (no prev close): US equities still
              // read at 3 decimals, like every other price display.
              priceFormat: {
                type: "price" as const,
                precision: 3,
                minMove: 0.001,
              },
            }
          : {}),
    });
    created.push(priceSeries);
    priceSeriesRef.current = priceSeries;
    // Leave headroom above the peak and below the trough so the extreme
    // return labels are not clipped by the panel edges. The top band is
    // ~42px (not the old flat 14%): the period-controls overlay
    // （日K/周K/自动刷新） now sits on this panel's top-left corner
    // (user, 2026-11-28), and the curve's peak — the day's key move —
    // must stay below it, never behind the controls. Expressed against
    // the measured panel height so the band is 42px on the 104px phone
    // panel and the 150px desktop one alike.
    const panelH = containerRef.current?.clientHeight ?? 104;
    priceSeries.priceScale().applyOptions({
      scaleMargins: {
        top: Math.min(0.42, 42 / Math.max(80, panelH)),
        bottom: 0.14,
      },
    });
    // Pad the axis to the full trading session: whitespace minutes before
    // the first point and after the last one reserve their share of the
    // width without drawing anything, so the line never stretches to fill
    // the panel before the session is over. Minutes inside the elapsed
    // range are left alone so the line stays connected.
    const session = isUS
      ? usCycleBounds(data.intradayDate)
      : sessionBounds(data.symbol, data.intradayDate);
    const firstPoint = data.intraday[0];
    const lastPoint = data.intraday[data.intraday.length - 1];
    type LinePoint = { time: UTCTimestamp; value: number } | { time: UTCTimestamp };
    const linePoints: LinePoint[] = data.intraday.map((p) => ({
      time: toTime(p.time),
      value: toVal(p.price),
    }));
    if (session && firstPoint && lastPoint) {
      const existing = new Set(data.intraday.map((p) => p.time));
      for (const [segStart, segEnd] of session.segments) {
        for (let t = segStart; t <= segEnd; t += 60) {
          if (
            !existing.has(t) &&
            (t < firstPoint.time || t > lastPoint.time)
          ) {
            linePoints.push({ time: toTime(t) });
          }
        }
      }
      // Blank minutes past the end of the visible range give the final
      // time tick label room (about half a label's width of bars), so it
      // is not clipped by the panel's right edge.
      const rangeEnd = Math.max(session.end, lastPoint.time);
      for (let t = rangeEnd + 60; t <= rangeEnd + 1800; t += 60) {
        if (!existing.has(t)) linePoints.push({ time: toTime(t) });
      }
      linePoints.sort((a, b) => (a.time as number) - (b.time as number));
    }
    priceSeries.setData(linePoints);
    pointCountRef.current = linePoints.length;
    // Latest-value connector line (user, 2026-11-28: 全天时图也是要
    // 一样效果）: same treatment the thermometer just got — a dashed
    // price line at the latest intraday value, running from the
    // curve's last point across to the right-axis last-value tag, so
    // the two no longer sit visually disconnected. The tag's color is
    // this series' own line color (the library paints the last-value
    // tag with it), so the dashed line takes the same #4f8ff7 and
    // line and tag always match. No axis label of its own: the tag
    // already reads the value. The 0% dotted baseline and the average
    // line below are untouched.
    if (lastPoint) {
      priceSeries.createPriceLine({
        price: toVal(lastPoint.price),
        color: "#4f8ff7",
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: false,
        title: "",
      });
    }
    if (data.intraday.some((p) => p.avgPrice != null)) {
      const avgSeries = chart.addSeries(LineSeries, {
        color: "#ffb74d",
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
      });
      created.push(avgSeries);
      avgSeries.setData(
        data.intraday
          .filter((p) => p.avgPrice != null)
          .map((p) => ({
            time: toTime(p.time),
            value: toVal(p.avgPrice as number),
          })),
      );
    }
    const first = data.intraday[0];
    const last = data.intraday[data.intraday.length - 1];
    if (prevClose != null && first && last) {
      // In percent mode this is the 0% baseline (the prev close itself).
      const baseSeries = chart.addSeries(LineSeries, {
        color: "#787b86",
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
      });
      created.push(baseSeries);
      // The baseline runs the whole session width, matching the padded
      // axis, not just the elapsed part.
      baseSeries.setData([
        {
          time: toTime(session ? Math.min(first.time, session.start) : first.time),
          value: toVal(prevClose),
        },
        {
          time: toTime(session ? Math.max(last.time, session.end) : last.time),
          value: toVal(prevClose),
        },
      ]);
    }
    // Mark the session's extreme points so far: a red dot on the highest
    // return, a green dot on the lowest. The value labels are NOT marker
    // text — lightweight-charts centers marker text on the point, so a
    // trough at the session open (a very common case) pushed half the label
    // off the left edge of the panel. Instead the labels are HTML overlays
    // placed above the dot, centered on it horizontally but clamped inside
    // the panel on every side, so they never overflow the frame.
    let placeLabels: (() => void) | null = null;
    if (first) {
      let hi = first;
      let lo = first;
      for (const p of data.intraday) {
        if (p.price > hi.price) hi = p;
        if (p.price < lo.price) lo = p;
      }
      const fmtVal = (price: number) =>
        pctMode ? fmtPct(toVal(price)) : fmtPriceSym(data.symbol, price);
      const markers: SeriesMarker<UTCTimestamp>[] = [
        {
          time: toTime(hi.time),
          position: "inBar",
          shape: "circle",
          color: UP,
        },
      ];
      if (lo.time !== hi.time) {
        markers.push({
          time: toTime(lo.time),
          position: "inBar",
          shape: "circle",
          color: DOWN,
        });
      }
      markersApi = createSeriesMarkers(priceSeries, markers);
      const extremes = {
        hi: { time: toTime(hi.time), value: toVal(hi.price), text: fmtVal(hi.price) },
        lo:
          lo.time !== hi.time
            ? { time: toTime(lo.time), value: toVal(lo.price), text: fmtVal(lo.price) }
            : null,
      };
      placeLabels = () => {
        const el = containerRef.current;
        if (!el) return;
        const width = el.clientWidth;
        const height = el.clientHeight;
        const place = (ex: typeof extremes.hi, below: boolean) => {
          const x = chart.timeScale().timeToCoordinate(ex.time);
          const y = priceSeries.priceToCoordinate(ex.value);
          if (x == null || y == null) return null;
          // Rough rendered size of the label text at 11px; enough to center
          // it on the dot and clamp, the pill's own padding is included.
          const labelW = ex.text.length * 6.6 + 10;
          const labelH = 16;
          // The right price axis is part of the container width: keep the
          // label inside the plot area so it never covers the axis ticks
          // or the last-value tag when its dot sits at the session close.
          let axisW = CHART_AXIS_WIDTH;
          try {
            axisW = chart.priceScale("right").width() || axisW;
          } catch {
            // keep the fallback width
          }
          const plotRight = Math.max(labelW + 4, width - axisW);
          // Centered on the dot horizontally; the highest label sits above
          // its dot, the lowest below its dot (user asked: 绿色在圆点下方).
          // Clamped on every side so the label stays fully inside the panel
          // even when the dot sits at the session open (left edge) or at
          // the very top / bottom.
          const compute = (belowSide: boolean) => ({
            left: Math.max(
              2,
              Math.min(x - labelW / 2, plotRight - labelW - 2),
            ),
            top: Math.max(
              labelH / 2 + 2,
              Math.min(belowSide ? y + 14 : y - 14, height - labelH / 2 - 2),
            ),
            text: ex.text,
          });
          let placed = compute(below);
          // The period-controls overlay （日K/周K/自动刷新， rendered by
          // App) covers this panel's top-left corner — in panel
          // coordinates roughly left < 140, top < 38. A label landing
          // in that rectangle would be half-hidden behind the controls
          // (the day's peak label sits exactly there when the high
          // prints early in the session), so flip it to the other side
          // of its dot instead; the side it flips to is always clear
          // of the overlay band.
          if (placed.left < 140 && placed.top - labelH / 2 < 38) {
            placed = compute(!below);
          }
          return placed;
        };
        setExtremeLabels({
          hi: place(extremes.hi, false),
          lo: extremes.lo ? place(extremes.lo, true) : null,
        });
      };
    }
    // Always show the whole trading session: set the visible range
    // explicitly to the session bounds (widened to cover any points
    // outside them, e.g. pre/post-market prints, plus the blank minutes
    // padded past the end so the final tick label is not clipped).
    // fitContent() alone fit only the traded points when the stored
    // session was partial (e.g. a US stock whose points start mid-day),
    // stretching the elapsed line across the whole panel.
    if (session && firstPoint && lastPoint) {
      chart.timeScale().setVisibleRange({
        // Half an hour of air before the session start as well, so the
        // first tick label (09:00 for the US cycle) is not clipped by the
        // panel's left edge the way the final one was at the right.
        from: toTime(Math.min(session.start, firstPoint.time) - 1800),
        to: toTime(Math.max(session.end, lastPoint.time) + 1800),
      });
    } else {
      chart.timeScale().fitContent();
    }
    // Position the extreme labels once coordinates settle, and keep them
    // glued to their dots when the panel resizes or the visible range moves.
    let raf = 0;
    let labelRo: ResizeObserver | null = null;
    if (placeLabels) {
      const place = placeLabels;
      raf = requestAnimationFrame(place);
      chart.timeScale().subscribeVisibleLogicalRangeChange(place);
      const el = containerRef.current;
      if (el) {
        labelRo = new ResizeObserver(place);
        labelRo.observe(el);
      }
    }
    return () => {
      if (raf) cancelAnimationFrame(raf);
      priceSeriesRef.current = null;
      if (placeLabels) {
        chart.timeScale().unsubscribeVisibleLogicalRangeChange(placeLabels);
      }
      labelRo?.disconnect();
      setExtremeLabels({ hi: null, lo: null });
      try {
        markersApi?.detach();
      } catch {
        // chart already disposed
      }
      for (const s of created) {
        try {
          chart.removeSeries(s as ISeriesApi<SeriesType>);
        } catch {
          // chart already disposed
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  return (
    // The whole panel is shifted right by CHART_AXIS_WIDTH (user,
    // 2026-11-28: 分时图跟日K线、温度计对齐）: the charts below
    // reserve a 62px blank LEFT column (their axes are on the right)
    // that this panel does not have, so without the shift the
    // intraday plot stretched 62px further left than the candle and
    // thermometer plots and the three frames' left edges disagreed.
    // With the shift, this panel's plot area spans exactly the same
    // [62, width − 62] band as the panes below: left edges and right
    // edges (its own right axis is the same pinned 62px) form single
    // vertical lines down the whole chart column. The blank column
    // also gives the period controls overlaid at the section's
    // top-left (in App) a quiet home.
    <div
      className="absolute inset-y-0 right-0"
      style={{ left: CHART_AXIS_WIDTH }}
    >
      <div
        ref={containerRef}
        className="absolute inset-0"
        style={{ touchAction: "none" }}
        aria-label="今日分时收益率图"
      />
      {/* Crosshair value tag over the right axis (light yellow,
          dashed border), driven by the mount effect's handler. */}
      <div
        ref={tagRef}
        aria-hidden="true"
        className="num pointer-events-none absolute right-0 z-20 flex items-center justify-center whitespace-nowrap"
        style={crosshairTagStyle}
      />
      {extremeLabels.hi && (
        <span
          className="num pointer-events-none absolute z-10 -translate-y-1/2 whitespace-nowrap rounded bg-[#131722]/85 px-1 text-[11px] font-semibold"
          style={{ left: extremeLabels.hi.left, top: extremeLabels.hi.top, color: UP }}
        >
          {extremeLabels.hi.text}
        </span>
      )}
      {extremeLabels.lo && (
        <span
          className="num pointer-events-none absolute z-10 -translate-y-1/2 whitespace-nowrap rounded bg-[#131722]/85 px-1 text-[11px] font-semibold"
          style={{ left: extremeLabels.lo.left, top: extremeLabels.lo.top, color: DOWN }}
        >
          {extremeLabels.lo.text}
        </span>
      )}
    </div>
  );
}

/**
 * Progress fill for the 同步长桥 button (user, 2026-11-27: 给我一个
 * 胶囊进度，里面是同步长桥，这样我就做到心中有数了； the shape became
 * a rounded-rectangle box matching the search input on 2026-11-29, the
 * progress behaviour unchanged). The background
 * sync task exposes no real percentage — only its lifecycle via
 * taskStatus — so the capsule runs a staged estimate: it starts at 10%
 * and eases asymptotically toward a 90% cap while the task runs (fast at
 * first, slower as a long sync drags on), then jumps to a true 100% only
 * when the server verifies the sync's watchlist ingest actually landed
 * (a task that ends without writing is shown as 同步失败， never as
 * completion). The stage wording follows the same bands so the number
 * never claims more than it knows.
 */
function stagedSyncProgress(startedAtMs: number, nowMs: number = Date.now()): number {
  const elapsedSec = Math.max(0, (nowMs - startedAtMs) / 1000);
  const p = 10 + 80 * (1 - Math.exp(-elapsedSec / 90));
  return Math.min(90, Math.max(10, Math.floor(p)));
}
function syncStageLabel(progress: number): string {
  if (progress < 35) return "读取长桥分组";
  if (progress < 70) return "拉取报价行情";
  return "写入自选列表";
}
// Same-device fallback for restoring the capsule after a reload: the
// task id + start time of the in-flight sync, mirrored from the server's
// getSyncStatus record. The server record is authoritative; this only
// covers a sync started before that record existed.
const SYNC_TASK_STORAGE_KEY = "lb-sync-task-v1";

function RefreshIcon({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`h-4 w-4 ${spinning ? "animate-spin" : ""}`}
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}

// Two opposing arrows for the 切换持仓 (switch group) button.
function SwapIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-3.5 w-3.5 shrink-0"
      aria-hidden="true"
    >
      <path d="M8 3 4 7l4 4" />
      <path d="M4 7h16" />
      <path d="m16 21 4-4-4-4" />
      <path d="M20 17H4" />
    </svg>
  );
}

/**
 * Watchlist row sparkline (user, 2026-11-27: 长桥 App 式的一天走势
 * 缩略图）: the day's return in percent vs the prev close, shipped
 * downsampled by getOverview (≤60 {ts, v} points, same basis as the
 * big intraday panel). A dashed line marks the 0% prev-close baseline
 * across the FULL box width; the line is red when the latest point
 * sits at/above it and green below （红涨绿跌， so the color follows
 * the day's direction).
 *
 * UNIFIED AXES (user, 2026-11-27: 缩略图对不齐，币圈更明显）: the
 * horizontal axis is NOT each row's own data range. Every point is
 * placed by its timestamp inside the same one-day window the big
 * intraday panel uses — the full 24-hour cycle for the point's
 * session date (usCycleBounds: 20:00 ET the previous evening →
 * 20:00 ET, i.e. Beijing 09:00 → next-day 09:00 under EST), derived
 * from the last point exactly the way the ingest derives the stored
 * session date. Data that starts late begins mid-box, data that ends
 * early stops mid-box, and the untraded head/tail stays blank — so
 * the same moment lands on the same x in every row, US stocks and
 * BTC/ETH alike. Only the vertical axis stays per-row (each symbol
 * scaled to its own day range so small moves stay readable). The box
 * itself is fixed (52px on phones, 56px from sm up, 28px tall) and
 * sits in a fixed grid column in every row, so all thumbnails' left
 * and right edges form two straight vertical lines; with fewer than
 * two points it renders the same box with only the faint baseline,
 * so a stock whose intraday data has not arrived yet never shifts
 * the row's height or layout.
 */
function Sparkline({ points }: { points: { ts: number; v: number }[] }) {
  const W = 64;
  const H = 28;
  const last = points[points.length - 1];
  const hasLine = points.length >= 2 && last != null;
  let line = "";
  let fill = "";
  let zeroY = H / 2;
  if (hasLine && last) {
    let min = 0;
    let max = 0;
    for (const p of points) {
      if (p.v < min) min = p.v;
      if (p.v > max) max = p.v;
    }
    // The baseline (0) is always inside the range; pad a touch and keep
    // a minimum span so a near-flat day does not blow up into noise.
    const span = Math.max(max - min, 0.2);
    const pad = span * 0.12;
    min -= pad;
    max += pad;
    const y = (v: number) => ((max - v) / (max - min)) * (H - 2) + 1;
    zeroY = y(0);
    // Shared day window for every row: the session date comes from
    // the last point the same way the server ingest derives it
    // (ET date of last ts + 4h), and the window is the big panel's
    // 24-hour cycle for that date. Points outside the window (a stray
    // print past the cycle close) clamp to the edge.
    const bounds = usCycleBounds(etDateOf(last.ts + 4 * 3600));
    const winStart = bounds ? bounds.start : (points[0]?.ts ?? last.ts);
    const winEnd = bounds ? bounds.end : last.ts;
    const winSpan = Math.max(winEnd - winStart, 1);
    const x = (ts: number) =>
      Math.min(W, Math.max(0, ((ts - winStart) / winSpan) * W));
    line = points
      .map((p) => `${x(p.ts).toFixed(1)},${y(p.v).toFixed(1)}`)
      .join(" ");
    const firstX = x(points[0]?.ts ?? winStart);
    const lastX = x(last.ts);
    fill = `${firstX.toFixed(1)},${zeroY.toFixed(1)} ${line} ${lastX.toFixed(1)},${zeroY.toFixed(1)}`;
  }
  const color = last != null && last.v < 0 ? DOWN : UP;
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="h-7 w-[3.25rem] shrink-0 sm:w-14"
      aria-hidden="true"
      preserveAspectRatio="none"
    >
      {hasLine && (
        <polygon points={fill} fill={color} opacity={0.12} stroke="none" />
      )}
      <line
        x1={0}
        x2={W}
        y1={zeroY}
        y2={zeroY}
        stroke="#787b86"
        strokeWidth={1}
        strokeDasharray="3 3"
        opacity={hasLine ? 0.7 : 0.4}
        vectorEffect="non-scaling-stroke"
      />
      {hasLine && (
        <polyline
          points={line}
          fill="none"
          stroke={color}
          strokeWidth={1.5}
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      )}
    </svg>
  );
}

/** One numeric row of the 温度计 settings panel (label left, input right — the TV inputs dialog layout). */
function ThermoNumRow({
  label,
  value,
  onChange,
  fieldProps,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  fieldProps?: Record<string, unknown>;
}) {
  return (
    <label className="flex items-center justify-between gap-3 py-1.5">
      <span className="text-sm">{label}</span>
      <input
        {...fieldProps}
        type="number"
        value={Number.isFinite(value) ? value : ""}
        onChange={(e) => onChange(e.target.valueAsNumber)}
        className="num w-24 shrink-0 rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-1.5 text-right text-sm outline-none focus:border-[var(--accent)]"
      />
    </label>
  );
}

/** One checkbox row of the 温度计 settings panel (checkbox left, as in TV). */
function ThermoCheckRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 py-1.5">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="h-4 w-4 shrink-0 accent-[#00b2a9]"
      />
      <span className="text-sm">{label}</span>
    </label>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const [period, setPeriod] = useState<PeriodKey>("day");
  const [maOn, setMaOn] = useState<Record<number, boolean>>({
    5: false,
    30: false,
    120: false,
    225: true,
  });
  // 温度计 barcolor toggle (Pine paints every candle with its
  // temperature color; in the space it is a switch, default off, so the
  // 红涨绿跌 candles survive — user, 2026-11-28). Session state only.
  const [barColorOn, setBarColorOn] = useState(false);
  // Thermometer settings panel: the draft is non-null while the panel
  // is open; saving goes through saveThermoSettings and the chart /
  // overview queries are invalidated so everything recomputes.
  const [settingsDraft, setSettingsDraft] = useState<ThermoSettings | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  // Auto-refresh defaults ON on every page open (user, 2026-11-27). This is
  // plain session state — never persisted — so a manual uncheck lasts only
  // for the current visit and the next open starts enabled again.
  const [autoRefresh, setAutoRefresh] = useState(true);
  // The quote display no longer needs a wall-clock tick: since
  // 2026-11-28 it is resolved purely from the stored quotes' own
  // timestamps (newest of 盘中/盘前/盘后/夜盘 wins), so a badge flips
  // exactly when a refresh lands a newer quote — nothing to re-resolve
  // between refreshes.
  const [tasks, setTasks] = useState<{ id: string; label: string }[]>([]);
  // 同步长桥 capsule progress state. The sync task is deliberately NOT
  // tracked through the generic `tasks` list: it has its own lifecycle
  // (running → done/failed flash → idle) driven by the helpers below, so
  // the capsule can show a staged percentage while it runs and a brief
  // 同步完成 / 同步失败 state when taskStatus settles it.
  const [syncPhase, setSyncPhase] = useState<
    "idle" | "running" | "done" | "failed"
  >("idle");
  const [syncProgress, setSyncProgress] = useState(0);
  const [syncTaskId, setSyncTaskId] = useState<string | null>(null);
  const syncStartedAtRef = useRef<number | null>(null);
  // Poll ticks spent waiting for proof that a finished sync task actually
  // landed its watchlist ingest (see the sync poll effect below).
  const syncVerifyAttemptsRef = useRef(0);
  const syncResetTimerRef = useRef<number | null>(null);
  const syncResumeCheckedRef = useRef(false);
  const [addInput, setAddInput] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // Refresh-start bookkeeping for the two auto-refresh mutations (user,
  // 2026-11-27: the red 「图表刷新没能启动」 notice kept appearing while
  // the data was visibly fresh). Two defects combined: (1) several
  // triggers — the 15s auto-refresh round, the staleness effect, the
  // empty-state button — could start overlapping refreshes for the same
  // chart, and a start that lost that race surfaced as a failure even
  // though its twin succeeded and the data was new; (2) once set, the
  // notice was never cleared by a later success, so one transient
  // failure stayed on screen forever. The refs below single-flight the
  // starts (a start already in flight for the same target absorbs the
  // duplicate instead of racing it) and count CONSECUTIVE failed starts:
  // the notice only shows after two in a row, and the next success
  // clears it and resets the count.
  const chartRefreshInFlightRef = useRef<Set<string>>(new Set());
  // Render-visible mirror of the in-flight set (user, 2026-11-29: 新增
  // 股票后在周 K 空状态点「拉取数据」按钮毫无反应）. The ref alone only
  // guards duplicates: a pull started by the staleness effect or the
  // auto-refresh round — or by the button itself — changed nothing on
  // screen while the synchronous server call ran (a new symbol's call
  // also backfills ~5 years of history server-side, so it can take a
  // while), `busy` stayed false because no background task exists yet,
  // and a tap during the flight was silently absorbed by the guard.
  // The empty state reads this set instead, so a pull in flight shows
  // 「拉取中…」 from the moment it starts until it settles.
  const [chartPullKeys, setChartPullKeys] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const chartRefreshFailStreakRef = useRef(0);
  const quotesRefreshInFlightRef = useRef(false);
  const quotesRefreshFailStreakRef = useRef(0);

  const overview = useQuery({
    queryKey: ["overview"],
    queryFn: () => api.getOverview({}),
  });
  const items = useMemo(() => overview.data?.items ?? [], [overview.data]);
  const memberships = useMemo(
    () => overview.data?.memberships ?? [],
    [overview.data],
  );
  // Watchlist group tabs in the user's saved ranking (the server returns
  // rows already ordered by it): holdings first by default, then the user's
  // Longbridge custom groups, then everything without a custom group.
  // groupKey matches the server's keys for the moveGroupUp action.
  // A symbol can belong to several synced groups at once in Longbridge:
  // when membership rows exist
  // for a group, that tab lists the group's full membership — the same
  // stock appearing under two tabs — instead of only the rows whose
  // primary group it is.
  const sections = useMemo(() => {
    const out: { key: string; groupKey: string; label: string; rows: WatchItem[] }[] = [];
    const byKey = new Map<string, (typeof out)[number]>();
    const ensure = (groupKey: string, label: string) => {
      let sec = byKey.get(groupKey);
      if (!sec) {
        sec = { key: groupKey, groupKey, label, rows: [] };
        byKey.set(groupKey, sec);
        out.push(sec);
      }
      return sec;
    };
    const primaryKeyOf = (item: WatchItem) => {
      const custom =
        item.source !== "holding" &&
        item.groupName &&
        !SYSTEM_GROUP_NAMES.has(item.groupName)
          ? item.groupName
          : null;
      return {
        groupKey:
          item.source === "holding"
            ? "holding"
            : custom
              ? `g:${custom}`
              : "ungrouped",
        label: item.source === "holding" ? "持仓" : (custom ?? "未分组"),
      };
    };
    // The two synced groups lead as permanent tabs, present even before
    // any item or membership mentions them.
    for (const name of PERMANENT_GROUP_NAMES) {
      ensure(`g:${name}`, name);
    }
    // Section order: primary groups in the server's ranked item order,
    // then any membership-only groups in the server's ranked membership
    // order (a group whose members all have another primary group).
    for (const item of items) {
      const { groupKey, label } = primaryKeyOf(item);
      ensure(groupKey, label);
    }
    for (const m of memberships) {
      ensure(`g:${m.groupName}`, m.groupName);
    }
    const itemBySymbol = new Map(items.map((i) => [i.symbol, i]));
    const membersByGroup = new Map<string, typeof memberships>();
    for (const m of memberships) {
      const list = membersByGroup.get(m.groupName) ?? [];
      list.push(m);
      membersByGroup.set(m.groupName, list);
    }
    for (const sec of out) {
      if (sec.groupKey === "holding") {
        sec.rows = items.filter((i) => i.source === "holding");
      } else if (sec.groupKey.startsWith("g:")) {
        const members = membersByGroup.get(sec.groupKey.slice(2));
        if (members && members.length > 0) {
          sec.rows = members
            .map((m) => itemBySymbol.get(m.symbol))
            .filter((i): i is WatchItem => i != null);
        } else {
          sec.rows = items.filter(
            (i) => primaryKeyOf(i).groupKey === sec.groupKey,
          );
        }
      } else {
        // 未分组: no custom primary group and no synced-group membership.
        const memberSymbols = new Set(memberships.map((m) => m.symbol));
        sec.rows = items.filter(
          (i) =>
            primaryKeyOf(i).groupKey === "ungrouped" &&
            !memberSymbols.has(i.symbol),
        );
      }
    }
    // Empty sections drop out — EXCEPT the two permanent synced groups,
    // whose tabs must survive any add/remove/sync (user rule).
    return out.filter(
      (s) =>
        s.rows.length > 0 ||
        PERMANENT_GROUP_NAMES.some((n) => s.groupKey === `g:${n}`),
    );
  }, [items, memberships]);
  // The active tab defaults to the first-ranked one; a stored key whose
  // group disappeared (sync, removals) falls back to the first tab too.
  const [activeGroupKey, setActiveGroupKey] = useState<string | null>(null);
  const activeSection =
    sections.find((s) => s.groupKey === activeGroupKey) ?? sections[0] ?? null;
  const symbol =
    selected && items.some((i) => i.symbol === selected)
      ? selected
      : (items[0]?.symbol ?? null);

  const chart = useQuery({
    queryKey: ["chart", symbol, period],
    queryFn: () => api.getChart({ symbol: symbol as string, period }),
    enabled: symbol != null,
  });

  // Operative thermometer settings: the server's saved values ride
  // along with both payloads; the code defaults are only a pre-load
  // fallback.
  const thermoSettings: ThermoSettings =
    overview.data?.settings ?? chart.data?.settings ?? THERMO_DEFAULTS_CLIENT;
  const saveSettingsMut = useMutation({
    mutationFn: async (args: { settings: ThermoSettings }) =>
      await api.saveThermoSettings(args),
    onSuccess: () => {
      setSettingsDraft(null);
      setSettingsError(null);
      queryClient.invalidateQueries({ queryKey: ["chart"] });
      queryClient.invalidateQueries({ queryKey: ["overview"] });
    },
    onError: () => {
      setSettingsError("保存失败，请检查参数后重试");
    },
  });

  const openThermoSettings = () => {
    setSettingsError(null);
    setSettingsDraft({ ...thermoSettings });
  };

  const confirmThermoSettings = () => {
    if (!settingsDraft) return;
    // Mirror the server schema's ranges so a bad value is corrected
    // here in Chinese instead of surfacing a schema error.
    const nums: [number, number, number][] = [
      [settingsDraft.len, 2, 200],
      [settingsDraft.cool1, 0, 100],
      [settingsDraft.cool2, 0, 100],
      [settingsDraft.long, 2, 500],
      [settingsDraft.threshold1, 0, 100],
      [settingsDraft.threshold2, 0, 100],
    ];
    if (nums.some(([v, lo, hi]) => !Number.isFinite(v) || v < lo || v > hi)) {
      setSettingsError("参数需为整数且在允许范围内：回溯期数 2–200、门槛与阈值 0–100、长均线长度 2–500");
      return;
    }
    saveSettingsMut.mutate({ settings: settingsDraft });
  };

  const addTask = (taskId: string | null, label: string) => {
    if (!taskId) return;
    setTasks((prev) =>
      prev.some((t) => t.id === taskId) ? prev : [...prev, { id: taskId, label }],
    );
  };

  // --- 同步长桥 capsule helpers -------------------------------------------
  const clearSyncResetTimer = () => {
    if (syncResetTimerRef.current != null) {
      window.clearTimeout(syncResetTimerRef.current);
      syncResetTimerRef.current = null;
    }
  };
  const persistSyncTask = (taskId: string, startedAt: number) => {
    try {
      window.localStorage.setItem(
        SYNC_TASK_STORAGE_KEY,
        JSON.stringify({ taskId, startedAt }),
      );
    } catch {
      // storage unavailable (private mode etc.) — the server record in
      // getSyncStatus still restores the capsule on reload.
    }
  };
  const clearPersistedSyncTask = () => {
    try {
      window.localStorage.removeItem(SYNC_TASK_STORAGE_KEY);
    } catch {
      // nothing to clear
    }
  };
  /** Settle the capsule: 100% + 同步完成 (or a red 同步失败）, flash it
   *  for a few seconds, then return to the plain 同步长桥 button. */
  const finishSyncCapsule = (ok: boolean) => {
    clearSyncResetTimer();
    clearPersistedSyncTask();
    if (ok) {
      setSyncProgress(100);
      setSyncPhase("done");
    } else {
      setSyncPhase("failed");
    }
    queryClient.invalidateQueries();
    syncResetTimerRef.current = window.setTimeout(
      () => {
        syncResetTimerRef.current = null;
        setSyncPhase("idle");
        setSyncProgress(0);
        setSyncTaskId(null);
        syncStartedAtRef.current = null;
      },
      ok ? 2600 : 3400,
    );
  };
  /** (Re)enter the running state — from a click, or restored on page
   *  load with the task's original start time so the staged percentage
   *  continues from where it was instead of restarting at 10%. */
  const resumeSyncCapsule = (taskId: string, startedAt: number) => {
    clearSyncResetTimer();
    syncVerifyAttemptsRef.current = 0;
    syncStartedAtRef.current = startedAt;
    setSyncTaskId(taskId);
    setSyncPhase("running");
    setSyncProgress(stagedSyncProgress(startedAt));
    persistSyncTask(taskId, startedAt);
  };

  const refreshQuotesMut = useMutation({
    mutationFn: () => api.refreshQuotes({}),
    onSuccess: (r) => {
      // A successful start clears this mutation's own stale failure
      // notice and resets its consecutive-failure count.
      quotesRefreshFailStreakRef.current = 0;
      setActionError((prev) =>
        prev === QUOTES_REFRESH_START_ERROR ? null : prev,
      );
      addTask(r.taskId, "报价刷新");
      // Direct-channel (and Coinbase) refreshes finish synchronously
      // inside the call and return taskId null: no background task will
      // ever trip the task-poll invalidation, so refetch right away.
      // Without this the page kept showing first-load data until the
      // user switched symbols (a new chart query key refetches), which
      // read as "prices only update when I switch stocks".
      if (!r.taskId) {
        queryClient.invalidateQueries({ queryKey: ["overview"] });
        queryClient.invalidateQueries({ queryKey: ["chart"] });
      }
    },
    onError: () => {
      quotesRefreshFailStreakRef.current += 1;
      if (quotesRefreshFailStreakRef.current >= REFRESH_FAIL_NOTICE_THRESHOLD) {
        setActionError(QUOTES_REFRESH_START_ERROR);
      }
    },
    onSettled: () => {
      quotesRefreshInFlightRef.current = false;
    },
  });
  const refreshChartMut = useMutation({
    mutationFn: (args: { symbol: string; period: PeriodKey }) =>
      api.refreshChart({ symbol: args.symbol, period: args.period }),
    onSuccess: (r, args) => {
      // A successful start clears this mutation's own stale failure
      // notice and resets its consecutive-failure count — previously a
      // single failed start left 「图表刷新没能启动」 on screen forever,
      // even while every later refresh landed fresh data.
      chartRefreshFailStreakRef.current = 0;
      setActionError((prev) =>
        prev === CHART_REFRESH_START_ERROR ? null : prev,
      );
      addTask(r.taskId, "图表刷新");
      if (!r.taskId) {
        queryClient.invalidateQueries({
          queryKey: ["chart", args.symbol, args.period],
        });
        queryClient.invalidateQueries({ queryKey: ["overview"] });
      }
    },
    onError: () => {
      chartRefreshFailStreakRef.current += 1;
      if (chartRefreshFailStreakRef.current >= REFRESH_FAIL_NOTICE_THRESHOLD) {
        setActionError(CHART_REFRESH_START_ERROR);
      }
    },
    onSettled: (_r, _e, args) => {
      const key = `${args.symbol}:${args.period}`;
      chartRefreshInFlightRef.current.delete(key);
      setChartPullKeys((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    },
  });
  // Single-flight refresh starters: every trigger (auto-refresh round,
  // staleness effect, first-load pull, empty-state button) goes through
  // these, so a start already in flight for the same target absorbs the
  // duplicate call instead of racing it — the race whose loser used to
  // surface as a spurious 「没能启动」 failure.
  const startQuotesRefresh = () => {
    if (quotesRefreshInFlightRef.current) return;
    quotesRefreshInFlightRef.current = true;
    refreshQuotesMut.mutate();
  };
  const startChartRefresh = (symbol: string, period: PeriodKey) => {
    const key = `${symbol}:${period}`;
    if (chartRefreshInFlightRef.current.has(key)) return;
    chartRefreshInFlightRef.current.add(key);
    // Flip the visible 拉取中 state in the same tick as the tap, before
    // the mutation's network call returns anything.
    setChartPullKeys((prev) => new Set(prev).add(key));
    refreshChartMut.mutate({ symbol, period });
  };
  const syncMut = useMutation({
    mutationFn: () => api.syncWatchlist({}),
    // The capsule starts filling the moment the button is tapped, before
    // the spawn call returns, so there is never a dead click.
    onMutate: () => {
      clearSyncResetTimer();
      syncVerifyAttemptsRef.current = 0;
      syncStartedAtRef.current = Date.now();
      setSyncTaskId(null);
      setSyncPhase("running");
      setSyncProgress(10);
    },
    onSuccess: (r) => {
      if (r.taskId) {
        resumeSyncCapsule(r.taskId, syncStartedAtRef.current ?? Date.now());
      } else {
        // The server could not start a background task at all.
        finishSyncCapsule(false);
      }
    },
    onError: () => {
      setActionError("同步任务没能启动，请稍后再试");
      finishSyncCapsule(false);
    },
  });
  const addMut = useMutation({
    mutationFn: (raw: string) => api.addWatchItem({ symbol: raw }),
    onSuccess: (r) => {
      setAddInput("");
      setAddError(null);
      setSelected(r.symbol);
      // New stocks land in 观察持仓 by default — show that tab so the
      // user sees where the stock went.
      setActiveGroupKey("g:观察持仓");
      addTask(r.taskId, "新股拉取");
      queryClient.invalidateQueries({ queryKey: ["overview"] });
    },
    onError: (e) =>
      setAddError(
        e instanceof Error && e.message
          ? e.message
          : "添加失败，请检查代码格式（示例：1810.HK、TSLA.US）",
      ),
  });
  const removeMut = useMutation({
    mutationFn: (id: number) => api.removeWatchItem({ id }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["overview"] }),
    onError: () => setActionError("删除失败，请稍后再试"),
  });
  // Two-tap remove confirm for watchlist rows (观察持仓 since user
  // 2026-11-27; 主要持仓 added 2026-11-29 at the user's request): the
  // first tap on a row's small × arms it — the button turns into a red
  // 「确认删除」 pill — and a second tap within 10 seconds actually
  // removes the stock through removeWatchItem; letting the timer lapse
  // (or arming another row) disarms it. The window is deliberately
  // generous: on a phone the user may glance at the row before
  // confirming, and a too-tight fuse would read as the button ignoring
  // taps. A lightweight guard against phone mis-taps, no modal.
  const [confirmRemoveId, setConfirmRemoveId] = useState<number | null>(null);
  const confirmRemoveTimerRef = useRef<number | null>(null);
  const askRemove = (id: number) => {
    if (confirmRemoveId === id) {
      if (confirmRemoveTimerRef.current) {
        window.clearTimeout(confirmRemoveTimerRef.current);
        confirmRemoveTimerRef.current = null;
      }
      setConfirmRemoveId(null);
      removeMut.mutate(id);
      return;
    }
    setConfirmRemoveId(id);
    if (confirmRemoveTimerRef.current) {
      window.clearTimeout(confirmRemoveTimerRef.current);
    }
    confirmRemoveTimerRef.current = window.setTimeout(
      () => setConfirmRemoveId(null),
      10000,
    );
  };
  // Group tab order is fixed for now (user, 2026-11-27: hide the sort
  // feature): the server ranks 主要持仓 first and 观察持仓 second by
  // default, so there is no move-up control in the tab rail. The
  // moveGroupUp action still exists server-side if sorting returns.

  // First open with an empty quote cache: pull quotes once.
  const initialQuotesRef = useRef(false);
  useEffect(() => {
    if (initialQuotesRef.current) return;
    if (items.length > 0 && items.every((i) => i.lastDone == null)) {
      initialQuotesRef.current = true;
      startQuotesRefresh();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);

  // Chart cache missing or stale: pull it (the refresh task writes back via
  // ingest). The day view also needs today's intraday points for its embedded
  // panel, and a day refresh pulls them together with the candles.
  const chartRefreshKeyRef = useRef("");
  useEffect(() => {
    if (!symbol || !chart.data) return;
    const d = chart.data;
    const hasData = d.candles.length > 0;
    const missingIntra = period === "day" && d.intraday.length === 0;
    const fetchedAt = d.candlesFetchedAt ? Date.parse(d.candlesFetchedAt) : 0;
    const staleLimit = 5 * 60_000;
    const key = `${symbol}:${period}:${hasData ? "has" : "empty"}:${missingIntra ? "nointra" : "intra"}:${Math.floor(fetchedAt / staleLimit)}`;
    if ((missingIntra || !hasData || Date.now() - fetchedAt > staleLimit) && chartRefreshKeyRef.current !== key) {
      chartRefreshKeyRef.current = key;
      startChartRefresh(symbol, period);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, period, chart.data]);

  // Poll background tasks; when one finishes, refetch everything.
  useEffect(() => {
    if (tasks.length === 0) return;
    let cancelled = false;
    const timer = setInterval(async () => {
      const results = await Promise.all(
        tasks.map(async (t) => {
          try {
            const s = await api.taskStatus({ taskId: t.id });
            return { id: t.id, done: s.done || s.failed };
          } catch {
            return { id: t.id, done: false };
          }
        }),
      );
      if (cancelled) return;
      const finished = results.filter((r) => r.done).map((r) => r.id);
      if (finished.length > 0) {
        setTasks((prev) => prev.filter((p) => !finished.includes(p.id)));
        queryClient.invalidateQueries();
      }
    }, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [tasks, queryClient]);

  // Capsule fill ticker: while the sync runs, ease the staged estimate
  // from 10% toward the 90% cap based on elapsed time since the task
  // started (see stagedSyncProgress). Completion is the only way past
  // 90% — the polling effect below jumps it to 100%.
  useEffect(() => {
    if (syncPhase !== "running") return;
    const tick = () => {
      const startedAt = syncStartedAtRef.current;
      if (startedAt != null) setSyncProgress(stagedSyncProgress(startedAt));
    };
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [syncPhase]);

  // Poll the sync task's lifecycle (same taskStatus channel as the other
  // background tasks): failed → red 同步失败 flash. Done is NOT taken at
  // face value: the agent task's lifecycle can reach "completed" without
  // the task ever calling ingestMarketData (an interrupted run, a
  // connector hiccup it swallowed), and the previous build flashed
  // 同步完成 for exactly such a no-op run while 主要持仓 stayed
  // unchanged (user, 2026-11-27: 同步长桥一下子说更新完成，事实上主要持仓
  // 并没有真实发生改变）. Completion is only declared once getSyncStatus
  // proves a watchlist ingest landed at/after this sync's start; a task
  // that ends with no ingest landing is reported as 同步失败 with an
  // explanation, never as success. Either way the watchlist refetches
  // via finishSyncCapsule.
  useEffect(() => {
    if (syncPhase !== "running" || !syncTaskId) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const s = await api.taskStatus({ taskId: syncTaskId });
        if (cancelled) return;
        if (s.failed) {
          finishSyncCapsule(false);
          return;
        }
        if (s.done) {
          let applied = false;
          try {
            const gs = await api.getSyncStatus({});
            if (cancelled) return;
            const localStart = syncStartedAtRef.current;
            applied =
              gs.applied ||
              (gs.lastWatchlistSyncAt != null &&
                localStart != null &&
                Date.parse(gs.lastWatchlistSyncAt) >= localStart - 2000);
          } catch {
            // verification unavailable this tick — counts as an attempt
          }
          if (applied) {
            finishSyncCapsule(true);
            return;
          }
          // The ingest write normally precedes the task's completion,
          // but allow a few ticks of propagation lag before declaring
          // the sync a no-op failure.
          syncVerifyAttemptsRef.current += 1;
          if (syncVerifyAttemptsRef.current >= 3) {
            setActionError(
              "同步未生效：后台任务已结束，但自选数据没有更新（任务可能中途中断）。请再点一次同步长桥。",
            );
            finishSyncCapsule(false);
          }
        }
      } catch {
        // transient status failure — keep polling, the capsule stays up
      }
    };
    const first = window.setTimeout(poll, 1200);
    const timer = setInterval(poll, 3000);
    return () => {
      cancelled = true;
      window.clearTimeout(first);
      clearInterval(timer);
    };
    // finishSyncCapsule only touches refs, state setters and the stable
    // query client, so the closure from this effect's run stays valid.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncPhase, syncTaskId]);

  // Page refresh / re-entry while a sync is still running: restore the
  // capsule instead of reverting to the static button. The server's
  // getSyncStatus record (written by syncWatchlist) is authoritative and
  // carries the original start time, so the staged percentage resumes
  // mid-climb; the localStorage mirror is a fallback for a task the
  // server has no record of. A task that already finished while the
  // page was away just clears the mirror — the overview query has
  // already refetched the synced list on mount.
  useEffect(() => {
    if (syncResumeCheckedRef.current) return;
    syncResumeCheckedRef.current = true;
    let cancelled = false;
    (async () => {
      try {
        const s = await api.getSyncStatus({});
        if (cancelled) return;
        if (s.active && s.taskId) {
          const parsed = s.startedAt ? Date.parse(s.startedAt) : NaN;
          resumeSyncCapsule(
            s.taskId,
            Number.isFinite(parsed) ? parsed : Date.now(),
          );
          return;
        }
      } catch {
        // fall through to the local mirror
      }
      if (cancelled) return;
      try {
        const raw = window.localStorage.getItem(SYNC_TASK_STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw) as {
          taskId?: unknown;
          startedAt?: unknown;
        };
        if (typeof parsed.taskId !== "string") {
          clearPersistedSyncTask();
          return;
        }
        const st = await api.taskStatus({ taskId: parsed.taskId });
        if (cancelled) return;
        if (!st.done && !st.failed) {
          resumeSyncCapsule(
            parsed.taskId,
            typeof parsed.startedAt === "number"
              ? parsed.startedAt
              : Date.now(),
          );
        } else {
          clearPersistedSyncTask();
          queryClient.invalidateQueries();
        }
      } catch {
        // no resumable sync — the capsule simply stays idle
      }
    })();
    return () => {
      cancelled = true;
    };
    // Runs once on mount by design (guarded by syncResumeCheckedRef).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Never leave the done/failed flash timer dangling past unmount.
  useEffect(
    () => () => {
      if (syncResetTimerRef.current != null) {
        window.clearTimeout(syncResetTimerRef.current);
        syncResetTimerRef.current = null;
      }
    },
    [],
  );

  // The auto-refresh interval below reads the currently displayed chart
  // target through a ref, so switching symbols does not restart the 15s
  // cadence (the switch itself is covered by the staleness effect above).
  const chartTargetRef = useRef<{ symbol: string | null; period: PeriodKey }>({
    symbol: null,
    period: "day",
  });
  chartTargetRef.current = { symbol, period };

  // Auto-refresh while the page is open: refresh once as soon as it is
  // enabled (including the default-on page open), then every 15s. Each
  // round refreshes the watchlist quotes AND the displayed symbol's chart
  // (candles + intraday, incremental) — quotes alone never advance the
  // stored intraday points or candles, so a chart left on one stock used
  // to sit frozen until the user switched away and back. Each round is
  // only a few batched requests, far below Longbridge's official
  // 10 req/s limit; the server-side serial throttle (≥120ms) and circuit
  // breaker (3 failures → 10min pause) stay unchanged.
  useEffect(() => {
    if (!autoRefresh) return;
    const round = () => {
      startQuotesRefresh();
      const t = chartTargetRef.current;
      if (t.symbol) startChartRefresh(t.symbol, t.period);
    };
    round();
    const timer = setInterval(() => {
      if (!document.hidden) round();
    }, 15_000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRefresh]);

  const selectSymbol = (s: string) => {
    setSelected(s);
  };
  const selectPeriod = (p: PeriodKey) => {
    setPeriod(p);
  };

  // Switching groups shows just that group's stocks and jumps the chart
  // to the group's first stock, so flipping between groups is one tap.
  const activateSection = (sec: (typeof sections)[number]) => {
    setActiveGroupKey(sec.groupKey);
    const first = sec.rows[0];
    if (first) selectSymbol(first.symbol);
  };

  // The header's 切换持仓 button (user, 2026-11-27: it replaces the
  // manual 刷新 button — auto-refresh already covers quote refreshing)
  // flips the list between the two permanent groups, 主要持仓 ⇄
  // 观察持仓. The default view is 主要持仓 (the first-ranked section).
  // It reuses activateSection, so the chart follows to the target
  // group's first stock exactly as the old group tabs did.
  const toggleGroup = () => {
    const targetKey =
      activeSection?.groupKey === "g:观察持仓" ? "g:主要持仓" : "g:观察持仓";
    const target = sections.find((s) => s.groupKey === targetKey);
    if (target) activateSection(target);
  };

  const submitAdd = () => {
    const v = addInput.trim();
    if (!v) {
      setAddError("先输入股票代码，如 1810.HK 或 TSLA");
      return;
    }
    setAddError(null);
    addMut.mutate(v);
  };

  const q = chart.data?.quote ?? null;
  const st = chart.data?.static ?? null;
  // Session-aware header display: in the pre/post windows this swaps the
  // big price to the live extended-hours quote (see resolveDisplayQuote);
  // in every other case it is exactly the regular price/change as before.
  const dq = resolveDisplayQuote(symbol ?? "", q);
  const chartHasData = (chart.data?.candles.length ?? 0) > 0;
  const intradayHasData = (chart.data?.intraday.length ?? 0) > 0;
  const busy = tasks.length > 0 || syncPhase === "running";
  // A chart pull counts as visibly in flight from its start (the mirror
  // set above), not only once a background task exists — the direct
  // channel answers synchronously with taskId null, so `busy` alone
  // never lit up for it and the empty state looked dead (user,
  // 2026-11-29).
  const pulling =
    busy || (symbol != null && chartPullKeys.has(`${symbol}:${period}`));

  const renderWatchItem = (item: WatchItem) => {
    const active = item.symbol === symbol;
    return (
      <li key={item.id}>
        <div
          className={`group rounded-md px-2 py-1 lg:py-1.5 ${
            active ? "bg-[var(--surface)]" : "hover:bg-[var(--surface-alt)]"
          }`}
        >
          {/* The row's tap target is a div with role="button", not a
              <button>: the row remove control is a real <button>
              nested in the code line (see the name cell below), and
              buttons cannot nest inside buttons. Keyboard support is
              wired by hand (Enter/Space), and key events coming from
              the nested remove button are ignored here. */}
          <div
            role="button"
            tabIndex={0}
            onClick={() => selectSymbol(item.symbol)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                selectSymbol(item.symbol);
              }
            }}
            aria-label={`查看 ${item.nameCn ?? item.symbol} 图表`}
            className="grid w-full cursor-pointer grid-cols-[7rem_3.25rem_minmax(0,1fr)] items-center gap-2.5 text-left sm:grid-cols-[7rem_3.5rem_minmax(0,1fr)]"
          >
            <span className="min-w-0">
              <span className="block truncate text-[13px] font-medium leading-4">
                {item.nameCn ?? item.nameEn ?? item.symbol}
              </span>
              <span className="flex items-center gap-1">
                <span className="num min-w-0 truncate text-[11px] leading-[14px] text-[var(--dim)]">
                  {item.symbol}
                </span>
                {/* Remove button — 观察持仓 rows since 2026-11-27,
                    主要持仓 rows too since 2026-11-29 (user: 主要持仓
                    也要像观察持仓一样，提供一个删除的小按钮）: a small
                    quiet × hugging the right of the code text in the
                    name cell, far from the price area so it is hard to
                    hit by accident. The first tap arms it into a red
                    「确认删除」 pill, the second tap removes the stock
                    (see askRemove); clicks are stopPropagation'd so
                    they never select the row. Deleting removes the
                    watch item entirely (all group memberships), same
                    as it always did from 观察持仓. min-h-0 overrides
                    the theme's 32px button floor so the code line
                    keeps its height. */}
                {(activeSection?.groupKey === "g:观察持仓" ||
                  activeSection?.groupKey === "g:主要持仓") &&
                  (confirmRemoveId === item.id ? (
                    <button
                      type="button"
                      aria-label={`确认删除 ${item.symbol}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        askRemove(item.id);
                      }}
                      onKeyDown={(e) => e.stopPropagation()}
                      className="min-h-0 shrink-0 rounded border border-[var(--up)] px-1 text-[10px] font-medium leading-4 text-[var(--up)]"
                    >
                      确认删除
                    </button>
                  ) : (
                    <button
                      type="button"
                      aria-label={`从${activeSection?.label ?? "持仓"}删除 ${item.symbol}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        askRemove(item.id);
                      }}
                      onKeyDown={(e) => e.stopPropagation()}
                      className="flex min-h-0 h-4 w-4 shrink-0 items-center justify-center rounded text-[13px] leading-none text-[var(--dim)] hover:text-[var(--text)]"
                    >
                      ×
                    </button>
                  ))}
                {/* Latest day-K temperature (温度计指标）, small and
                    colored with the same Pine gradient as the
                    sub-chart line, so a stock in the cool zone reads
                    blue/green at a glance. It rides the code line
                    (the symbol truncates first), so the row height —
                    and the fixed-column alignment — never changes. */}
                {item.temp != null && (
                  <span
                    className="num inline-flex shrink-0 items-center gap-[2px] text-[10px] font-medium leading-[14px]"
                    style={{ color: tempColor(item.temp) }}
                  >
                    {/* Thermometer icon + percent value (user,
                        2026-11-28): replaces the old 「温」 prefix. The
                        icon is drawn in currentColor, so it takes the
                        same gradient color as the number; its 12px
                        height fits inside the existing 14px line, so
                        the row height never changes. */}
                    <svg
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      className="h-[12px] w-[9px] shrink-0"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={2.4}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M14 4v10.54a4 4 0 1 1-4 0V4a2 2 0 0 1 4 0Z" />
                    </svg>
                    {item.temp.toFixed(2)}%
                  </span>
                )}
              </span>
            </span>
            {/* Intraday sparkline between the name and the price (see
                the Sparkline component). The row is a fixed-column
                grid — name/code FIXED width (112px at every size) |
                sparkline (52px phone / 56px sm+) | price (the rest) —
                so the thumbnail starts at the SAME x in every row of
                BOTH groups: a long code like BTCUSD.HAS.US truncates
                with an ellipsis inside its fixed cell instead of
                pushing the sparkline sideways (user, 2026-11-27), and
                every sparkline's left and right edges line up into
                two vertical lines down the whole list. The fixed box
                also keeps the row height identical whether or not
                data has arrived. The name column started at 134px,
                which starved the price area until the 盘前 badge
                wrapped into two lines and rows grew taller (user,
                2026-11-27); it was narrowed to 112px (and the
                sparkline/gaps trimmed) so the freed width lands in
                the price column — the thumbnail's start x is still
                one fixed column edge in both groups, just 30px
                further left than the 134px era. */}
            <span className="flex shrink-0 items-center">
              <Sparkline points={item.spark} />
            </span>
            {(() => {
              const dq = resolveDisplayQuote(item.symbol, item);
              if (!dq.extended) {
                // Regular-latest display （盘中 for US stocks, badgeless
                // for non-US / crypto): price + change vs prev close.
                // The 盘中 badge rides inline before the price on the
                // same line — the row height never changes.
                return (
                  <span className="shrink-0 text-right">
                    <span className="flex items-center justify-end gap-1">
                      {dq.badge && (
                        <span className="shrink-0 whitespace-nowrap rounded-sm border border-[var(--border)] px-0.5 text-[10px] leading-4 text-[var(--dim)]">
                          {dq.badge}
                        </span>
                      )}
                      <span className="num whitespace-nowrap text-[13px] leading-4">
                        {fmtPriceSym(item.symbol, dq.price)}
                      </span>
                    </span>
                    <span
                      className={`num block whitespace-nowrap text-[10px] leading-[14px] ${changeClass(dq.pct)}`}
                    >
                      {fmtPct(dq.pct)}
                    </span>
                  </span>
                );
              }
              // Extended-hours winner （盘前/盘后/夜盘 — whichever stored
              // sub-quote has the newest timestamp): the extended price
              // + its change vs the regular close lead, with the session
              // badge; the regular close and its own change sit small
              // and dim underneath.
              return (
                <span className="flex shrink-0 items-start gap-2.5 justify-self-end text-right">
                  <span className="shrink-0">
                    <span className="flex items-center justify-end gap-1">
                      {/* The 盘前/盘后 badge must NEVER wrap or shrink
                          (user, 2026-11-27): when the fixed name column
                          squeezed this price area, the badge — the only
                          element that could break mid-word — collapsed
                          to one character wide and stacked 盘 over 前，
                          which stretched line 1 and pushed the regular
                          price into a taller row (only 3 rows fit the
                          phone list). nowrap + shrink-0 pins it to a
                          single line; the rebalanced grid columns (see
                          the row grid) give the price area the width
                          this layout needs. */}
                      <span className="shrink-0 whitespace-nowrap rounded-sm border border-[var(--border)] px-0.5 text-[10px] leading-4 text-[var(--dim)]">
                        {dq.badge}
                      </span>
                      <span className="num whitespace-nowrap text-[13px] leading-4">{fmtPriceSym(item.symbol, dq.price)}</span>
                    </span>
                    <span className="num block whitespace-nowrap text-[10px] leading-[14px] text-[var(--dim)]">
                      {fmtPriceSym(item.symbol, dq.secondary?.price)}
                    </span>
                  </span>
                  <span className="shrink-0">
                    <span
                      className={`num block whitespace-nowrap text-[13px] leading-4 ${changeClass(dq.pct)}`}
                    >
                      {fmtPct(dq.pct)}
                    </span>
                    <span className="num block whitespace-nowrap text-[10px] leading-[14px] text-[var(--dim)]">
                      {fmtPct(dq.secondary?.pct)}
                    </span>
                  </span>
                </span>
              );
            })()}
          </div>
        </div>
      </li>
    );
  };

  // Left control column (user, 2026-11-28: 日K、周K、自动刷新以及
  // MA5/30/120/225 都在左边一列垂直排列、居中对齐）: ONE continuous
  // vertical stack overlaying the FAR LEFT of the chart column —
  // 日K, 周K, 自动刷新 (its toggle above its label: 按钮在上面，文字
  // 在下面）, then MA5 / MA30 / MA120 / MA225 — every item centered
  // in the column. In the day view the column starts over the
  // intraday panel's top-left (its blank left-axis column) and
  // continues over the candle chart's blank left column; in the week
  // view, where there is no intraday panel, it starts at the candle
  // chart's top-left. The MA section is framed by the hairline
  // above it and the thin full-width line below it (in the day
  // view the intraday panel's top border, showing through the
  // translucent backdrop), and the group is vertically centered
  // between those two lines with equal whitespace on both sides
  // (user, 2026-11-29: MA5 到 MA225 也上下两条线里面居中； the
  // section's own bottom divider was removed the same day — see
  // the maLegend note). The standalone control
  // row these used to occupy is gone — its height goes to the
  // watchlist (six phone rows now) and the charts.
  const periodControls = (
    <>
      <div
        className="flex flex-col items-center gap-0.5"
        role="tablist"
        aria-label="K线周期"
      >
        {PERIODS.map((p) => (
          <button
            key={p.key}
            type="button"
            role="tab"
            aria-selected={period === p.key}
            onClick={() => selectPeriod(p.key)}
            className={`rounded px-1.5 py-1 text-center text-xs sm:px-2 ${
              period === p.key
                ? "bg-[var(--surface)] font-semibold text-[var(--text)]"
                : "text-[var(--dim)] hover:text-[var(--text)]"
            }`}
          >
            {p.label}
          </button>
        ))}
      </div>
      {/* 自动刷新 as a vertical unit of its own inside the column:
          the toggle （按钮） on top, its label below it (user,
          2026-11-28), centered like every other item — and safely
          clear of the 周K tap target above it (user, 2026-11-27:
          tapping 周K kept hitting the checkbox when they shared a
          row). */}
      <label className="mt-1.5 flex cursor-pointer flex-col items-center gap-0.5 whitespace-nowrap text-[11px] text-[var(--dim)] sm:text-xs">
        <input
          type="checkbox"
          checked={autoRefresh}
          onChange={(e) => setAutoRefresh(e.target.checked)}
          className="h-3.5 w-3.5 accent-[#00b2a9] sm:h-4 sm:w-4"
        />
        自动刷新
      </label>
    </>
  );

  // MA legend / toggles: the lower section of the same left
  // control column (user, 2026-11-28) — one toggle per line,
  // centered. Its frame is the hairline under 自动刷新 above
  // and, below MA225, the thin FULL-WIDTH line that shows
  // through the column's translucent backdrop (in the day view
  // the intraday panel's top border; the week view has none, so
  // the group simply ends after its bottom padding there). An
  // earlier build also drew the section's own short divider
  // under MA225; the user removed it (2026-11-29: 下面短线下
  // 还有一条细细的长线，把下面那个短的删掉） because the two
  // lines stacked into a doubled rule. With the short divider
  // gone the group is VERTICALLY CENTERED between the top
  // hairline and that long thin line below (user, 2026-11-29:
  // 将最上面和下面那条细细的居中）: the section takes
  // pt-[11px] above MA5 and pb-3 below MA225 — together they
  // move the group ~3px down and land the section's bottom
  // edge on the long line (measured ~7px below where the old
  // divider sat), so the whitespace above MA5 equals the
  // whitespace below MA225. No longer a horizontal row over the
  // candle chart's top-left. The four toggles are deliberately
  // COMPACT (user, 2026-11-28: MA5 到 MA225 排列下来太占地方）:
  // 10px type on a 14px line with half-step padding and NO row
  // gap, and min-h-0 lifts the theme's 32px button floor — at
  // the old size the stack ran ~140px tall and its MA120 /
  // MA225 lines reached down into the thermometer chart's axis
  // labels; the whole MA block is now ~64px.
  const maLegend = (
    <>
      {MA_DEFS.map((def) => (
        <button
          key={def.n}
          type="button"
          aria-pressed={!!maOn[def.n]}
          aria-label={`均线 MA${def.n}`}
          onClick={() =>
            setMaOn((prev) => ({ ...prev, [def.n]: !prev[def.n] }))
          }
          className={`num min-h-0 rounded px-1 py-0.5 text-center text-[10px] leading-[14px] sm:px-1.5 ${
            maOn[def.n] ? "" : "opacity-40"
          }`}
          style={{ color: def.color }}
        >
          MA{def.n}
        </button>
      ))}
    </>
  );

  return (
    // flex-1 inside the SDK root (theme.css pins that root to exactly
    // 100dvh as a column flex box, its padding already reserving the
    // shell's header/bottom insets): this fills precisely the visible
    // area on device. h-dvh here overflowed by the chrome height — the
    // SDK root's min-height adds header + bottom padding on top of
    // 100dvh — which is why the phone page still scrolled by one header
    // height even though the audit sandbox (no shell chrome) fit.
    <div className="flex min-h-0 w-full flex-1 flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)]">
      <div className="mx-auto flex min-h-0 w-full max-w-[1600px] flex-1 flex-col lg:flex-row">
        {/* Watchlist: on phones it sits BELOW the chart (order-2) so the
            chart leads; on desktop it returns to the left column. */}
        <aside className="order-2 flex shrink-0 flex-col border-t border-[var(--border)] lg:order-1 lg:min-h-0 lg:w-[384px] lg:border-r lg:border-t-0">
          {/* Header row: the add-stock search box sits right beside
              「自选股 N 只」 on the same line instead of taking a row of
              its own (the height it frees goes to the stock list below).
              On desktop the title takes a line of its own and the three
              controls share ONE line below it. The control order is the
              same on phones and desktop (user, 2026-11-27, final
              arrangement): 同步长桥 box button on the left, the search box
              (flex-1) in the middle, and 切换持仓 at the far right —
              the group switcher moved out of the left slot to the right
              end of the row, its function unchanged (label = the group
              on display, one tap flips 主要持仓 ⇄ 观察持仓）.
              The desktop sidebar is 384px wide and the controls line
              is budgeted so the search input really fits (placeholder
              输入股票代码 fully visible at every width — the input is
              the only flex-1 element, so every pixel trimmed from the
              capsule / switcher / gaps lands in it): desktop capsule
              108 + switcher 74 + add 52 + gaps leave the input ~109px;
              on phones the capsule is 72, the switcher carries no
              horizontal padding, and the input lands ~96px at a 390px
              viewport (~118px at 412px). */}
          <div className="flex flex-wrap items-center gap-x-1 gap-y-1.5 px-3 pb-1.5 pt-2 lg:gap-x-1.5 lg:pt-4">
            <div className="flex shrink-0 items-center gap-0.5 lg:basis-full lg:gap-2">
              <h2 className="shrink-0 text-sm font-semibold">自选股</h2>
              {/* The count is the ACTIVE group's size, not the
                  watchlist total (user, 2026-11-27): 主要持仓 shows
                  its 10只， switching to 观察持仓 shows its 2只 —
                  it follows the 切换持仓 button both ways. Single
                  digits are zero-padded to two (user, 2026-11-27):
                  观察持仓's 3 reads 「03只」. The number touches 只
                  with NO gap between them (user, 2026-11-27, repeated
                  after a merged-span build still showed a hole on the
                  phone): the count is ONE template string in ONE span
                  — a single text node, no JSX expression/text split —
                  and deliberately NOT the monospace .num font. In a
                  monospace stack the CJK glyph falls back to a
                  full-width cell on Android (measured on the user's
                  S24 screenshot: ~10 CSS px of air between the last
                  digit's ink and 只， vs ~2px in desktop Chromium),
                  while the plain sans stack renders it tight against
                  the digits exactly like 自选股's own glyphs. The
                  small gap before the count (after 自选股， the
                  parent's gap-0.5) stays as it was. Identical on
                  phone and desktop. */}
              <span className="shrink-0 whitespace-nowrap text-xs text-[var(--dim)]">
                {`${String(activeSection?.rows.length ?? items.length).padStart(2, "0")}只`}
              </span>
            </div>
            <form
              className="order-2 flex min-w-0 flex-1 items-start gap-1 lg:gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                submitAdd();
              }}
            >
              <div className="min-w-0 flex-1">
                <input
                  {...FIELDS.addWatchItem.symbol}
                  value={addInput}
                  onChange={(e) => setAddInput(e.target.value)}
                  placeholder="输入股票代码"
                  aria-label="股票代码"
                  className="w-full rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-1.5 text-center text-xs outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)] sm:text-sm"
                />
                {addError && (
                  <p className="mt-1 text-xs text-[var(--up)]">{addError}</p>
                )}
              </div>
              <button
                type="submit"
                disabled={addMut.isPending}
                className="shrink-0 rounded-md bg-[var(--accent)] px-1.5 py-1.5 text-sm font-medium text-[#06251f] disabled:opacity-50 lg:px-3"
              >
                添加
              </button>
            </form>
            {/* 同步长桥 progress button (user, 2026-11-27; box shape
                  since 2026-11-29 — rounded-md like the search input
                  beside it, not a capsule): the button itself
                  becomes the progress bar. Its width is fixed per
                  breakpoint in every state so the header row never
                  shifts when a sync starts or ends. On phones the
                  capsule is cut to the minimum that still fits its
                  longest label (72px: 同步长桥 90% at 10px needs
                  ~63px; the idle 同步长桥 label is 11px) and the whole
                  header row's phone gaps/paddings are tightened with
                  it, so the add-stock search box beside it keeps the
                  full width it had before the capsule existed (user,
                  2026-11-27: 尽量缩小这个胶囊的宽度，搜索框跟之前
                  不变 — a first pass at 92px still clipped the input's
                  placeholder to 输入股票， so this pass also reclaims
                  width from the row gaps and the 添加/切换 buttons);
                  desktop keeps the roomier 108px (its running label
                  同步长桥 100% at 12px plus the spinner needs ~103px).
                  While the task runs, a fill layer
                  grows left→right under the label, which keeps the
                  words 同步长桥 and adds the staged percentage + stage;
                  completion fills it fully with 同步完成 for a moment,
                  failure turns the fill red with 同步失败. The staged
                  percentage caps at 90% — only taskStatus reporting
                  done takes it to 100% (see stagedSyncProgress). */}
              <button
                type="button"
                disabled={syncPhase !== "idle"}
                aria-label={
                  syncPhase === "running"
                    ? `同步长桥进行中，${syncStageLabel(syncProgress)}，约 ${syncProgress}%`
                    : syncPhase === "done"
                      ? "同步长桥已完成"
                      : syncPhase === "failed"
                        ? "同步长桥失败"
                        : "同步长桥自选股"
                }
                title={
                  syncPhase === "running"
                    ? `正在${syncStageLabel(syncProgress)}…`
                    : undefined
                }
                onClick={() => syncMut.mutate()}
                className={`relative order-1 inline-flex h-8 w-[72px] shrink-0 items-center justify-center overflow-hidden rounded-md border text-[11px] transition-colors lg:w-[108px] lg:text-xs ${
                  syncPhase === "failed"
                    ? "border-[var(--up)] bg-[var(--surface-alt)] text-[var(--text)]"
                    : syncPhase === "idle"
                      ? "border-[var(--border)] bg-[var(--surface-alt)] text-[var(--accent)] hover:border-[var(--accent)]"
                      : "border-[var(--accent)] bg-[var(--surface-alt)] text-[var(--text)]"
                } disabled:cursor-default`}
              >
                <span
                  aria-hidden="true"
                  className="absolute inset-y-0 left-0 transition-[width] duration-300 ease-out"
                  style={{
                    width:
                      syncPhase === "idle"
                        ? "0%"
                        : syncPhase === "running"
                          ? `${syncProgress}%`
                          : "100%",
                    background:
                      syncPhase === "failed"
                        ? "var(--up)"
                        : "var(--accent)",
                    opacity: syncPhase === "failed" ? 0.45 : 0.38,
                  }}
                />
                <span
                  className={`num relative z-10 flex items-center gap-1 whitespace-nowrap ${
                    syncPhase === "running" ? "max-lg:text-[10px]" : ""
                  }`}
                >
                  {syncPhase === "running" && (
                    <span className="hidden lg:inline-flex">
                      <RefreshIcon spinning />
                    </span>
                  )}
                  {syncPhase === "running"
                    ? `同步长桥 ${syncProgress}%`
                    : syncPhase === "done"
                      ? "同步完成"
                      : syncPhase === "failed"
                        ? "同步失败"
                        : "同步长桥"}
                </span>
              </button>
              {/* 切换持仓 (user, 2026-11-27): the far-right slot of
                  the header row, after the search box. Its label IS
                  the group currently on display （主要持仓 /
                  观察持仓）, so the user can always tell which group
                  they are looking at; one tap flips to the other
                  group. Quote refreshing is fully covered by the 15s
                  auto-refresh, so there is no manual refresh button. */}
              <button
                type="button"
                aria-label={`切换持仓，当前显示${activeSection?.label ?? "主要持仓"}，点击切换到${activeSection?.groupKey === "g:观察持仓" ? "主要持仓" : "观察持仓"}`}
                title="切换持仓"
                onClick={toggleGroup}
                className="order-3 flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-0 py-1 text-[11px] text-[var(--accent)] hover:bg-[var(--surface)] lg:px-1 lg:text-xs"
              >
                <SwapIcon />
                {activeSection?.label ?? "主要持仓"}
              </button>
          </div>

          {overview.isPending ? (
            <p className="px-3 py-4 text-sm text-[var(--dim)]">加载自选股…</p>
          ) : overview.isError ? (
            <p className="px-3 py-4 text-sm text-[var(--up)]">
              自选股加载失败，请稍后重试
            </p>
          ) : (
            <>
            {/* Only the active group's stocks are listed. The vertical
                group-tab rail that used to sit on the LEFT is hidden
                (user, 2026-11-27): the list now takes the FULL width of
                the aside at every breakpoint, and group switching moved
                to the 切换持仓 button in the header row above. The list
                height rules: on phones it is six rows tall (246px =
                6 × 38px rows + gaps + list padding). Rows shrank on
                2026-11-28 (user: 自选股的行间距以及股票大小再缩小
                一下，尽量再展示更多的股票）— tighter row padding,
                13px name/price type, tighter line-heights — so the
                sixth row fits in LESS total height than the old five
                (260px); everything beyond six rows is reached by
                dragging inside the list.
                Desktop keeps the full-height list column. Group data,
                ordering and sync rules are untouched — this is display
                only. */}
            <div className="flex min-h-0 flex-row lg:flex-1">
              {activeSection && (
                <section
                  aria-label={`自选分组 ${activeSection.label}`}
                  className="h-[246px] min-h-0 min-w-0 flex-1 overflow-y-auto lg:h-auto"
                >
                  {activeSection.rows.length === 0 ? (
                    <p className="px-2 py-3 text-xs leading-5 text-[var(--dim)]">
                      {activeSection.groupKey === "g:观察持仓"
                        ? "还没有股票。在上方输入代码添加的股票，默认就加入观察持仓。"
                        : "这个分组暂时没有股票。"}
                    </p>
                  ) : (
                    <ul className="flex flex-col gap-0.5 px-2 py-0.5 lg:py-1.5">
                      {activeSection.rows.map(renderWatchItem)}
                    </ul>
                  )}
                </section>
              )}
            </div>
            {/* The drag hint's line box is ALWAYS reserved on phones,
                even when the active group has ≤6 stocks (the phone list
                shows six rows) and there is nothing more to drag to
                (empty text then). It used to render only for groups with
                more rows than the list shows, so switching from
                主要持仓 (9 只, hint shown) to 观察持仓 (2 只, no hint)
                shrank the aside by one line (~24px) and the flex-1
                day-K chart grew by the same amount — the whole lower
                layout visibly shifted between symbols (user, 2026-11-27:
                两个标的布局不一致). leading-4 pins the line height so
                the reserved box is exactly the text line's height. */}
            {activeSection && (
              <p
                className="px-3 pb-1.5 pt-0.5 text-center text-[11px] leading-4 text-[var(--dim)] lg:hidden"
                aria-hidden={activeSection.rows.length <= 6}
              >
                {activeSection.rows.length > 6
                  ? `上下拖动查看其余 ${activeSection.rows.length - 6} 只`
                  : " "}
              </p>
            )}
            </>
          )}
        </aside>

        {/* Chart pane: first on phones (order-1), right column on desktop.
            The pane never scrolls at any width (user, 2026-11-27): the
            whole page is exactly one 100dvh screen on the phone — quote
            header, period row, intraday panel, day candles and the
            watchlist all fit, the candles flex to fill whatever height
            is left, and only the watchlist rows scroll internally. */}
        <main className="order-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden lg:order-2">
          {symbol == null ? (
            <div className="flex flex-1 items-center justify-center px-6 py-16 text-center">
              <p className="text-sm text-[var(--dim)]">
                先在左侧添加一只股票，或同步长桥自选股，这里就会出现它的 K 线图。
              </p>
            </div>
          ) : (
            <>
              <div className="shrink-0 px-3 pt-1 lg:px-4 lg:pt-2.5">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 lg:gap-x-3">
                  <h1 className="text-lg font-semibold lg:text-xl">
                    {st?.nameCn ?? st?.nameEn ?? symbol}
                  </h1>
                  <span className="num text-xs text-[var(--dim)] lg:text-sm">
                    {symbol}
                    {st?.exchange ? ` · ${st.exchange}` : ""}
                    {st?.currency ? ` · ${st.currency}` : ""}
                  </span>
                  {/* 交易状态徽标（交易中）不渲染（用户两次要求隐藏）：它在手机上常把标题行挤成两行，占高度又不提供决策信息，报价时间本身已能看出数据新旧。客户端任何位置都不再渲染 tradeStatus；用户手机上一度仍能看到，是 webview 缓存了隐藏前的旧构建，本次重新构建换新资源哈希后即消失。 */}
                </div>

                {/* Price row: nowrap at every width (user, 2026-11-27) —
                    with a long price like BTC's 61,737.14 plus change and
                    pct, the flex-wrap pushed 报价时间 onto its own line,
                    so the header height jumped when switching symbols.
                    The row now always stays on one line; if it gets tight
                    the quote time truncates instead of wrapping. */}
                {/* Left-aligned (user, 2026-11-28: the brief centering
                    of this row was withdrawn — 不要居中）, and on
                    phones the row's left edge — the session badge's
                    left edge — lines up with the 「自」 of the
                    watchlist title 「自选股」 below: that title sits in
                    the aside header row's px-3, so its glyph starts at
                    12px from the page edge, and this header's px-3 puts
                    the price row at exactly the same 12px with no
                    extra margin (an earlier pass aligned to the
                    「自动刷新」 label instead, ~1px further right).
                    Desktop keeps its plain left-aligned row. */}
                <div className="mt-0.5 flex flex-nowrap items-baseline gap-x-1.5 lg:mt-1 lg:gap-x-3">
                  {dq.badge && (
                    <span className="shrink-0 self-center whitespace-nowrap rounded-sm border border-[var(--border)] px-1 text-[10px] leading-4 text-[var(--dim)]">
                      {dq.badge}
                    </span>
                  )}
                  <span
                    className={`num shrink-0 whitespace-nowrap text-[22px] font-bold leading-7 sm:text-2xl lg:text-[28px] lg:leading-8 ${changeClass(dq.change)}`}
                  >
                    {fmtPriceSym(symbol ?? "", dq.price)}
                  </span>
                  {/* Extended hours (盘前/盘后/夜盘）: price + pct only — the
                      absolute change amount (e.g. +13.90 vs the regular
                      close) is dropped on every width (user, 2026-11-27:
                      电脑端和手机端都隐藏盘前值 13.93 这个值）. 盘中 keeps
                      price + change + pct as before. */}
                  <span className={`num shrink-0 whitespace-nowrap text-[13px] sm:text-sm lg:text-base ${changeClass(dq.change)}`}>
                    {dq.extended
                      ? fmtPct(dq.pct)
                      : `${fmtSigned(dq.change)} ${fmtPct(dq.pct)}`}
                  </span>
                  {/* In pre/post mode the regular close rides along small
                      and dim, on phones too (user, 2026-11-27: 手机端尽
                      量把正盘收盘价以及涨幅显示出来）: the phone size
                      drops to 10px and the freed width from the dropped
                      change amount covers it; the row stays nowrap and
                      the quote time (min-w-0 truncate) yields first, so
                      the secondary price always stays visible. */}
                  {dq.secondary && (
                    <span className="num shrink-0 whitespace-nowrap text-[10px] text-[var(--dim)] sm:text-xs">
                      正盘 {fmtPriceSym(symbol ?? "", dq.secondary.price)} {fmtPct(dq.secondary.pct)}
                    </span>
                  )}
                  <span className="w-9 shrink-0 self-center text-xs text-[var(--dim)] sm:w-auto sm:min-w-0 sm:self-auto sm:truncate sm:whitespace-nowrap">
                    {/* Phones stack the quote time in two lines — date
                        (11/28) on top, clock (05:59) below (user,
                        2026-11-28: 这一行的时间显示不全，改成日期在
                        上面，时间在下面）: at 3-decimal session prices
                        the single-line time truncated to 「11/28 05...」.
                        The stack lives in a fixed 36px-wide, shrink-0
                        slot at the row's end, so it never truncates and
                        never squeezes the badge, main price, pct or the
                        secondary regular info ahead of it. The time
                        shown is the displayed quote's own timestamp
                        (the pre/post quote's in extended hours).
                        sm and up keep the single-line full date. */}
                    {/* Phones drop the 「报价」 label (user, 2026-11-27:
                        手机端报价这两个字也隐藏，只要后面的显示时间）so
                        the time itself has room to render untruncated;
                        sm and up keep the label. */}
                    {/* Time stack sizing (user, 2026-11-28): the date
                        and clock render at the same 10px as the 「正盘」
                        secondary label, and the two lines together are
                        exactly as tall as the main price at the row's
                        start — the phone main price is leading-7 (28px),
                        so each line is 14px and the stack's top/bottom
                        edges align with the price's. */}
                    <span className="num flex w-9 flex-col items-end text-[10px] leading-[14px] sm:hidden">
                      <span className="whitespace-nowrap">{fmtDatePart(dq.ts)}</span>
                      <span className="whitespace-nowrap">{fmtClockPart(dq.ts)}</span>
                    </span>
                    <span className="hidden sm:inline">报价 {fmtTime(dq.ts, true)}</span>
                  </span>
                </div>

                {/* Stats grid （今开/最高/最低/昨收/成交量/成交额/EPS/股息率）
                    hidden entirely (user, 2026-11-27: 数据太复杂，先隐藏）:
                    the header keeps only the session badge, session price
                    and pct, regular price and pct, and the quote time. The
                    underlying quote/static data is untouched. */}
              </div>

              {/* The standalone period / MA control row that used to
                  sit here is gone (user, 2026-11-28): the period
                  controls （日K / 周K / 自动刷新） now overlay the
                  top-left of the chart column below (the intraday
                  panel's corner in the day view), and the MA toggles
                  overlay the candle chart's own top-left. The height
                  this row took goes to the watchlist (six phone rows)
                  and the charts. The manual 「刷新图表」 button stays
                  hidden as before — auto-refresh covers it. */}

              {/* Candle legend line （日期/开/高/低/收/涨跌幅/量） hidden
                  entirely (user, 2026-11-27: 图例行整行隐藏）; the MA lines
                  themselves still draw on the chart. The freed height goes
                  to the flex-1 candle canvas on desktop; on phones the
                  watchlist below takes a share of it (see the aside). */}

              {/* Every text block keeps its natural height (shrink-0);
                  the candle canvas is the one flexible element inside
                  this pane at every width. On phones it flex-fills
                  whatever height remains inside the fixed 100dvh screen
                  after the watchlist below takes its six-row share of
                  the space the hidden blocks freed (user, 2026-11-27 /
                  2026-11-28: the earlier fixed 152px phone height is
                  retired — the page no longer scrolls, so nothing can
                  be crushed off-screen; the intraday panel above keeps
                  its compact height and the candles absorb the rest).
                  The wrapper is relative: the period-controls overlay
                  is anchored to its top-left corner. */}
              <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
                {/* Left control column (user, 2026-11-28: 日K、周K、
                    自动刷新、MA5/30/120/225 在左边缘一列垂直排列、
                    居中对齐）: pinned to the chart column's far left
                    edge, every item centered in the column. In the
                    day view it starts over the intraday panel's
                    top-left corner — its blank left-axis column —
                    and continues over the candle chart's blank left
                    column; in the week view (no intraday panel) it
                    starts at the candle chart's top-left. The MA
                    toggles form the column's lower section, framed
                    by the hairline under 自动刷新 above and the
                    thin full-width line showing through the
                    backdrop below MA225 (the intraday panel's top
                    border in the day view), and the MA group sits
                    VERTICALLY CENTERED between those two lines:
                    pt-[11px] above MA5, pb-3 below MA225 — the
                    section's bottom edge lands on that long line
                    (the section's own short divider under MA225
                    was deleted, user, 2026-11-29: it doubled the
                    long line just beneath it), so the whitespace
                    over MA5 equals the whitespace under MA225. A
                    translucent backdrop keeps the labels
                    readable over any line that passes underneath.
                    The column is exactly CHART_AXIS_WIDTH wide —
                    the blank axis column it overlays, so no plot
                    area is covered — and starts at the same left-1
                    inset as the chart container's mx-1, which puts
                    its horizontal center on the SAME vertical line
                    as the thermometer chart's control stack below
                    (温度染色 / 设置， centered in its own
                    CHART_AXIS_WIDTH column inside that mx-1
                    container): the stacks share one center line
                    (user, 2026-11-28: 是跟上面的日K、周K还有MA5
                    这些居中对齐）. At content width (~52px) the
                    centers sat ~5px apart. */}
                <div
                  className="absolute left-1 top-[5px] z-20 flex flex-col items-center rounded bg-[#131722]/75 px-1 py-1"
                  style={{ width: CHART_AXIS_WIDTH }}
                >
                  {periodControls}
                  {chart.data && chartHasData && (
                    <div
                      className="mt-1 flex flex-col items-center gap-0 border-t border-[var(--border)] pb-3 pt-[11px]"
                      aria-label="均线开关"
                    >
                      {maLegend}
                    </div>
                  )}
                </div>
                {/* Flex order puts the intraday panel ABOVE the day
                    candles at every width (user, 2026-11-27: desktop
                    follows the phone order — no more candles-on-top on
                    lg). DOM order stays candles-then-intraday; only the
                    visual order flips. */}
                <div className="relative order-2 mx-1 min-h-0 flex-1">
                  {chart.isPending && !chart.data ? (
                    <div className="absolute inset-0 flex items-center justify-center text-sm text-[var(--dim)]">
                      加载图表…
                    </div>
                  ) : chart.data && chartHasData ? (
                    <ChartView
                      key={`${symbol}:${period}`}
                      data={chart.data}
                      period={period}
                      maOn={maOn}
                      barColorOn={barColorOn}
                      onBarColorChange={setBarColorOn}
                      onOpenThermoSettings={openThermoSettings}
                    />
                  ) : (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
                      <p className="text-sm text-[var(--dim)]">
                        {pulling
                          ? "正在拉取行情数据，稍等几秒…"
                          : "这个周期还没有数据。点下面按钮拉取。"}
                      </p>
                      {symbol && (
                        <button
                          type="button"
                          disabled={pulling}
                          onClick={() => startChartRefresh(symbol, period)}
                          className="rounded-md bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[#06251f] disabled:cursor-wait disabled:opacity-60"
                        >
                          {pulling ? "拉取中…" : "拉取数据"}
                        </button>
                      )}
                    </div>
                  )}
                  {/* The MA toggles are NOT here: they sit in the
                      left control column above, under the hairline
                      below 自动刷新， vertically centered between
                      that hairline and the thin full-width line
                      below MA225 (user, 2026-11-29). */}
                </div>

                {period === "day" && chart.data && chartHasData && (
                  <section
                    aria-label="今日分时"
                    className="order-1 mt-1 shrink-0 border-t border-[var(--border)]"
                  >
                    {/* Intraday legend row （标题/最高/最低/时间/价/收益率/
                        均价/量） hidden entirely (user, 2026-11-27): only
                        the chart itself stays — including the highest /
                        lowest return labels drawn on it. */}
                    <div className="relative mx-1 h-[104px] sm:h-[150px]">
                      {intradayHasData ? (
                        <IntradayPanel
                          key={`${symbol}:${chart.data.intradayDate ?? "none"}`}
                          data={chart.data}
                        />
                      ) : (
                        <div className="absolute inset-0 flex items-center justify-center px-6 text-center text-sm text-[var(--dim)]">
                          {pulling
                            ? "正在拉取今日分时…"
                            : "还没有今日分时数据，自动刷新会连同日 K 一起拉取。"}
                        </div>
                      )}
                    </div>
                  </section>
                )}

                {/* 温度计 no longer has its own section here: it is
                    ChartView's second chart, fixed-height at the
                    bottom of the candle chart where the volume bars
                    used to be, sharing the candles' time axis by
                    sync (user, 2026-11-28). The space this section
                    used to take goes back to the flex-1 chart, so the
                    phone stays one screen. */}
              </div>

              {/* Explanatory footer text （合成 K 线说明 / 本地已存 N 根 /
                  数据来源 / 最近更新 / 免责声明） hidden at every width
                  (user, 2026-11-27: 底部说明整段隐藏，尽量简洁）; only a
                  pending action error still shows, in place. */}
              {actionError && (
                <footer className="shrink-0 px-3 pb-2 pt-1 text-[11px] leading-4 lg:px-4">
                  <p className="text-[var(--up)]">{actionError}</p>
                </footer>
              )}
            </>
          )}
        </main>
      </div>

      {/* 温度计 settings panel — the TV inputs dialog mirrored: every
          input of the Pine script, defaults from the code. Saving
          persists server-side; the chart, background bands, long MA,
          threshold lines and watchlist temperatures all recompute
          from the new values on the next read. */}
      {settingsDraft && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4"
          role="dialog"
          aria-modal="true"
          aria-label="温度计指标设置"
        >
          <div className="max-h-[92dvh] w-full max-w-[380px] overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] p-4 shadow-xl">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-base font-semibold">温度计指标 · 输入</h2>
              <button
                type="button"
                aria-label="关闭设置"
                onClick={() => setSettingsDraft(null)}
                className="px-1 text-lg leading-none text-[var(--dim)] hover:text-[var(--text)]"
              >
                ×
              </button>
            </div>
            <ThermoNumRow
              label="温度计回溯期数"
              value={settingsDraft.len}
              onChange={(v) => setSettingsDraft({ ...settingsDraft, len: v })}
              fieldProps={{ ...FIELDS.saveThermoSettings.settings.len }}
            />
            <ThermoCheckRow
              label="显示牛市低温区"
              checked={settingsDraft.bg}
              onChange={(v) => setSettingsDraft({ ...settingsDraft, bg: v })}
            />
            <ThermoCheckRow
              label="显示熊市低温区"
              checked={settingsDraft.bg2}
              onChange={(v) => setSettingsDraft({ ...settingsDraft, bg2: v })}
            />
            <ThermoNumRow
              label="牛市低温门槛"
              value={settingsDraft.cool1}
              onChange={(v) => setSettingsDraft({ ...settingsDraft, cool1: v })}
              fieldProps={{ ...FIELDS.saveThermoSettings.settings.cool1 }}
            />
            <ThermoNumRow
              label="熊市低温门槛"
              value={settingsDraft.cool2}
              onChange={(v) => setSettingsDraft({ ...settingsDraft, cool2: v })}
              fieldProps={{ ...FIELDS.saveThermoSettings.settings.cool2 }}
            />
            <ThermoCheckRow
              label="显示长均线"
              checked={settingsDraft.longplot}
              onChange={(v) => setSettingsDraft({ ...settingsDraft, longplot: v })}
            />
            <ThermoNumRow
              label="长均线长度"
              value={settingsDraft.long}
              onChange={(v) => setSettingsDraft({ ...settingsDraft, long: v })}
              fieldProps={{ ...FIELDS.saveThermoSettings.settings.long }}
            />
            <ThermoCheckRow
              label="高温线（默认80）"
              checked={settingsDraft.showThreshold1}
              onChange={(v) =>
                setSettingsDraft({ ...settingsDraft, showThreshold1: v })
              }
            />
            <ThermoNumRow
              label="高温线"
              value={settingsDraft.threshold1}
              onChange={(v) =>
                setSettingsDraft({ ...settingsDraft, threshold1: v })
              }
              fieldProps={{ ...FIELDS.saveThermoSettings.settings.threshold1 }}
            />
            <ThermoCheckRow
              label="低温线（默认25）"
              checked={settingsDraft.showThreshold2}
              onChange={(v) =>
                setSettingsDraft({ ...settingsDraft, showThreshold2: v })
              }
            />
            <ThermoNumRow
              label="低温线"
              value={settingsDraft.threshold2}
              onChange={(v) =>
                setSettingsDraft({ ...settingsDraft, threshold2: v })
              }
              fieldProps={{ ...FIELDS.saveThermoSettings.settings.threshold2 }}
            />
            {settingsError && (
              <p className="mt-2 text-xs text-[var(--up)]">{settingsError}</p>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setSettingsDraft({ ...THERMO_DEFAULTS_CLIENT });
                  setSettingsError(null);
                }}
                className="mr-auto rounded-md border border-[var(--border)] px-4 py-2 text-sm"
              >
                重置参数
              </button>
              <button
                type="button"
                onClick={() => setSettingsDraft(null)}
                className="rounded-md border border-[var(--border)] px-4 py-2 text-sm"
              >
                取消
              </button>
              <button
                type="button"
                onClick={confirmThermoSettings}
                disabled={saveSettingsMut.isPending}
                className="rounded-md bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[#06251f] disabled:opacity-50"
              >
                {saveSettingsMut.isPending ? "保存中…" : "确认"}
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
