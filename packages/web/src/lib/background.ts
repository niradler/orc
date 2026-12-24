import type { Theme } from "./theme";

export type CustomBackground = `#${string}`;
export type DarkBackground = "black" | "charcoal" | CustomBackground;
export type LightBackground = "default" | CustomBackground;
export type Background = DarkBackground | LightBackground;

type Rgb = [number, number, number];

const PRESET_COLORS = { black: "#000000", charcoal: "#1f1f1e", default: "#fafafa" } as const;

/** Body text keeps 7:1 on the canvas; every other text color keeps 4.5:1 on every surface. */
const BODY_CONTRAST = 7;
const TEXT_CONTRAST = 4.5;
const CONTROL_CONTRAST = 3;
const STEP = 0.02;

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];

type Recipe = {
  foreground: Rgb;
  /** The end of the scale the canvas moves toward until text is readable. */
  anchor: Rgb;
  surfaces: Record<string, [toward: Rgb, amount: number]>;
  text: Record<string, Rgb>;
  controls: Record<string, Rgb>;
};

const RECIPES: Record<Theme, Recipe> = {
  dark: {
    foreground: [236, 236, 236],
    anchor: BLACK,
    surfaces: {
      surface: [WHITE, 0.05],
      "surface-low": [WHITE, 0],
      "surface-high": [WHITE, 0.08],
      "surface-highest": [WHITE, 0.12],
      "surface-bright": [WHITE, 0.28],
      border: [WHITE, 0.12],
    },
    text: {
      "muted-foreground": [163, 163, 163],
      success: [133, 193, 157],
      warning: [214, 182, 117],
      error: [226, 145, 154],
      progress: [138, 180, 248],
      primary: [222, 222, 222],
    },
    controls: { focus: [196, 196, 196], "control-border": [113, 113, 113] },
  },
  light: {
    foreground: [37, 38, 42],
    anchor: WHITE,
    surfaces: {
      surface: [WHITE, 0.6],
      "surface-low": [WHITE, 0],
      "surface-high": [BLACK, 0.03],
      "surface-highest": [BLACK, 0.07],
      "surface-bright": [BLACK, 0.12],
      border: [BLACK, 0.12],
    },
    text: {
      "muted-foreground": [98, 102, 110],
      success: [70, 102, 83],
      warning: [121, 95, 48],
      error: [155, 69, 77],
      progress: [49, 87, 151],
    },
    controls: { focus: [80, 101, 133], "control-border": [133, 137, 145] },
  },
};

export function isCustomBackground(value: string | null): value is CustomBackground {
  return value !== null && /^#[0-9a-f]{6}$/i.test(value);
}

function parse(hex: CustomBackground): Rgb {
  return [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as Rgb;
}

function mix(from: Rgb, to: Rgb, amount: number): Rgb {
  return from.map((value, i) => Math.round(value + ((to[i] ?? 0) - value) * amount)) as Rgb;
}

function luminance(color: Rgb): number {
  const [r, g, b] = color.map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/** Moves `from` toward `to` only as far as needed; `to` itself must satisfy the check. */
function shiftUntil(from: Rgb, to: Rgb, readable: (color: Rgb) => boolean): Rgb {
  for (let amount = 0; amount < 1; amount += STEP) {
    const color = mix(from, to, amount);
    if (readable(color)) return color;
  }
  return to;
}

/** The theme whose text is easier to read on this color. */
export function backgroundTheme(hex: CustomBackground): Theme {
  const color = parse(hex);
  return contrast(color, BLACK) > contrast(color, WHITE) ? "light" : "dark";
}

const cache = new Map<string, Record<string, string>>();

/** Surface, text and border tokens for a custom canvas, in the `R G B` form the CSS uses. */
export function customBackgroundTokens(
  hex: CustomBackground,
  theme: Theme,
): Record<string, string> {
  const key = `${theme}:${hex}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const { foreground, anchor, surfaces, text, controls } = RECIPES[theme];
  const canvas = shiftUntil(
    parse(hex),
    anchor,
    (color) => contrast(color, foreground) >= BODY_CONTRAST,
  );
  const colors: Record<string, Rgb> = { background: canvas, foreground };
  for (const [name, [toward, amount]] of Object.entries(surfaces))
    colors[name] = mix(canvas, toward, amount);
  const behindText = ["background", "surface", "surface-high", "surface-highest"].map(
    (name) => colors[name] as Rgb,
  );
  const readable = (minimum: number) => (color: Rgb) =>
    behindText.every((behind) => contrast(color, behind) >= minimum);
  for (const [name, color] of Object.entries(text))
    colors[name] = shiftUntil(color, foreground, readable(TEXT_CONTRAST));
  for (const [name, color] of Object.entries(controls))
    colors[name] = shiftUntil(color, foreground, readable(CONTROL_CONTRAST));
  const tokens = Object.fromEntries(
    Object.entries(colors).map(([name, color]) => [`--${name}`, color.join(" ")]),
  );
  cache.set(key, tokens);
  return tokens;
}

/** The canvas as a CSS color, after any shift made for readability. */
export function backgroundColor(background: Background, theme: Theme): string {
  if (!isCustomBackground(background))
    return PRESET_COLORS[background as keyof typeof PRESET_COLORS];
  const canvas = customBackgroundTokens(background, theme)["--background"] ?? "";
  return `#${canvas
    .split(" ")
    .map((value) => Number(value).toString(16).padStart(2, "0"))
    .join("")}`;
}
