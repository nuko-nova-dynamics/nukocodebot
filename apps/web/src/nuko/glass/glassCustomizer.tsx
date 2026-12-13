import { T, useGT } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useState, useSyncExternalStore, type CSSProperties } from "react";

import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { ColorHueSlider, ColorSaturationValuePlane } from "../../components/ui/color-picker";
import { Input } from "../../components/ui/input";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { useTheme } from "../../hooks/useTheme";
import { hexToHsv, hsvToHex, type HsvColor } from "../../lib/color";
import { cn } from "../../lib/utils";
import { mixOklab, normalizeHex, rgbFromHex, toHex } from "@t3tools/shared/nukoGlass/glassColor";
import {
  accentInk,
  GLASS_BLUR,
  GLASS_CLARITY,
  GLASS_PRESETS,
  getGlassPreset,
  picksFollowPreset,
  type GlassPicks,
  type GlassPreset,
} from "@t3tools/shared/nukoGlass/glassPresets";
import { getGlassPicks, GLASS_THEME_ID, setGlassPicks, subscribeGlassPicks } from "./glassTheme";
import { hasNativeVibrancy, subscribeNativeVibrancy } from "./glassWindowMaterial";

/*
 * Settings, Appearance, Glass: a preset, then the sky, accent, transparency and blur on top of it.
 * Every change shows at once. Drags apply once per frame, so the theme is re-applied at most that
 * often.
 */

type RefreshTheme = (options?: { readonly preservePreview?: boolean }) => void;

let pendingPicks: GlassPicks | null = null;

/** Applies picks on the next frame. A theme draft open over Glass keeps showing. */
export function scheduleGlassPicks(patch: Partial<GlassPicks>, refreshTheme: RefreshTheme): void {
  const scheduled = pendingPicks !== null;
  pendingPicks = { ...(pendingPicks ?? getGlassPicks()), ...patch };
  if (scheduled) return;
  requestAnimationFrame(() => {
    const next = pendingPicks;
    pendingPicks = null;
    if (!next) return;
    setGlassPicks(next);
    // The accent and the tinted neutrals reach the theme's color roles on a re-apply; a draft
    // preview stays, and the new picks show when it closes.
    refreshTheme({ preservePreview: true });
  });
}

function sliderStyle(value: number, range: { min: number; max: number }): CSSProperties {
  const ratio = (value - range.min) / (range.max - range.min);
  return {
    "--settings-slider-progress": `${ratio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - ratio}rem`,
  } as CSSProperties;
}

function skyGradient(sky: ReadonlyArray<string>): string {
  return `linear-gradient(160deg, ${sky.join(", ")})`;
}

/** Shown only while Glass is the theme, or one half of a light and dark mix. */
export function NukoGlassCustomizerSection() {
  const { theme, themeHalves, refreshTheme } = useTheme();
  const glassActive =
    theme === GLASS_THEME_ID ||
    themeHalves?.light === GLASS_THEME_ID ||
    themeHalves?.dark === GLASS_THEME_ID;
  if (!glassActive) return null;
  return <GlassCustomizer refreshTheme={refreshTheme} />;
}

