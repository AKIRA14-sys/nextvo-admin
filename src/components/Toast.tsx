"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type ToastTone = "success" | "error";

export type ToastState = { message: string; tone: ToastTone; id: number } | null;

/**
 * Minimal toast with an auto-dismiss timer.
 *
 * Returns a `show` callback and the element to render. Errors stay noticeably longer than
 * confirmations because they carry something the operator has to read and act on.
 */
export function useToast() {
  const [toast, setToast] = useState<ToastState>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const counter = useRef(0);

  const show = useCallback((message: string, tone: ToastTone = "success") => {
    if (timer.current) clearTimeout(timer.current);
    counter.current += 1;
    setToast({ message, tone, id: counter.current });
    timer.current = setTimeout(() => setToast(null), tone === "error" ? 8000 : 4000);
  }, []);

  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const element = toast ? (
    <div className={`toast toast-${toast.tone}`} role={toast.tone === "error" ? "alert" : "status"} aria-live="polite">
      {toast.message}
    </div>
  ) : null;

  return { show, element, toast };
}
