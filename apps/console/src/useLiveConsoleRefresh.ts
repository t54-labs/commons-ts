import {useEffect, useRef, useState, type RefObject} from "react";
import type {ActivityEvent, ConsoleView, Overview} from "./types";

type WorkspaceView = "overview" | "directory";

export interface LiveConsoleRefreshController {
  live: boolean;
}

export function useLiveConsoleRefresh({
  overview,
  projectId,
  view,
  selectedProjectId,
  workspaceView,
  refreshOverview,
  refreshVillage,
  refreshDirectory,
  refreshProject,
  refreshCollection,
  refreshSelectedAgent,
  refreshSelectedAgentForActivity,
}: {
  overview: Overview | null;
  projectId: string;
  view: ConsoleView;
  selectedProjectId: RefObject<string>;
  workspaceView: RefObject<WorkspaceView>;
  refreshOverview: () => Promise<void>;
  refreshVillage: () => Promise<void>;
  refreshDirectory: () => Promise<void>;
  refreshProject: (projectId: string) => Promise<void>;
  refreshCollection: () => void;
  refreshSelectedAgent: () => void;
  refreshSelectedAgentForActivity: (event: ActivityEvent) => void;
}): LiveConsoleRefreshController {
  const [live, setLive] = useState(false);
  const refreshTimer = useRef<number | null>(null);
  const streamReady = overview !== null;

  useEffect(() => {
    if (!streamReady || !overview) return;
    const params = new URLSearchParams({after: String(overview.latest_event_id)});
    if (projectId) params.set("project_id", projectId);
    const stream = new EventSource(`/v1/console/events?${params.toString()}`);
    stream.addEventListener("open", () => setLive(true));
    stream.addEventListener("error", () => setLive(false));
    stream.addEventListener("activity", (rawEvent) => {
      setLive(true);
      try {
        const event = JSON.parse((rawEvent as MessageEvent<string>).data) as ActivityEvent;
        refreshSelectedAgentForActivity(event);
      } catch {
        // A malformed event still triggers a conservative summary refresh.
      }
      if (refreshTimer.current != null) window.clearTimeout(refreshTimer.current);
      refreshTimer.current = window.setTimeout(() => {
        void refreshOverview();
        void refreshVillage();
        if (workspaceView.current === "directory" && !selectedProjectId.current) {
          void refreshDirectory();
        }
        if (projectId) void refreshProject(projectId);
        if (projectId && view !== "overview") refreshCollection();
      }, 250);
    });
    return () => {
      stream.close();
      if (refreshTimer.current != null) window.clearTimeout(refreshTimer.current);
    };
  }, [
    projectId,
    refreshCollection,
    refreshDirectory,
    refreshOverview,
    refreshProject,
    refreshSelectedAgentForActivity,
    refreshVillage,
    selectedProjectId,
    streamReady,
    view,
    workspaceView,
  ]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void refreshOverview();
      void refreshVillage();
      if (workspaceView.current === "directory" && !selectedProjectId.current) {
        void refreshDirectory();
      }
      if (projectId) void refreshProject(projectId);
      if (projectId && view !== "overview") refreshCollection();
      refreshSelectedAgent();
    }, 20_000);
    return () => window.clearInterval(interval);
  }, [
    projectId,
    refreshCollection,
    refreshDirectory,
    refreshOverview,
    refreshProject,
    refreshSelectedAgent,
    refreshVillage,
    selectedProjectId,
    view,
    workspaceView,
  ]);

  return {live};
}