function GlassCustomizer({ refreshTheme }: { readonly refreshTheme: RefreshTheme }) {
  const gt = useGT();
  const picks = useSyncExternalStore(subscribeGlassPicks, getGlassPicks, getGlassPicks);
  // macOS draws the blur under native vibrancy; the page's blur setting does nothing there.
  const nativeVibrancy = useSyncExternalStore(
    subscribeNativeVibrancy,
    hasNativeVibrancy,
    () => false,
  );
  const preset = getGlassPreset(picks.preset);
  const sky = picks.sky ?? preset.light.sky;
  const accent = picks.accent ?? preset.light.accent;
  const apply = (patch: Partial<GlassPicks>) => scheduleGlassPicks(patch, refreshTheme);
  const followsPreset = picksFollowPreset(picks);

  const setSkyStop = (index: number, color: string) => {
    const next = [...sky];
    next[index] = color;
    apply({ sky: next });
  };

  return (
    <SettingsSection
      id="nuko-glass"
      title={gt`Glass`}
      description={gt`Pick a preset, then make it your own. Saved on this device.`}
      headerAction={
        <Button
          type="button"
          size="compact"
          variant="outline"
          disabled={followsPreset}
          onClick={() =>
            apply({
              sky: null,
              accent: null,
              clarity: GLASS_CLARITY.default,
              blur: GLASS_BLUR.default,
            })
          }
        >
          <T>Reset to preset</T>
        </Button>
      }
    >
      <SettingsRow
        title={gt`Preset`}
        devicePreference
        description={
          picks.sky === null && picks.accent === null
            ? preset.name
            : gt`${{ preset: preset.name }}, with your colors`
        }
        control={
          <div
            role="radiogroup"
            aria-label={gt`Glass preset`}
            className="grid w-full grid-cols-3 gap-1 sm:w-auto sm:grid-cols-6"
          >
            {GLASS_PRESETS.map((option) => (
              <PresetSwatch
                key={option.id}
                preset={option}
                selected={option.id === picks.preset}
                onSelect={() => apply({ preset: option.id, sky: null, accent: null })}
              />
            ))}
          </div>
        }
      />

      <SettingsRow
        title={gt`Sky`}
        devicePreference
        description={gt`Two or three colors, top to bottom. They show through the glass.`}
        resetAction={
          picks.sky !== null ? (
            <SettingResetButton
              ariaLabel={gt`Reset sky to the preset`}
              onClick={() => apply({ sky: null })}
            />
          ) : null
        }
        control={
          <div className="flex items-center gap-2">
            <span
              aria-hidden
              className="h-7 w-16 rounded-full border border-border/70 shadow-xs/5"
              style={{ backgroundImage: skyGradient(sky) }}
            />
            <ColorSwatchPicker
              label={gt`Top sky color`}
              value={sky[0]!}
              onChange={(color) => setSkyStop(0, color)}
            />
            {sky.length === 3 ? (
              <ColorSwatchPicker
                label={gt`Middle sky color`}
                value={sky[1]!}
                onChange={(color) => setSkyStop(1, color)}
                onRemove={() => apply({ sky: [sky[0]!, sky[2]!] })}
                removeLabel={gt`Use two colors`}
              />
            ) : (
              <Button
                type="button"
                size="icon-sm-pill"
                variant="ghost-muted"
                aria-label={gt`Add a middle sky color`}
                onClick={() =>
                  apply({
                    sky: [
                      sky[0]!,
                      toHex(mixOklab(rgbFromHex(sky[0]!), rgbFromHex(sky[1]!), 0.5)),
                      sky[1]!,
                    ],
                  })
                }
              >
                <PlusIcon aria-hidden />
              </Button>
            )}
            <ColorSwatchPicker
              label={gt`Bottom sky color`}
              value={sky[sky.length - 1]!}
              onChange={(color) => setSkyStop(sky.length - 1, color)}
            />
          </div>
        }
      />

      <SettingsRow
        title={gt`Accent`}
        devicePreference
        description={gt`Fills buttons and switches. Accent text uses a shade of it that stays readable.`}
        resetAction={
          picks.accent !== null ? (
            <SettingResetButton
              ariaLabel={gt`Reset accent to the preset`}
              onClick={() => apply({ accent: null })}
            />
          ) : null
        }
        control={
          <ColorSwatchPicker
            label={gt`Accent color`}
            value={accent}
            onChange={(color) => apply({ accent: color })}
            showInk
          />
        }
      />

      <SettingsRow
        title={gt`Transparency`}
        devicePreference
        description={gt`Clearer glass shows more sky. Text stays readable at every setting.`}
        resetAction={
          picks.clarity !== GLASS_CLARITY.default ? (
            <SettingResetButton
              ariaLabel={gt`Reset transparency to default`}
              onClick={() => apply({ clarity: GLASS_CLARITY.default })}
            />
          ) : null
        }
        control={
          <RangeControl
            id="nuko-glass-clarity"
            label={gt`Transparency`}
            value={picks.clarity}
            range={GLASS_CLARITY}
            step={5}
            output={`${picks.clarity}%`}
            onChange={(clarity) => apply({ clarity })}
          />
        }
      />

      <SettingsRow
        title={gt`Blur`}
        devicePreference
        description={
          nativeVibrancy
            ? gt`macOS sets the blur on the Mac app.`
            : gt`How soft the sky looks through the glass.`
        }
        resetAction={
          !nativeVibrancy && picks.blur !== GLASS_BLUR.default ? (
            <SettingResetButton
              ariaLabel={gt`Reset blur to default`}
              onClick={() => apply({ blur: GLASS_BLUR.default })}
            />
          ) : null
        }
        control={
          <RangeControl
            id="nuko-glass-blur"
            label={gt`Blur`}
            value={picks.blur}
            range={GLASS_BLUR}
            step={2}
            output={`${picks.blur}px`}
            disabled={nativeVibrancy}
            onChange={(blur) => apply({ blur })}
          />
        }
      />
    </SettingsSection>
  );
}

