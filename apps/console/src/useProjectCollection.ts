import {useCallback, useEffect, useRef, useState, type RefObject} from "react";
import {
  getProjectAgents,
  getProjectBroadcasts,
  getProjectLeases,
  getProjectTasks,
} from "./api";
import type {
  AgentFilter,
  PagedViewProps,
  ResourceFilter,
  TaskFilter,
} from "./console-view-contracts";
import type {
  AgentsPage,
  ConsoleView,
  LeasesPage,
  MessagesPage,
  PageMeta,
  TasksPage,
} from "./types";

interface CollectionPagination {
  key: string;
  cursor: string | null;
  history: Array<string | null>;
}

export interface ProjectCollectionController {
  agentFilter: AgentFilter;
  taskFilter: TaskFilter;
  resourceFilter: ResourceFilter;
  agentsPage: AgentsPage | null;
  tasksPage: TasksPage | null;
  broadcastsPage: MessagesPage | null;
  leasesPage: LeasesPage | null;
  loading: boolean;
  paging: PagedViewProps | null;
  invalidate: () => void;
  refresh: () => void;
  changeAgentFilter: (filter: AgentFilter) => void;
  changeTaskFilter: (filter: TaskFilter) => void;
  changeResourceFilter: (filter: ResourceFilter) => void;
}

export function advanceCollectionPage(
  key: string,
  cursor: string | null,
  history: Array<string | null>,
  nextCursor: string,
): CollectionPagination {
  return {key, cursor: nextCursor, history: [...history, cursor]};
}

export function retreatCollectionPage(
  key: string,
  history: Array<string | null>,
): CollectionPagination | null {
  if (!history.length) return null;
  return {
    key,
    cursor: history[history.length - 1] ?? null,
    history: history.slice(0, -1),
  };
}

function pageForView(
  view: ConsoleView,
  agentsPage: AgentsPage | null,
  tasksPage: TasksPage | null,
  broadcastsPage: MessagesPage | null,
  leasesPage: LeasesPage | null,
): PageMeta | null {
  if (view === "agents") return agentsPage?.page ?? null;
  if (view === "tasks") return tasksPage?.page ?? null;
  if (view === "broadcasts") return broadcastsPage?.page ?? null;
  if (view === "resources") return leasesPage?.page ?? null;
  return null;
}

