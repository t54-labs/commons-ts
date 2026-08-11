import {useCallback, useEffect, useRef, useState, type RefObject} from "react";
import {getAgentDetail} from "./api";
import type {ActivityEvent, Agent, AgentDetail} from "./types";

export interface AgentDetailsController {
  selectedAgent: Agent | null;
  detail: AgentDetail | null;
  loading: boolean;
  open: (agent: Agent) => void;
  openById: (agentId: string, knownAgents: readonly Agent[]) => void;
  close: () => void;
  loadMore: () => void;
  refresh: () => void;
  refreshForActivity: (event: ActivityEvent) => void;
}

export function useAgentDetails({
  selectedProjectId,
  handleError,
}: {
  selectedProjectId: RefObject<string>;
  handleError: (caught: unknown) => void;
}): AgentDetailsController {
  const [selectedAgent, setSelectedAgent] = useState<Agent | null>(null);
  const [detail, setDetail] = useState<AgentDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const requestId = useRef(0);
  const selectedAgentRef = useRef<Agent | null>(null);

  const load = useCallback(async (
    agent: Agent,
    cursor: string | null = null,
    append = false,
  ) => {
    const projectId = selectedProjectId.current;
    const nextRequestId = ++requestId.current;
    setLoading(true);
    try {
      const next = await getAgentDetail(projectId, agent.agent_id, {limit: 20, cursor});
      if (
        nextRequestId !== requestId.current ||
        selectedProjectId.current !== projectId ||
        selectedAgentRef.current?.agent_id !== agent.agent_id
      ) return;
      setSelectedAgent(next.agent);
      selectedAgentRef.current = next.agent;
      setDetail((current) => append && current ? {
        ...next,
        direct_messages: {
          items: [...current.direct_messages.items, ...next.direct_messages.items],
          page: next.direct_messages.page,
        },
      } : next);
    } catch (caught) {
      if (nextRequestId === requestId.current) handleError(caught);
    } finally {
      if (nextRequestId === requestId.current) setLoading(false);
    }
  }, [handleError, selectedProjectId]);

  useEffect(() => {
    if (refreshVersion > 0 && selectedAgentRef.current) {
      void load(selectedAgentRef.current);
    }
  }, [load, refreshVersion]);

  const open = useCallback((agent: Agent) => {
    selectedAgentRef.current = agent;
    setSelectedAgent(agent);
    setDetail(null);
    void load(agent);
  }, [load]);

  const openById = useCallback((agentId: string, knownAgents: readonly Agent[]) => {
    if (!agentId) return;
    const known = knownAgents.find((agent) => agent.agent_id === agentId);
    if (known) {
      open(known);
      return;
    }
    const projectId = selectedProjectId.current;
    const nextRequestId = ++requestId.current;
    setLoading(true);
    void getAgentDetail(projectId, agentId, {limit: 20}).then((next) => {
      if (nextRequestId !== requestId.current || selectedProjectId.current !== projectId) return;
      selectedAgentRef.current = next.agent;
      setSelectedAgent(next.agent);
      setDetail(next);
    }).catch((caught: unknown) => {
      if (nextRequestId === requestId.current) handleError(caught);
    }).finally(() => {
      if (nextRequestId === requestId.current) setLoading(false);
    });
  }, [handleError, open, selectedProjectId]);

  const close = useCallback(() => {
    requestId.current += 1;
    selectedAgentRef.current = null;
    setSelectedAgent(null);
    setDetail(null);
    setLoading(false);
  }, []);

  const loadMore = useCallback(() => {
    const cursor = detail?.direct_messages.page.next_cursor;
    if (selectedAgentRef.current && cursor) void load(selectedAgentRef.current, cursor, true);
  }, [detail?.direct_messages.page.next_cursor, load]);

  const refresh = useCallback(() => {
    if (selectedAgentRef.current) setRefreshVersion((current) => current + 1);
  }, []);

  const refreshForActivity = useCallback((event: ActivityEvent) => {
    const recipient = String(event.payload.recipient_agent_id || "");
    if (
      selectedAgentRef.current &&
      [event.actor_agent_id, recipient].includes(selectedAgentRef.current.agent_id)
    ) {
      setRefreshVersion((current) => current + 1);
    }
  }, []);

  return {
    selectedAgent,
    detail,
    loading,
    open,
    openById,
    close,
    loadMore,
    refresh,
    refreshForActivity,
  };
}