function PresetSwatch(props: {
  readonly preset: GlassPreset;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const { preset, selected } = props;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={props.onSelect}
      className="group flex min-w-0 flex-col items-center gap-1 rounded-lg px-0.5 py-1 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <span
        aria-hidden
        className={cn(
          "relative block size-8 rounded-full border border-black/10 shadow-xs/5 transition-shadow dark:border-white/15",
          selected
            ? "ring-2 ring-ring ring-offset-2 ring-offset-background"
            : "group-hover:ring-2 group-hover:ring-border",
        )}
        style={{ backgroundImage: skyGradient(preset.light.sky) }}
      >
        <span
          className="absolute right-0 bottom-0 size-3 rounded-full border-2 border-white/90"
          style={{ backgroundColor: preset.light.accent }}
        />
      </span>
      <span
        className={cn(
          "max-w-full truncate text-xs",
          selected ? "font-medium text-foreground" : "text-muted-foreground",
        )}
      >
        {preset.name}
      </span>
    </button>
  );
}

function RangeControl(props: {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly range: { readonly min: number; readonly max: number };
  readonly step: number;
  readonly output: string;
  readonly disabled?: boolean;
  readonly onChange: (value: number) => void;
}) {
  const { range } = props;
  return (
    <div className={cn("flex w-full items-center gap-3 sm:w-52", props.disabled && "opacity-50")}>
      <output
        className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
        htmlFor={props.id}
      >
        {props.output}
      </output>
      <input
        aria-label={props.label}
        className="settings-slider min-w-0 flex-1"
        disabled={props.disabled}
        id={props.id}
        max={range.max}
        min={range.min}
        step={props.step}
        type="range"
        value={props.value}
        style={sliderStyle(props.value, range)}
        onChange={(event) => {
          const value = Number(event.currentTarget.value);
          if (Number.isFinite(value) && value >= range.min && value <= range.max) {
            props.onChange(value);
          }
        }}
      />
    </div>
  );
}

function ColorSwatchPicker(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (color: string) => void;
  readonly onRemove?: () => void;
  readonly removeLabel?: string;
  readonly showInk?: boolean;
}) {
  const ink = props.showInk ? accentInk(props.value) : null;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={props.label}
            className="grid size-7 place-items-center rounded-full border border-black/10 text-2xs font-semibold shadow-xs/5 outline-none transition-shadow hover:ring-2 hover:ring-border focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset dark:border-white/15"
            style={{ backgroundColor: props.value, color: ink ?? undefined }}
          >
            {ink ? (
              <span aria-hidden>
                <T>Aa</T>
              </span>
            ) : null}
          </button>
        }
      />
      <PopoverPopup side="bottom" align="end" sideOffset={6} padding="none">
        <ColorPanel label={props.label} value={props.value} onChange={props.onChange} />
        {props.onRemove ? (
          <div className="border-t border-border/60 p-1">
            <PopoverClose
              render={
                <Button
                  type="button"
                  size="compact"
                  variant="ghost-muted"
                  className="w-full justify-start"
                  onClick={props.onRemove}
                >
                  <XIcon className="size-3.5" aria-hidden />
                  {props.removeLabel}
                </Button>
              }
            />
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}

function ColorPanel(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (color: string) => void;
}) {
  const gt = useGT();
  const [hsv, setHsv] = useState(() => hexToHsv(props.value));
  const [syncedValue, setSyncedValue] = useState(props.value);
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  const currentColor = hsvToHex(hsv.h, hsv.s, hsv.v);
  // Follows outside changes (a reset, another preset) without fighting an in-progress drag.
  if (syncedValue !== props.value) {
    setSyncedValue(props.value);
    if (currentColor !== props.value.toLowerCase()) {
      setHsv(hexToHsv(props.value));
      setHexDraft(null);
    }
  }
  const change = (next: HsvColor) => {
    setHsv(next);
    props.onChange(hsvToHex(next.h, next.s, next.v));
  };
  return (
    <div className="w-56 bg-popover">
      <ColorSaturationValuePlane label={props.label} value={hsv} onChange={change} variant="edge" />
      <div className="grid gap-3 p-3">
        <ColorHueSlider
          label={gt`${{ color: props.label }} hue`}
          value={hsv.h}
          onChange={(h) => change({ ...hsv, h })}
        />
        <Input
          nativeInput
          size="compact"
          value={hexDraft ?? currentColor}
          onChange={(event) => {
            const draft = event.currentTarget.value;
            setHexDraft(draft);
            const color = normalizeHex(
              draft.length === 6 && !draft.startsWith("#") ? `#${draft}` : draft,
            );
            if (!color) return;
            setHsv(hexToHsv(color));
            props.onChange(color);
          }}
          onBlur={() => setHexDraft(null)}
          font="mono"
          aria-label={gt`${{ color: props.label }} hex value`}
          spellCheck={false}
        />
      </div>
    </div>
  );
}
