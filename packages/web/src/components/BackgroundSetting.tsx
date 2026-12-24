import { useEffect, useRef } from "react";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import {
  backgroundColor,
  backgroundTheme,
  type CustomBackground,
  isCustomBackground,
} from "@/lib/background";
import {
  DARK_BACKGROUNDS,
  LIGHT_BACKGROUNDS,
  setAppearance,
  setTheme,
  type Theme,
  useBackground,
  useTheme,
} from "@/lib/theme";
import { cn } from "@/lib/utils";

/** Presets for the current theme plus any color; a color picks the theme that reads best on it. */
export function BackgroundSetting({
  disabled,
  onThemeCommit,
}: {
  disabled: boolean;
  onThemeCommit: (theme: Theme) => void;
}) {
  const { theme } = useTheme();
  const background = useBackground();
  const custom = isCustomBackground(background);
  const input = useRef<HTMLInputElement>(null);
  const themeBeforePick = useRef<Theme | null>(null);

  function preview(hex: string) {
    if (!isCustomBackground(hex)) return;
    const next = backgroundTheme(hex);
    themeBeforePick.current ??= theme;
    setAppearance(next === "dark" ? { darkBackground: hex } : { lightBackground: hex });
    if (next !== theme) setTheme(next);
  }

  // React's onChange follows every drag; the native change event marks the final choice.
  useEffect(() => {
    const element = input.current;
    if (!element) return;
    const commit = () => {
      const before = themeBeforePick.current;
      themeBeforePick.current = null;
      const hex = element.value as CustomBackground;
      const next = backgroundTheme(hex);
      // Save the readable color, which index.html can paint as is on the next load.
      const readable = backgroundColor(hex, next) as CustomBackground;
      setAppearance(next === "dark" ? { darkBackground: readable } : { lightBackground: readable });
      if (before && before !== next) onThemeCommit(next);
    };
    element.addEventListener("change", commit);
    return () => element.removeEventListener("change", commit);
  }, [onThemeCommit]);

  return (
    <div>
      <div className="mb-2 flex items-center gap-1">
        <h3 className="text-sm font-medium">Background</h3>
        <HelpPopover label="background" testId="settings-background-help">
          Each theme keeps its own background. A light color switches ORC to the Light theme and a
          dark one to Dark. Colors too close to the text are adjusted so it stays readable.
        </HelpPopover>
      </div>
      <fieldset aria-label="Background" className="flex flex-wrap gap-2">
        {(theme === "dark" ? DARK_BACKGROUNDS : LIGHT_BACKGROUNDS).map(({ value, label, hint }) => (
          <Button
            key={value}
            variant={background === value ? "secondary" : "outline"}
            aria-pressed={background === value}
            data-testid={`settings-background-${value}`}
            title={hint}
            onClick={() =>
              setAppearance(
                value === "default" ? { lightBackground: value } : { darkBackground: value },
              )
            }
          >
            {label}
          </Button>
        ))}
        <Button asChild variant={custom ? "secondary" : "outline"}>
          <label
            data-testid="settings-background-custom-label"
            data-selected={custom}
            className={cn(
              "cursor-pointer max-md:min-h-11 pointer-coarse:min-h-11 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-focus",
              disabled && "pointer-events-none opacity-50",
            )}
          >
            <input
              ref={input}
              type="color"
              data-testid="settings-background-custom"
              aria-label={custom ? "Custom background color, selected" : "Custom background color"}
              disabled={disabled}
              value={custom ? background : backgroundColor(background, theme)}
              onChange={(event) => preview(event.target.value)}
              className="size-5 shrink-0 cursor-pointer appearance-none overflow-hidden rounded border border-[rgb(var(--control-border))] bg-transparent p-0 outline-none [&::-moz-color-swatch]:border-0 [&::-webkit-color-swatch-wrapper]:p-0 [&::-webkit-color-swatch]:border-0"
            />
            Custom
          </label>
        </Button>
      </fieldset>
    </div>
  );
}
