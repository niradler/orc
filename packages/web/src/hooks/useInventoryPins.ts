import { useMemo, useSyncExternalStore } from "react";

const event = "orc-inventory-change";
function subscribe(update: () => void) {
  window.addEventListener(event, update);
  window.addEventListener("storage", update);
  return () => {
    window.removeEventListener(event, update);
    window.removeEventListener("storage", update);
  };
}
export function preference(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
export function savePreference(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
    window.dispatchEvent(new Event(event));
    return true;
  } catch {
    return false;
  }
}
export function useInventoryPins(threadId?: string) {
  const key = `orc:inventory:pins:${threadId}`;
  const raw = useSyncExternalStore(subscribe, () => preference(key));
  const pins = useMemo<string[]>(() => {
    try {
      const value = JSON.parse(raw ?? "[]");
      return Array.isArray(value) ? value.filter((id) => typeof id === "string") : [];
    } catch {
      return [];
    }
  }, [raw]);
  return {
    pins,
    toggle: (id: string) =>
      savePreference(
        key,
        JSON.stringify(pins.includes(id) ? pins.filter((p) => p !== id) : [...pins, id]),
      ),
  };
}