export function useProjectCollection({
  projectId,
  selectedProjectId,
  view,
  detailProjectId,
  query,
  handleError,
  clearError,
}: {
  projectId: string;
  selectedProjectId: RefObject<string>;
  view: ConsoleView;
  detailProjectId: string | null;
  query: string;
  handleError: (caught: unknown) => void;
  clearError: () => void;
}): ProjectCollectionController {
  const [agentFilter, setAgentFilter] = useState<AgentFilter>("active");
  const [taskFilter, setTaskFilter] = useState<TaskFilter>("all");
  const [resourceFilter, setResourceFilter] = useState<ResourceFilter>("active");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [agentsPage, setAgentsPage] = useState<AgentsPage | null>(null);
  const [tasksPage, setTasksPage] = useState<TasksPage | null>(null);
  const [broadcastsPage, setBroadcastsPage] = useState<MessagesPage | null>(null);
  const [leasesPage, setLeasesPage] = useState<LeasesPage | null>(null);
  const [loadedRequestKey, setLoadedRequestKey] = useState("");
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [viewLoading, setViewLoading] = useState(false);
  const [pagination, setPagination] = useState<CollectionPagination>({
    key: "",
    cursor: null,
    history: [],
  });
  const requestId = useRef(0);
  const currentRequestKey = useRef("");

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const collectionFilter = view === "agents"
    ? agentFilter
    : view === "tasks"
      ? taskFilter
      : view === "resources"
        ? resourceFilter
        : "all";
  const collectionKey = `${projectId}:${view}:${collectionFilter}:${debouncedQuery.toLowerCase()}`;
  const pageCursor = pagination.key === collectionKey ? pagination.cursor : null;
  const pageHistory = pagination.key === collectionKey ? pagination.history : [];
  const viewRequestKey = `${collectionKey}:${pageCursor || "first"}`;
  currentRequestKey.current = viewRequestKey;

  useEffect(() => {
    if (!projectId || view === "overview" || detailProjectId !== projectId) return;
    const nextRequestId = ++requestId.current;
    const expectedKey = viewRequestKey;
    setViewLoading(true);
    setPagination((current) => current.key === collectionKey
      ? current
      : {key: collectionKey, cursor: null, history: []});
    if (view === "agents") setAgentsPage(null);
    if (view === "tasks") setTasksPage(null);
    if (view === "broadcasts") setBroadcastsPage(null);
    if (view === "resources") setLeasesPage(null);

    const requestIsCurrent = (): boolean =>
      nextRequestId === requestId.current &&
      selectedProjectId.current === projectId &&
      currentRequestKey.current === expectedKey;

    async function loadView() {
      try {
        if (view === "agents") {
          const next = await getProjectAgents(projectId, {
            limit: 50,
            cursor: pageCursor,
            filter: agentFilter,
            query: debouncedQuery,
          });
          if (requestIsCurrent()) setAgentsPage(next);
        } else if (view === "tasks") {
          const next = await getProjectTasks(projectId, {
            limit: 50,
            cursor: pageCursor,
            filter: taskFilter,
            query: debouncedQuery,
          });
          if (requestIsCurrent()) setTasksPage(next);
        } else if (view === "broadcasts") {
          const next = await getProjectBroadcasts(projectId, {
            limit: 50,
            cursor: pageCursor,
            query: debouncedQuery,
          });
          if (requestIsCurrent()) setBroadcastsPage(next);
        } else if (view === "resources") {
          const next = await getProjectLeases(projectId, {
            limit: 50,
            cursor: pageCursor,
            filter: resourceFilter,
            query: debouncedQuery,
          });
          if (requestIsCurrent()) setLeasesPage(next);
        }
        if (requestIsCurrent()) clearError();
      } catch (caught) {
        if (requestIsCurrent()) handleError(caught);
      } finally {
        if (requestIsCurrent()) {
          setLoadedRequestKey(expectedKey);
          setViewLoading(false);
        }
      }
    }
    void loadView();
  }, [
    agentFilter,
    collectionKey,
    clearError,
    debouncedQuery,
    detailProjectId,
    handleError,
    pageCursor,
    projectId,
    resourceFilter,
    selectedProjectId,
    taskFilter,
    view,
    refreshVersion,
    viewRequestKey,
  ]);

  const invalidate = useCallback(() => {
    requestId.current += 1;
  }, []);
  const refresh = useCallback(() => {
    setRefreshVersion((current) => current + 1);
  }, []);
  const changeAgentFilter = useCallback((filter: AgentFilter) => {
    requestId.current += 1;
    setAgentFilter(filter);
  }, []);
  const changeTaskFilter = useCallback((filter: TaskFilter) => {
    requestId.current += 1;
    setTaskFilter(filter);
  }, []);
  const changeResourceFilter = useCallback((filter: ResourceFilter) => {
    requestId.current += 1;
    setResourceFilter(filter);
  }, []);

  const currentPage = pageForView(view, agentsPage, tasksPage, broadcastsPage, leasesPage);
  const nextPage = useCallback(() => {
    if (!currentPage?.next_cursor) return;
    requestId.current += 1;
    setPagination(advanceCollectionPage(
      collectionKey,
      pageCursor,
      pageHistory,
      currentPage.next_cursor,
    ));
  }, [collectionKey, currentPage, pageCursor, pageHistory]);
  const previousPage = useCallback(() => {
    const previous = retreatCollectionPage(collectionKey, pageHistory);
    if (!previous) return;
    requestId.current += 1;
    setPagination(previous);
  }, [collectionKey, pageHistory]);
  const paging = currentPage ? {
    page: currentPage,
    pageNumber: pageHistory.length + 1,
    canPrevious: pageHistory.length > 0,
    onPrevious: previousPage,
    onNext: nextPage,
  } : null;

  return {
    agentFilter,
    taskFilter,
    resourceFilter,
    agentsPage,
    tasksPage,
    broadcastsPage,
    leasesPage,
    loading: viewLoading || loadedRequestKey !== viewRequestKey,
    paging,
    invalidate,
    refresh,
    changeAgentFilter,
    changeTaskFilter,
    changeResourceFilter,
  };
}
