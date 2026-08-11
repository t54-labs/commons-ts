import {useCallback, useEffect, useRef, useState, type RefObject} from "react";
import {
  ApiError,
  getDirectory,
  getOverview,
  getProjectOverview,
  getVillage,
} from "./api";
import type {
  DirectorySnapshot,
  Overview,
  ProjectOverviewDetail,
  VillageSnapshot,
} from "./types";

export interface WorkspaceDataController {
  overview: Overview | null;
  overviewLoading: boolean;
  village: VillageSnapshot | null;
  villageLoading: boolean;
  villageError: string;
  directory: DirectorySnapshot | null;
  directoryLoading: boolean;
  directoryError: string;
  detail: ProjectOverviewDetail | null;
  projectLoadingId: string | null;
  error: string;
  handleError: (caught: unknown) => void;
  clearError: () => void;
  refreshOverview: () => Promise<void>;
  refreshVillage: () => Promise<void>;
  refreshDirectory: () => Promise<void>;
  refreshProject: (projectId: string, showLoading?: boolean) => Promise<void>;
  beginDirectoryLoading: () => void;
  invalidateDirectory: () => void;
  clearProject: () => void;
  prepareProject: (projectId: string) => void;
}

export function useWorkspaceData({
  projectId,
  selectedProjectId,
  onUnauthorized,
}: {
  projectId: string;
  selectedProjectId: RefObject<string>;
  onUnauthorized: () => void;
}): WorkspaceDataController {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [village, setVillage] = useState<VillageSnapshot | null>(null);
  const [villageLoading, setVillageLoading] = useState(true);
  const [villageError, setVillageError] = useState("");
  const [directory, setDirectory] = useState<DirectorySnapshot | null>(null);
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [directoryError, setDirectoryError] = useState("");
  const [detail, setDetail] = useState<ProjectOverviewDetail | null>(null);
  const [projectLoadingId, setProjectLoadingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const projectRequestId = useRef(0);
  const directoryRequestId = useRef(0);
  const projectCache = useRef(new Map<string, ProjectOverviewDetail>());

  const handleError = useCallback((caught: unknown) => {
    if (caught instanceof ApiError && caught.status === 401) {
      onUnauthorized();
      return;
    }
    setError(caught instanceof Error ? caught.message : "Unable to load Console data.");
  }, [onUnauthorized]);
  const clearError = useCallback(() => setError(""), []);

  const refreshOverview = useCallback(async () => {
    try {
      const next = await getOverview();
      setOverview(next);
      setError("");
    } catch (caught) {
      handleError(caught);
    } finally {
      setOverviewLoading(false);
    }
  }, [handleError]);

  const refreshVillage = useCallback(async () => {
    try {
      const next = await getVillage();
      setVillage(next);
      setVillageError("");
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        onUnauthorized();
        return;
      }
      setVillageError(caught instanceof Error ? caught.message : "Unable to load the Agent village.");
    } finally {
      setVillageLoading(false);
    }
  }, [onUnauthorized]);

  const refreshDirectory = useCallback(async () => {
    const requestId = ++directoryRequestId.current;
    try {
      const next = await getDirectory();
      if (requestId !== directoryRequestId.current) return;
      setDirectory(next);
      setDirectoryError("");
    } catch (caught) {
      if (requestId !== directoryRequestId.current) return;
      if (caught instanceof ApiError && caught.status === 401) {
        onUnauthorized();
        return;
      }
      setDirectoryError(caught instanceof Error
        ? caught.message
        : "Unable to load the workspace directory.");
    } finally {
      if (requestId === directoryRequestId.current) setDirectoryLoading(false);
    }
  }, [onUnauthorized]);

  const refreshProject = useCallback(async (id: string, showLoading = false) => {
    const requestId = ++projectRequestId.current;
    if (!id) {
      setDetail(null);
      setProjectLoadingId(null);
      return;
    }
    if (showLoading) setProjectLoadingId(id);
    try {
      const next = await getProjectOverview(id);
      if (requestId !== projectRequestId.current || selectedProjectId.current !== id) return;
      if (next.project.project_id !== id) {
        throw new Error(`Relay returned Project ${next.project.project_id} for ${id}.`);
      }
      projectCache.current.set(id, next);
      setDetail(next);
      setError("");
    } catch (caught) {
      if (requestId !== projectRequestId.current || selectedProjectId.current !== id) return;
      handleError(caught);
    } finally {
      if (requestId === projectRequestId.current && selectedProjectId.current === id) {
        setProjectLoadingId((current) => current === id ? null : current);
      }
    }
  }, [handleError, selectedProjectId]);

  useEffect(() => {
    void refreshOverview();
    void refreshVillage();
  }, [refreshOverview, refreshVillage]);
  useEffect(() => {
    if (projectId) void refreshProject(projectId, !projectCache.current.has(projectId));
  }, [projectId, refreshProject]);

  const beginDirectoryLoading = useCallback(() => setDirectoryLoading(true), []);
  const invalidateDirectory = useCallback(() => {
    directoryRequestId.current += 1;
  }, []);
  const clearProject = useCallback(() => {
    projectRequestId.current += 1;
    setDetail(null);
    setProjectLoadingId(null);
  }, []);
  const prepareProject = useCallback((id: string) => {
    projectRequestId.current += 1;
    const cached = projectCache.current.get(id) || null;
    setDetail(cached);
    setProjectLoadingId(cached ? null : id);
  }, []);

  return {
    overview,
    overviewLoading,
    village,
    villageLoading,
    villageError,
    directory,
    directoryLoading,
    directoryError,
    detail,
    projectLoadingId,
    error,
    handleError,
    clearError,
    refreshOverview,
    refreshVillage,
    refreshDirectory,
    refreshProject,
    beginDirectoryLoading,
    invalidateDirectory,
    clearProject,
    prepareProject,
  };
}
