import { writable } from "svelte/store";

export type ToastLevel = "info" | "success" | "warning" | "error";

export interface ToastItem {
  id: string;
  level: ToastLevel;
  message: string;
}

interface ErrorState {
  message: string | null;
  show: boolean;
  toasts: ToastItem[];
}

const MAX_TOASTS = 3;

function createErrorStore() {
  const { subscribe, set, update } = writable<ErrorState>({
    message: null,
    show: false,
    toasts: [],
  });
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let sequence = 0;

  function dismiss(id: string): void {
    const timer = timers.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.delete(id);
    }
    update((state) => {
      const nextToasts = state.toasts.filter((t) => t.id !== id);
      const latestError = nextToasts.find((t) => t.level === "error") ?? null;
      return {
        message: latestError?.message ?? null,
        show: nextToasts.length > 0,
        toasts: nextToasts,
      };
    });
  }

  function push(message: string, level: ToastLevel = "error", durationMs = 4500): string {
    const id = `toast-${Date.now()}-${++sequence}`;
    update((state) => {
      // Deduplicate identical consecutive message to prevent spam
      const filtered = state.toasts.filter((t) => t.message !== message);
      const nextToasts = [{ id, level, message }, ...filtered].slice(0, MAX_TOASTS);
      return {
        message: level === "error" ? message : state.message,
        show: true,
        toasts: nextToasts,
      };
    });

    if (durationMs > 0) {
      const timer = setTimeout(() => dismiss(id), durationMs);
      timers.set(id, timer);
    }
    return id;
  }

  function hideError(): void {
    timers.forEach((timer) => clearTimeout(timer));
    timers.clear();
    set({ message: null, show: false, toasts: [] });
  }

  return {
    subscribe,
    push,
    dismiss,
    showInfo: (message: string, durationMs = 3500) => push(message, "info", durationMs),
    showSuccess: (message: string, durationMs = 3000) => push(message, "success", durationMs),
    showWarning: (message: string, durationMs = 4500) => push(message, "warning", durationMs),
    showError: (message: string, durationMs = 5000) => push(message, "error", durationMs),
    hideError,
  };
}

export const errorStore = createErrorStore();
