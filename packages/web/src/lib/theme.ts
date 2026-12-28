import { useSyncExternalStore } from "react";
import { api } from "../api/client";
import {
  type Background,
  backgroundColor,
  type CustomBackground,
  customBackgroundTokens,
  type DarkBackground,
  isCustomBackground,
  type LightBackground,
} from "./background";

export type Theme = "dark" | "light";
export const THEME_KEY = "orc_theme";
const THEME_EVENT = "orc-theme-change";
let saveError = "";

function saveTheme(theme: Theme): void {
  setTheme(theme);
  saveError = "";
  void api.settings
    .save({ theme })
    .then((preferences) => {
      if (preferences.theme) setTheme(preferences.theme);
    })
    .catch(() => {
      saveError = "The theme changed here but could not be saved on the server. Try again.";
      window.dispatchEvent(new Event(THEME_EVENT));
    });
}

export function getTheme(): Theme {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle("dark", theme === "dark");
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  paintBackground(theme);
  window.dispatchEvent(new Event(THEME_EVENT));
}

export function persistTheme(theme: Theme) {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Appearance still works when browser storage is unavailable.
  }
}

export function setTheme(theme: Theme) {
  persistTheme(theme);
  applyTheme(theme);
}

function subscribe(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === THEME_KEY || event.key === null) {
      applyTheme(event.newValue === "light" ? "light" : "dark");
    }
  };
  window.addEventListener(THEME_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(THEME_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useTheme() {
  const theme = useSyncExternalStore(subscribe, getTheme, () => "dark" as const);
  const error = useSyncExternalStore(
    subscribe,
    () => saveError,
    () => "",
  );
  return { theme, setTheme: saveTheme, error };
}

export type FontSize = "small" | "default" | "large" | "x-large";
export type UiFont = "system" | "inter" | "geist";
export type ChatFont = "interface" | "system" | "inter" | "geist" | "serif";
export type ChatWidth = "comfortable" | "wide" | "full";
export type Appearance = {
  desktop: FontSize;
  phone: FontSize;
  font: UiFont;
  chatFont: ChatFont;
  chatDesktop: FontSize;
  chatPhone: FontSize;
  chatWidth: ChatWidth;
  darkBackground: DarkBackground;
  lightBackground: LightBackground;
};

export const FONT_SIZE_KEY = "orc_font_size";
const APPEARANCE_KEYS: Record<keyof Appearance, string> = {
  desktop: FONT_SIZE_KEY,
  phone: "orc_font_size_phone",
  font: "orc_font",
  chatFont: "orc_chat_font",
  chatDesktop: "orc_chat_text",
  chatPhone: "orc_chat_text_phone",
  chatWidth: "orc_chat_width",
  darkBackground: "orc_dark_background",
  lightBackground: "orc_light_background",
};
const APPEARANCE_EVENT = "orc-appearance-change";
const PHONE_QUERY = "(max-width: 767px)";

export const FONT_SIZES: { value: FontSize; label: string; hint: string }[] = [
  { value: "small", label: "Small", hint: "About 6% smaller." },
  { value: "default", label: "Default", hint: "The standard size." },
  { value: "large", label: "Large", hint: "About 12% larger." },
  { value: "x-large", label: "Extra large", hint: "About 25% larger." },
];
export const UI_FONTS: { value: UiFont; label: string; hint: string }[] = [
  { value: "system", label: "System", hint: "This device's interface font, e.g. SF Pro on macOS." },
  { value: "inter", label: "Inter", hint: "An open sans-serif drawn for screens." },
  { value: "geist", label: "Geist", hint: "An open, geometric sans-serif drawn for screens." },
];
export const CHAT_FONTS: { value: ChatFont; label: string; hint: string }[] = [
  { value: "interface", label: "Same as interface", hint: "Messages use the interface font." },
  { value: "system", label: "System", hint: "This device's interface font, e.g. SF Pro on macOS." },
  { value: "inter", label: "Inter", hint: "An open sans-serif drawn for screens." },
  { value: "geist", label: "Geist", hint: "An open, geometric sans-serif drawn for screens." },
  { value: "serif", label: "Serif", hint: "A book serif, like Claude's chat default." },
];
type BackgroundPreset<T> = { value: T; label: string; hint: string };
export const DARK_BACKGROUNDS: BackgroundPreset<"black" | "charcoal">[] = [
  { value: "black", label: "Black", hint: "Pure black. The default." },
  {
    value: "charcoal",
    label: "Charcoal",
    hint: "Soft dark gray; easier on the eyes for long reading.",
  },
];
export const LIGHT_BACKGROUNDS: BackgroundPreset<"default">[] = [
  { value: "default", label: "Off-white", hint: "Clean off-white. The default." },
];
export const CHAT_WIDTHS: { value: ChatWidth; label: string; hint: string }[] = [
  { value: "comfortable", label: "Comfortable", hint: "About 75 characters per line." },
  { value: "wide", label: "Wide", hint: "About 100 characters per line." },
  { value: "full", label: "Full", hint: "Uses the whole conversation pane." },
];

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function pick<T extends string>(value: string | null, options: { value: T }[], fallback: T): T {
  return options.find((option) => option.value === value)?.value ?? fallback;
}

function pickBackground<T extends Background>(
  value: string | null,
  presets: BackgroundPreset<T>[],
  fallback: T,
): T | CustomBackground {
  return isCustomBackground(value) ? value : pick(value, presets, fallback);
}

function readAppearance(): Appearance {
  return {
    desktop: pick(stored(APPEARANCE_KEYS.desktop), FONT_SIZES, "default"),
    phone: pick(
      stored(APPEARANCE_KEYS.phone) ?? stored(APPEARANCE_KEYS.desktop),
      FONT_SIZES,
      "default",
    ),
    font: pick(stored(APPEARANCE_KEYS.font), UI_FONTS, "system"),
    chatFont: pick(stored(APPEARANCE_KEYS.chatFont), CHAT_FONTS, "interface"),
    chatDesktop: pick(stored(APPEARANCE_KEYS.chatDesktop), FONT_SIZES, "large"),
    chatPhone: pick(stored(APPEARANCE_KEYS.chatPhone), FONT_SIZES, "default"),
    chatWidth: pick(stored(APPEARANCE_KEYS.chatWidth), CHAT_WIDTHS, "wide"),
    darkBackground: pickBackground(
      stored(APPEARANCE_KEYS.darkBackground),
      DARK_BACKGROUNDS,
      "black",
    ),
    lightBackground: pickBackground(
      stored(APPEARANCE_KEYS.lightBackground),
      LIGHT_BACKGROUNDS,
      "default",
    ),
  };
}

let snapshot = readAppearance();
let paintedTokens: string[] = [];

/** Presets live in the stylesheet; a custom color overrides its tokens on the root element. */
function paintBackground(theme: Theme) {
  const root = document.documentElement;
  const background = backgroundFor(snapshot, theme);
  const custom = isCustomBackground(background);
  const tokens = custom ? customBackgroundTokens(background, theme) : {};
  for (const name of [...paintedTokens, "--background"]) root.style.removeProperty(name);
  for (const [name, value] of Object.entries(tokens)) root.style.setProperty(name, value);
  paintedTokens = Object.keys(tokens);
  root.dataset.darkBackground = isCustomBackground(snapshot.darkBackground)
    ? "custom"
    : snapshot.darkBackground;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", backgroundColor(background, theme));
}

function backgroundFor(appearance: Appearance, theme: Theme): Background {
  return theme === "dark" ? appearance.darkBackground : appearance.lightBackground;
}

// index.html paints only the canvas before first paint; finish the derived colors here.
paintBackground(getTheme());
const appearanceKeys = new Set<string>(Object.values(APPEARANCE_KEYS));
window.matchMedia(PHONE_QUERY).addEventListener("change", applyAppearance);
window.addEventListener("storage", (event) => {
  if (event.key === null || appearanceKeys.has(event.key)) applyAppearance();
});

function applyAppearance() {
  snapshot = readAppearance();
  const phone = window.matchMedia(PHONE_QUERY).matches;
  const data = document.documentElement.dataset;
  const size = phone ? snapshot.phone : snapshot.desktop;
  if (size === "default") delete data.fontSize;
  else data.fontSize = size;
  data.font = snapshot.font;
  data.chatFont = snapshot.chatFont;
  data.chatText = phone ? snapshot.chatPhone : snapshot.chatDesktop;
  data.chatWidth = snapshot.chatWidth;
  paintBackground(getTheme());
  window.dispatchEvent(new Event(APPEARANCE_EVENT));
}

/** Appearance is a per-device reading preference, saved in this browser only. */
export function setAppearance(patch: Partial<Appearance>) {
  for (const [key, value] of Object.entries(patch)) {
    try {
      localStorage.setItem(APPEARANCE_KEYS[key as keyof Appearance], value);
    } catch {}
  }
  applyAppearance();
}

function subscribeAppearance(listener: () => void) {
  window.addEventListener(APPEARANCE_EVENT, listener);
  return () => window.removeEventListener(APPEARANCE_EVENT, listener);
}

export function useAppearance(): Appearance {
  return useSyncExternalStore(subscribeAppearance, () => snapshot, readAppearance);
}

/** The background in use: each theme keeps its own. */
export function useBackground(): Background {
  const { theme } = useTheme();
  return backgroundFor(useAppearance(), theme);
}
