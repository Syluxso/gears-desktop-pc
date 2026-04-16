"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

type Health = {
  status: string;
  service: string;
  time: string;
};

type Workspace = {
  id: number;
  name: string;
  path: string;
  is_active: boolean;
  created_at: string;
  last_opened_at?: string;
};

type WatchStatus = {
  running: boolean;
  exit_code: number;
  workspace: string;
  output: string;
  started_pid?: number;
};

type DataViewKey = "log_stream" | "command_log" | "content_items";

type DbPresetQueryResult = {
  preset: string;
  columns: string[];
  rows: string[][];
  row_count: number;
};

const dataViewOptions: Array<{ key: DataViewKey; label: string }> = [
  { key: "log_stream", label: "Logs" },
  { key: "command_log", label: "Commands" },
  { key: "content_items", label: "Docs" },
];

const defaultBackendBaseUrl = "http://127.0.0.1:8088";

export default function Home() {
  const backendBaseUrl = useMemo(
    () => process.env.NEXT_PUBLIC_BACKEND_BASE_URL ?? defaultBackendBaseUrl,
    [],
  );

  const [health, setHealth] = useState<Health | null>(null);
  const [error, setError] = useState<string>("");
  const [lastChecked, setLastChecked] = useState<string>("");
  const [backendPanelOpen, setBackendPanelOpen] = useState<boolean>(false);
  const [workspacePanelOpen, setWorkspacePanelOpen] = useState<boolean>(false);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [currentWorkspace, setCurrentWorkspace] = useState<Workspace | null>(null);
  const [workspacePath, setWorkspacePath] = useState<string>("");
  const [watchStatus, setWatchStatus] = useState<WatchStatus | null>(null);
  const [watchLogs, setWatchLogs] = useState<string[]>([]);
  const [logStreamConnected, setLogStreamConnected] = useState<boolean>(false);
  const [workspaceControlsOpen, setWorkspaceControlsOpen] = useState<boolean>(false);
  const [dataView, setDataView] = useState<DataViewKey>("log_stream");
  const [dbResult, setDbResult] = useState<DbPresetQueryResult | null>(null);
  const [dbLoading, setDbLoading] = useState<boolean>(false);
  const [dbError, setDbError] = useState<string>("");
  const [projectsResult, setProjectsResult] = useState<DbPresetQueryResult | null>(null);
  const [projectsLoading, setProjectsLoading] = useState<boolean>(false);
  const [projectsError, setProjectsError] = useState<string>("");
  const [apiMessage, setApiMessage] = useState<string>("");
  const [working, setWorking] = useState<boolean>(false);

  useEffect(() => {
    let ignore = false;

    const fetchHealth = async () => {
      try {
        const response = await fetch(`${backendBaseUrl}/health`, {
          cache: "no-store",
        });
        if (!response.ok) {
          throw new Error(`health endpoint returned ${response.status}`);
        }

        const data = (await response.json()) as Health;
        if (!ignore) {
          setHealth(data);
          setError("");
          setLastChecked(new Date().toLocaleTimeString());
        }
      } catch (err) {
        if (!ignore) {
          setHealth(null);
          setError(err instanceof Error ? err.message : "Unknown error");
          setLastChecked(new Date().toLocaleTimeString());
        }
      }
    };

    void fetchHealth();
    const timer = window.setInterval(fetchHealth, 2000);

    return () => {
      ignore = true;
      window.clearInterval(timer);
    };
  }, [backendBaseUrl]);

  const refreshWatchStatus = useCallback(async (path?: string) => {
    const target = path ?? currentWorkspace?.path;
    if (!target) {
      setApiMessage("No active workspace selected.");
      return;
    }

    try {
      const url = new URL(`${backendBaseUrl}/api/watch/status`);
      url.searchParams.set("path", target);
      const resp = await fetch(url.toString(), { cache: "no-store" });
      if (!resp.ok) {
        throw new Error(await resp.text());
      }
      const data = (await resp.json()) as WatchStatus;
      setWatchStatus(data);
    } catch (err) {
      setApiMessage(err instanceof Error ? err.message : "Failed to get watch status");
    }
  }, [backendBaseUrl, currentWorkspace?.path]);

  const refreshWorkspaceData = useCallback(async () => {
    try {
      const [listResp, currentResp] = await Promise.all([
        fetch(`${backendBaseUrl}/api/workspaces`, { cache: "no-store" }),
        fetch(`${backendBaseUrl}/api/workspaces/current`, { cache: "no-store" }),
      ]);

      if (!listResp.ok) {
        throw new Error(`workspace list failed (${listResp.status})`);
      }
      if (!currentResp.ok) {
        throw new Error(`current workspace failed (${currentResp.status})`);
      }

      const listData = (await listResp.json()) as Workspace[];
      const currentData = (await currentResp.json()) as { workspace: Workspace | null };
      setWorkspaces(listData);
      setCurrentWorkspace(currentData.workspace ?? null);

      if (currentData.workspace?.path) {
        await refreshWatchStatus(currentData.workspace.path);
      } else {
        setWatchStatus(null);
      }
    } catch (err) {
      setApiMessage(err instanceof Error ? err.message : "Failed to refresh workspaces");
    }
  }, [backendBaseUrl, refreshWatchStatus]);

  useEffect(() => {
    void refreshWorkspaceData();
  }, [refreshWorkspaceData]);

  useEffect(() => {
    const stream = new EventSource(`${backendBaseUrl}/api/logs/watch/stream`);

    stream.onopen = () => {
      setLogStreamConnected(true);
    };

    stream.onerror = () => {
      setLogStreamConnected(false);
    };

    stream.addEventListener("log", (event) => {
      try {
        const payload = JSON.parse(event.data) as {
          message?: string;
          timestamp?: string;
        };
        const line = payload.message?.trim();
        if (!line) {
          return;
        }

        const stampedLine = payload.timestamp
          ? `[${payload.timestamp}] ${line}`
          : line;

        setWatchLogs((prev) => {
          const next = [...prev, stampedLine];
          return next.length > 200 ? next.slice(next.length - 200) : next;
        });
      } catch {
        // Ignore malformed events and keep stream alive.
      }
    });

    return () => {
      stream.close();
      setLogStreamConnected(false);
    };
  }, [backendBaseUrl]);

  const openWorkspace = async () => {
    if (!workspacePath.trim()) {
      return;
    }

    setWorking(true);
    try {
      const resp = await fetch(`${backendBaseUrl}/api/workspaces/open`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: workspacePath.trim() }),
      });

      if (!resp.ok) {
        throw new Error(await resp.text());
      }

      setApiMessage("Workspace opened and set active.");
      setWorkspacePath("");
      await refreshWorkspaceData();
    } catch (err) {
      setApiMessage(err instanceof Error ? err.message : "Failed to open workspace");
    } finally {
      setWorking(false);
    }
  };

  const setActiveWorkspace = async (id: number) => {
    setWorking(true);
    try {
      const resp = await fetch(`${backendBaseUrl}/api/workspaces/use`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });

      if (!resp.ok) {
        throw new Error(await resp.text());
      }

      setApiMessage(`Workspace #${id} is now active.`);
      await refreshWorkspaceData();
    } catch (err) {
      setApiMessage(err instanceof Error ? err.message : "Failed to switch workspace");
    } finally {
      setWorking(false);
    }
  };

  const runWatchAction = async (action: "start" | "stop") => {
    if (!currentWorkspace?.path) {
      setApiMessage("No active workspace selected.");
      return;
    }

    setWorking(true);
    try {
      const resp = await fetch(`${backendBaseUrl}/api/watch/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: currentWorkspace.path }),
      });
      if (!resp.ok) {
        throw new Error(await resp.text());
      }
      const data = (await resp.json()) as WatchStatus;
      setWatchStatus(data);
      setApiMessage("");
      await refreshWatchStatus(currentWorkspace.path);
    } catch (err) {
      setApiMessage(err instanceof Error ? err.message : `Failed to ${action} watch`);
    } finally {
      setWorking(false);
    }
  };

  const runDbPresetQuery = useCallback(async () => {
    if (!currentWorkspace) {
      setDbError("No active workspace selected.");
      return;
    }

    setDbLoading(true);
    setDbError("");
    try {
      const resp = await fetch(`${backendBaseUrl}/api/db/preset-query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preset: dataView, limit: 100 }),
      });

      if (!resp.ok) {
        throw new Error(await resp.text());
      }

      const data = (await resp.json()) as DbPresetQueryResult;
      setDbResult(data);
    } catch (err) {
      setDbResult(null);
      const message = err instanceof Error ? err.message : "Failed to load DB data";
      setDbError(
        message.includes("404")
          ? "DB endpoint not available. Restart Gears Service to load the latest backend."
          : message,
      );
    } finally {
      setDbLoading(false);
    }
  }, [backendBaseUrl, currentWorkspace, dataView]);

  const runProjectsQuery = useCallback(async () => {
    if (!currentWorkspace) {
      setProjectsError("No active workspace selected.");
      return;
    }

    setProjectsLoading(true);
    setProjectsError("");
    try {
      const resp = await fetch(`${backendBaseUrl}/api/db/preset-query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preset: "projects", limit: 100 }),
      });

      if (!resp.ok) {
        throw new Error(await resp.text());
      }

      const data = (await resp.json()) as DbPresetQueryResult;
      setProjectsResult(data);
    } catch (err) {
      setProjectsResult(null);
      const message = err instanceof Error ? err.message : "Failed to load projects data";
      setProjectsError(
        message.includes("404")
          ? "DB endpoint not available. Restart Gears Service to load the latest backend."
          : message,
      );
    } finally {
      setProjectsLoading(false);
    }
  }, [backendBaseUrl, currentWorkspace]);

  useEffect(() => {
    if (dataView === "log_stream") {
      setDbResult(null);
      setDbError("");
      return;
    }

    const activeWorkspaceId = currentWorkspace?.id;
    if (!activeWorkspaceId) {
      setDbResult(null);
      return;
    }
    void runDbPresetQuery();
  }, [currentWorkspace?.id, dataView, runDbPresetQuery]);

  useEffect(() => {
    const activeWorkspaceId = currentWorkspace?.id;
    if (!activeWorkspaceId) {
      setProjectsResult(null);
      return;
    }
    void runProjectsQuery();
  }, [currentWorkspace?.id, runProjectsQuery]);

  const watchUptimeMatch = watchStatus?.output?.match(/Uptime:\s*(.+)/i);
  const watchUptime = watchUptimeMatch?.[1]?.trim();

  const formatDateTimeDisplay = (value: string) => {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) {
      return value;
    }

    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const rawHour = d.getHours();
    const minute = String(d.getMinutes()).padStart(2, "0");
    const hour12 = rawHour % 12 || 12;
    const ampm = rawHour >= 12 ? "pm" : "am";

    return `${yyyy}-${mm}-${dd} ${hour12}:${minute}${ampm}`;
  };

  const formatHeader = (column: string) => {
    if (column === "updated_at") {
      return "Updated";
    }
    if (column === "timestamp") {
      return "Time";
    }
    if (column === "last_activity_at") {
      return "Last Activity";
    }

    return column
      .split("_")
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  };

  const parseArgsDisplay = (value: string) => {
    let normalized = value.trim();
    if (normalized.startsWith("[") && normalized.endsWith("]")) {
      normalized = normalized.slice(1, -1);
    }

    return normalized
      .replace(/["']/g, "")
      .replace(/,\s*/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  };

  const transformTable = (result: DbPresetQueryResult | null) => {
    if (!result) {
      return null;
    }

    const hiddenColumns = new Set<string>();
    if (result.preset === "command_log") {
      hiddenColumns.add("id");
      hiddenColumns.add("exit_code");
    }
    if (result.preset === "content_items") {
      hiddenColumns.add("id");
      hiddenColumns.add("slug");
    }
    if (result.preset === "projects") {
      hiddenColumns.add("id");
      hiddenColumns.add("watch_enabled");
      hiddenColumns.add("path");
    }

    const keepIndexes = result.columns
      .map((col, idx) => ({ col, idx }))
      .filter(({ col }) => !hiddenColumns.has(col));

    const columns = keepIndexes.map(({ col }) => formatHeader(col));
    const rows = result.rows.map((row) =>
      keepIndexes.map(({ col, idx }) => {
        const cell = row[idx] ?? "";
        if (result.preset === "command_log" && col === "args") {
          return parseArgsDisplay(cell);
        }
        if (result.preset === "command_log" && col === "timestamp") {
          return formatDateTimeDisplay(cell);
        }
        if (result.preset === "content_items" && col === "updated_at") {
          return formatDateTimeDisplay(cell);
        }
        if (result.preset === "projects" && col === "last_activity_at") {
          return formatDateTimeDisplay(cell);
        }
        return cell;
      }),
    );

    return { columns, rows };
  };

  const projectsTable = transformTable(projectsResult);
  const dbTable = transformTable(dbResult);

  return (
    <div className="min-h-screen bg-[radial-gradient(circle_at_20%_0%,#e2f7f2_0,#f7f9fc_50%,#f2f4f8_100%)] px-6 py-8 text-slate-900 dark:bg-[radial-gradient(circle_at_20%_0%,#0f172a_0,#020617_55%,#000000_100%)] dark:text-slate-100">
      <main className="mx-auto max-w-5xl space-y-8">
        <section className="flex items-center justify-between">
          <button
            onClick={() => setWorkspacePanelOpen(true)}
            className="inline-flex max-w-[65%] items-center gap-2 rounded-full border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 shadow-sm hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <span className="inline-flex h-2.5 w-2.5 rounded-full bg-sky-500" />
            <span className="truncate">
              {currentWorkspace ? currentWorkspace.name : "No workspace selected"}
            </span>
          </button>

          <button
            onClick={() => setBackendPanelOpen(true)}
            className="inline-flex items-center gap-2 rounded-full border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 shadow-sm hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <span
              className={`inline-flex h-2.5 w-2.5 rounded-full ${
                health ? "bg-emerald-500" : "bg-rose-500"
              }`}
            />
            {health ? "Gears Service online" : "Gears Service offline"}
          </button>
        </section>

        <section>
          <article className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900/80">
            <button
              onClick={() => setWorkspaceControlsOpen((prev) => !prev)}
              className="flex w-full items-center justify-between text-left"
              aria-expanded={workspaceControlsOpen}
            >
              <h2 className="text-lg font-semibold">Workspace Controls</h2>
              <span className="text-sm text-slate-500 dark:text-slate-400">
                {workspaceControlsOpen ? "Hide" : "Show"}
              </span>
            </button>

            {workspaceControlsOpen && (
              <>
                <div className="mt-4 flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 dark:border-slate-700 dark:bg-slate-800/60">
                  <div>
                    <p className="text-sm font-semibold">
                      Watch{currentWorkspace?.name ? ` ${currentWorkspace.name}` : ""}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      {watchStatus?.running
                        ? `Enabled${watchUptime ? `. ${watchUptime}` : ""}`
                        : "Disabled"}
                    </p>
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(watchStatus?.running)}
                    onClick={() => void runWatchAction(watchStatus?.running ? "stop" : "start")}
                    disabled={working || !currentWorkspace}
                    className={`relative inline-flex h-7 w-12 items-center rounded-full border transition ${
                      watchStatus?.running
                        ? "border-emerald-500 bg-emerald-500/90"
                        : "border-slate-300 bg-slate-300 dark:border-slate-600 dark:bg-slate-700"
                    } disabled:cursor-not-allowed disabled:opacity-50`}
                  >
                    <span
                      className={`inline-block h-5 w-5 transform rounded-full bg-white transition ${
                        watchStatus?.running ? "translate-x-6" : "translate-x-1"
                      }`}
                    />
                  </button>
                </div>

                {apiMessage && <p className="mt-3 text-xs text-indigo-700 dark:text-indigo-300">{apiMessage}</p>}

                <div className="mt-5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-base font-semibold">Projects</h3>
                    {projectsLoading && (
                      <span className="text-xs text-slate-500 dark:text-slate-400">Loading...</span>
                    )}
                  </div>

                  {!currentWorkspace && (
                    <p className="mt-3 text-sm text-slate-500 dark:text-slate-400">
                      Select a workspace first.
                    </p>
                  )}

                  {projectsError && (
                    <p className="mt-3 text-xs text-rose-700 dark:text-rose-300">{projectsError}</p>
                  )}

                  {projectsTable && (
                    <div className="mt-4">
                      {projectsTable.rows.length === 0 ? (
                        <div className="rounded-xl border border-slate-200 px-3 py-3 text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">
                          No rows found.
                        </div>
                      ) : (
                        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                          {projectsTable.rows.map((row, idx) => (
                            <article
                              key={`projects-${idx}`}
                              className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-700 dark:bg-slate-800/50"
                            >
                              <div className="space-y-2">
                                {projectsTable.columns.map((col, cellIdx) => {
                                  const cell = row[cellIdx] ?? "";
                                  return (
                                    <div key={`projects-${idx}-${cellIdx}`} className="grid grid-cols-[110px_minmax(0,1fr)] gap-2">
                                      <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">{col}</p>
                                      <p className="truncate text-sm text-slate-700 dark:text-slate-200" title={cell}>
                                        {cell || "-"}
                                      </p>
                                    </div>
                                  );
                                })}
                              </div>
                            </article>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </article>
        </section>

        {workspacePanelOpen && (
          <div
            className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/55 px-4 backdrop-blur-sm dark:bg-black/70"
            onClick={() => setWorkspacePanelOpen(false)}
          >
            <div
              className="w-full max-w-2xl rounded-3xl border border-slate-200 bg-white p-6 shadow-[0_24px_70px_rgba(15,23,42,0.28)] dark:border-slate-700 dark:bg-slate-900"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-4 border-b border-slate-200 pb-4 dark:border-slate-700">
                <h2 className="text-xl font-semibold">Workspaces</h2>
                <button
                  onClick={() => setWorkspacePanelOpen(false)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  Close
                </button>
              </div>

              <div className="mt-4 flex gap-2">
                <input
                  value={workspacePath}
                  onChange={(e) => setWorkspacePath(e.target.value)}
                  placeholder="C:/path/to/gears-workspace"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
                <button
                  onClick={openWorkspace}
                  disabled={working || !workspacePath.trim()}
                  className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
                >
                  Add
                </button>
              </div>

              {workspaces.length === 0 ? (
                <p className="mt-4 text-sm text-slate-500 dark:text-slate-400">No workspaces registered yet.</p>
              ) : (
                <div className="mt-4 space-y-3">
                  {workspaces.map((ws) => (
                    <div
                      key={ws.id}
                      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-xl border border-slate-200 p-3 dark:border-slate-700 dark:bg-slate-800/60"
                    >
                      <div>
                        <p className="text-sm font-semibold">{ws.name} #{ws.id}</p>
                        <p className="text-xs text-slate-600 dark:text-slate-400">{ws.path}</p>
                      </div>
                      <div className="justify-self-start md:justify-self-end">
                        {ws.is_active ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300">
                            <span className="inline-flex h-2 w-2 rounded-full bg-emerald-500" />
                            Current
                          </span>
                        ) : (
                          <button
                            onClick={() => setActiveWorkspace(ws.id)}
                            disabled={working}
                            className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium text-slate-700 disabled:opacity-50 dark:border-slate-700 dark:text-slate-200"
                          >
                            Use
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {backendPanelOpen && (
          <div
            className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/55 px-4 backdrop-blur-sm dark:bg-black/70"
            onClick={() => setBackendPanelOpen(false)}
          >
            <div
              className="w-full max-w-xl rounded-3xl border border-teal-100 bg-[linear-gradient(160deg,#ffffff_0%,#f6fffc_100%)] p-6 shadow-[0_24px_70px_rgba(15,23,42,0.28)] dark:border-slate-700 dark:bg-[linear-gradient(160deg,#0f172a_0%,#020617_100%)]"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-4 border-b border-slate-200/80 pb-4 dark:border-slate-700">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-[0.2em] text-teal-700 dark:text-teal-300">
                    System
                  </p>
                  <h2 className="mt-1 text-xl font-semibold text-slate-900 dark:text-slate-100">Gears Service Status</h2>
                </div>
                <button
                  onClick={() => setBackendPanelOpen(false)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  Close
                </button>
              </div>

              <div className="mt-4 flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white/80 px-4 py-3 dark:border-slate-700 dark:bg-slate-900/70">
                <p className="text-xs text-slate-500 dark:text-slate-400">{backendBaseUrl}/health</p>
                <span
                  className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-semibold ${
                    health
                      ? "bg-emerald-100 text-emerald-800 dark:bg-slate-800 dark:text-emerald-300"
                      : "bg-rose-100 text-rose-800 dark:bg-slate-800 dark:text-rose-300"
                  }`}
                >
                  <span
                    className={`inline-flex h-2 w-2 rounded-full ${
                      health ? "bg-emerald-600" : "bg-rose-600"
                    }`}
                  />
                  {health ? "Online" : "Offline"}
                </span>
              </div>

              <div className="mt-4 rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900/70">
                {health ? (
                  <div className="space-y-3 text-sm">
                    <p className="flex items-center justify-between gap-3 border-b border-slate-100 pb-2 dark:border-slate-700">
                      <span className="font-medium text-slate-500 dark:text-slate-400">Service</span>
                      <span className="font-semibold text-slate-800 dark:text-slate-100">{health.service}</span>
                    </p>
                    <p className="flex items-center justify-between gap-3 border-b border-slate-100 pb-2 dark:border-slate-700">
                      <span className="font-medium text-slate-500 dark:text-slate-400">UTC Time</span>
                      <span className="font-semibold text-slate-800 dark:text-slate-100">{health.time}</span>
                    </p>
                    <p className="flex items-center justify-between gap-3">
                      <span className="font-medium text-slate-500 dark:text-slate-400">Last checked</span>
                      <span className="font-semibold text-slate-800 dark:text-slate-100">{lastChecked || "not yet"}</span>
                    </p>
                  </div>
                ) : (
                  <p className="text-sm text-rose-700">
                    Unable to reach Gears Service{error ? `: ${error}` : ""}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}

        <section className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900/80">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-slate-300 bg-white p-1 dark:border-slate-700 dark:bg-slate-950">
              {dataViewOptions.map((option) => (
                <button
                  key={option.key}
                  onClick={() => setDataView(option.key)}
                  disabled={dbLoading || (option.key !== "log_stream" && !currentWorkspace)}
                  className={`rounded-md px-3 py-1.5 text-sm transition disabled:opacity-50 ${
                    dataView === option.key
                      ? "bg-sky-700 text-white"
                      : "text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          {!currentWorkspace && dataView !== "log_stream" && (
            <p className="mt-3 text-sm text-slate-500 dark:text-slate-400">
              Select a workspace first.
            </p>
          )}

          {dbError && (
            <p className="mt-3 text-xs text-rose-700 dark:text-rose-300">{dbError}</p>
          )}

          {dataView === "log_stream" && (
            <div className="mt-4">
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span
                    className={`inline-flex h-2.5 w-2.5 rounded-full ${
                      logStreamConnected ? "bg-emerald-500" : "bg-rose-500"
                    }`}
                  />
                  <span className="text-xs text-slate-600 dark:text-slate-400">
                    {logStreamConnected ? "connected" : "disconnected"}
                  </span>
                </div>
                <button
                  onClick={() => setWatchLogs([])}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-200"
                >
                  Clear
                </button>
              </div>

              <div className="h-72 overflow-auto rounded-xl border border-slate-300 bg-[linear-gradient(180deg,#f8fafc_0%,#eef2ff_100%)] p-3 font-mono text-xs text-slate-800 dark:border-slate-700 dark:bg-[linear-gradient(180deg,#0b1220_0%,#111827_100%)] dark:text-slate-200">
                {watchLogs.length === 0 ? (
                  <p className="text-slate-500 dark:text-slate-400">
                    Waiting for log events. Start watch and modify files to generate entries.
                  </p>
                ) : (
                  <div className="space-y-1">
                    {watchLogs.map((line, idx) => (
                      <p key={`${idx}-${line}`} className="text-slate-700 dark:text-slate-200">
                        {line}
                      </p>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {dataView !== "log_stream" && dbTable && (
            <div className="mt-4 overflow-auto rounded-xl border border-slate-200 dark:border-slate-700">
              <table className="min-w-full divide-y divide-slate-200 text-sm dark:divide-slate-700">
                <thead className="bg-slate-100 dark:bg-slate-800">
                  <tr>
                    {dbTable.columns.map((col) => (
                      <th
                        key={col}
                        className="px-3 py-2 text-left font-semibold text-slate-700 dark:text-slate-200"
                      >
                        {col}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {dbTable.rows.length === 0 ? (
                    <tr>
                      <td
                        colSpan={dbTable.columns.length || 1}
                        className="px-3 py-3 text-slate-500 dark:text-slate-400"
                      >
                        No rows found.
                      </td>
                    </tr>
                  ) : (
                    dbTable.rows.map((row, idx) => (
                      <tr key={`${dbResult?.preset ?? "data"}-${idx}`}>
                        {row.map((cell, cellIdx) => (
                          <td
                            key={`${dbResult?.preset ?? "data"}-${idx}-${cellIdx}`}
                            className="max-w-xs truncate px-3 py-2 text-slate-700 dark:text-slate-200"
                            title={cell}
                          >
                            {cell}
                          </td>
                        ))}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
