import {useCallback, useRef, useState, type RefObject} from "react";
import {ApiError, getDayActivity} from "./api";
import type {DayActivity} from "./types";

export interface DayActivityController {
  selectedDay: string | null;
  detail: DayActivity | null;
  loading: boolean;
  error: string;
  open: (date: string, before?: string | null) => Promise<void>;
  close: () => void;
  toggle: (date: string) => void;
  refresh: () => void;
  loadMore: () => void;
}

export function useDayActivity({
  selectedProjectId,
  onUnauthorized,
}: {
  selectedProjectId: RefObject<string>;
  onUnauthorized: () => void;
}): DayActivityController {
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [detail, setDetail] = useState<DayActivity | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const requestId = useRef(0);
  const selectedDayRef = useRef<string | null>(null);

  const open = useCallback(async (date: string, before?: string | null) => {
    const nextRequestId = ++requestId.current;
    const append = Boolean(before);
    selectedDayRef.current = date;
    setSelectedDay(date);
    if (!append) setDetail(null);
    setError("");
    setLoading(true);
    try {
      const next = await getDayActivity(date, selectedProjectId.current || undefined, before);
      if (nextRequestId !== requestId.current) return;
      setDetail((current) => append && current?.date === date
        ? {...next, events: [...current.events, ...next.events]}
        : next);
    } catch (caught) {
      if (nextRequestId !== requestId.current) return;
      if (caught instanceof ApiError && caught.status === 401) {
        onUnauthorized();
        return;
      }
      setError(caught instanceof Error
        ? caught.message
        : "Unable to load activity for this day.");
    } finally {
      if (nextRequestId === requestId.current) setLoading(false);
    }
  }, [onUnauthorized, selectedProjectId]);

  const close = useCallback(() => {
    requestId.current += 1;
    selectedDayRef.current = null;
    setSelectedDay(null);
    setDetail(null);
    setError("");
    setLoading(false);
  }, []);
  const toggle = useCallback((date: string) => {
    if (selectedDayRef.current === date) close();
    else void open(date);
  }, [close, open]);
  const refresh = useCallback(() => {
    if (selectedDayRef.current) void open(selectedDayRef.current);
  }, [open]);
  const loadMore = useCallback(() => {
    if (selectedDay && detail?.page.next_cursor) {
      void open(selectedDay, detail.page.next_cursor);
    }
  }, [detail?.page.next_cursor, open, selectedDay]);

  return {selectedDay, detail, loading, error, open, close, toggle, refresh, loadMore};
}
