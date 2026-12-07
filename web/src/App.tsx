import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Actions,
  DockLocation,
  Layout,
  Model,
  TabNode,
  type Action,
  type IJsonModel,
  type IJsonTabNode,
  type ILayoutApi,
  type ITabRenderValues,
} from "flexlayout-react";
import { api, AppSettings, AppState, SessionInfo, WorkspaceSummary } from "./api";
import {
  GLOBAL_LAYOUT_OPTS,
  countRenderableTabs,
  countTerminalTabs,
  reconcileLayout,
  tabJson,
} from "./layoutReconcile";
import TerminalPane from "./TerminalPane";
import AutonomousTab from "./AutonomousTab";
import AutonomousNewDialog, { type LaunchedTab } from "./AutonomousNewDialog";
import SessionListModal from "./SessionListModal";
import NewSessionDialog from "./NewSessionDialog";
import SettingsModal from "./SettingsModal";
import HealthModal from "./HealthModal";
import BroadcastModal from "./BroadcastModal";
import WorkspacesModal from "./WorkspacesModal";
import RestoreModal, { type RestorableSpec } from "./RestoreModal";
import CommandPalette, { type Command } from "./CommandPalette";
import Hero from "./Hero";
import FolderPickerModal from "./FolderPickerModal";
import { updateFavicon } from "./favicon";
import { notify } from "./notifications";
import { focusSession } from "./focusSession";
import { Button, Modal, ToolbarButton } from "./components";

export default function App() {
  const [model, setModel] = useState<Model | null>(null);
  const [settings, setSettings] = useState<AppSettings>({ fontSize: 14, scrollback: 10000 });
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [showSessions, setShowSessions] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showAutonomous, setShowAutonomous] = useState(false);
  const [autonomousDir, setAutonomousDir] = useState(""); // last project used, to pre-fill pre-flight
  const [showSettings, setShowSettings] = useState(false);
  const [showHealth, setShowHealth] = useState(false);
  const [showWorkspaces, setShowWorkspaces] = useState(false);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[] | null>(null);
  const [showBroadcast, setShowBroadcast] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const [liveSessions, setLiveSessions] = useState<SessionInfo[]>([]);
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; tabId: string; sessionId: string } | null>(null);
  const [pickFolderFor, setPickFolderFor] = useState<{ tabId: string; sessionId: string } | null>(null);
  const [lan, setLan] = useState<{ lan: boolean; lanUrls: string[] } | null>(null);
  const [dots, setDots] = useState<Record<string, boolean>>({});
  const lastSeenRef = useRef<Record<string, number>>({});
  const autoTitleRef = useRef<Record<string, string>>({});
  const loadTimeRef = useRef(Date.now());
  const sessionTitlesRef = useRef<Record<string, string>>({});
  const notifiedRef = useRef<Set<string>>(new Set());
  const [confirmClose, setConfirmClose] = useState<{
    tabId: string;
    sessionId: string;
    name: string;
  } | null>(null);
  const [restorable, setRestorable] = useState<RestorableSpec[] | null>(null);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [tabCount, setTabCount] = useState(0);
  const pendingLayoutRef = useRef<unknown | null>(null);
  const layoutRef = useRef<ILayoutApi | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const didLoad = useRef(false);

  // ------------------------------------------------------------------ load
  // Reconcile the saved layout against the sessions the server actually holds:
  // every live session must get a tab, so a refresh can never leave a running
  // session "detached" with no pane — even if the saved layout is empty or
  // stale. Only when there are genuinely no sessions and no tabs do we spawn a
  // fresh default one.
  // Build the model from a (possibly null) saved layout, reconciling against
  // the sessions the server currently holds. No default session is created —
  // an empty model shows the home screen (Hero) instead.
  const buildModel = useCallback(async (layout: unknown | null) => {
    const live = await api<SessionInfo[]>("/api/sessions");
    const { model: m } = reconcileLayout(layout as IJsonModel | null, live);
    setModel(m);
    setTabCount(countRenderableTabs(m));
    api("/api/state", { method: "PUT", body: { layout: m.toJson() } }).catch(() => {});
  }, []);

  useEffect(() => {
    if (didLoad.current) return; // guard React 18 StrictMode double-invoke in dev
    didLoad.current = true;
    (async () => {
      try {
        const state = await api<AppState>("/api/state");
        setSettings(state.settings);
        // If the server was restarted, there are sessions to offer back — ask
        // before respawning anything, and don't render the stale layout yet.
        const specs = await api<RestorableSpec[]>("/api/sessions/restorable").catch(() => []);
        if (specs.length > 0) {
          pendingLayoutRef.current = state.layout ?? null;
          setRestorable(specs);
          return;
        }
        await buildModel(state.layout ?? null);
      } catch (e) {
        setError((e as Error).message);
      }
    })();
  }, [buildModel]);

  const doRestore = useCallback(async () => {
    setRestoreBusy(true);
    try {
      // Respawns the sessions with their original ids, so the saved layout
      // re-attaches to them exactly as it was.
      setError(null);
      const result = await api<{ restored: SessionInfo[]; failed: RestorableSpec[] }>(
        "/api/sessions/restore", { method: "POST" }
      );
      if (result.failed.length) {
        setRestorable(result.failed);
        return;
      }
      setRestorable(null);
      await buildModel(pendingLayoutRef.current);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRestoreBusy(false);
    }
  }, [buildModel]);

  const doStartFresh = useCallback(async () => {
    setRestoreBusy(true);
    try {
      await api("/api/sessions/restore/dismiss", { method: "POST" });
      setRestorable(null);
      await buildModel(restorable?.some((spec) => spec.reason) ? pendingLayoutRef.current : null);
    } catch (e) {
      setError((e as Error).message);
      setRestoreBusy(false);
    }
  }, [buildModel, restorable]);

  // ------------------------------------------------------------------ save
  const persistLayout = useCallback((m: Model, immediate = false) => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    const save = () => {
      saveTimer.current = null;
      api("/api/state", { method: "PUT", body: { layout: m.toJson() }, keepalive: immediate })
        .catch((e) => setError(`Couldn't save the layout: ${(e as Error).message}`));
    };
    if (immediate) save();
    else saveTimer.current = setTimeout(save, 500);
  }, []);

  // ------------------------------------------------------------ tab helpers
  const collectTerminalTabs = useCallback((): TabNode[] => {
    const tabs: TabNode[] = [];
    model?.visitNodes((n) => {
      if (n.getType() === "tab" && (n as TabNode).getComponent() === "terminal") {
        tabs.push(n as TabNode);
      }
    });
    return tabs;
  }, [model]);

  const openSessionIds = new Set(
    collectTerminalTabs().map((t) => (t.getConfig() as { sessionId: string })?.sessionId)
  );

  const addSessionTab = useCallback(
    (s: { id: string; title: string; cwd: string; warning?: string }) => {
      if (s.warning) setError(s.warning);
      if (!model) return;
      const json = tabJson(s);
      const added = layoutRef.current?.addTabToActiveTabSet(json);
      if (!added) {
        let tabsetId: string | undefined;
        model.visitNodes((n) => {
          if (!tabsetId && n.getType() === "tabset") tabsetId = n.getId();
        });
        if (tabsetId) model.doAction(Actions.addTab(json, tabsetId, DockLocation.CENTER, -1, true));
      }
      persistLayout(model);
    },
    [model, persistLayout]
  );

  // Open a session in a specific folder (home-screen tile) — starts claude,
  // matching the New Session dialog's defaults, for a one-click resume.
  const openFolderSession = useCallback(
    async (cwd: string) => {
      try {
        const s = await api<SessionInfo>("/api/sessions", {
          method: "POST",
          body: { cwd, autoClaude: true, skipPermissions: true },
        });
        addSessionTab(s);
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [addSessionTab]
  );

  // Add an Autonomous tab (component:"autonomous") to the active tabset.
  const addAutonomousTab = useCallback(
    (t: LaunchedTab) => {
      if (!model) return;
      const json = {
        type: "tab" as const,
        name: `⚙ ${t.taskName}`,
        component: "autonomous",
        config: { tabId: t.id, taskName: t.taskName },
      };
      const added = layoutRef.current?.addTabToActiveTabSet(json);
      if (!added) {
        let tabsetId: string | undefined;
        model.visitNodes((n) => {
          if (!tabsetId && n.getType() === "tabset") tabsetId = n.getId();
        });
        if (tabsetId) model.doAction(Actions.addTab(json, tabsetId, DockLocation.CENTER, -1, true));
      }
      persistLayout(model);
    },
    [model, persistLayout]
  );

  const openBlankShell = useCallback(async () => {
    try {
      const s = await api<SessionInfo>("/api/sessions", { method: "POST", body: {} });
      addSessionTab(s);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [addSessionTab]);

  // Right-click a tab → browse to a folder: cd the shell there and rename the
  // tab to the folder (the server also updates the tracked cwd + branch).
  const changeTabFolder = useCallback(
    async (tabId: string, sessionId: string, folder: string) => {
      try {
        const info = await api<SessionInfo>(`/api/sessions/${encodeURIComponent(sessionId)}/cd`, {
          method: "POST",
          body: { path: folder },
        });
        if (info.warning) setError(info.warning);
        if (model) {
          const tab = model.getNodeById(tabId) as TabNode | undefined;
          if (!tab) return;
          model.doAction(Actions.updateNodeAttributes(tabId, {
            config: { ...tab.getConfig(), cwd: info.cwd },
          }));
          model.doAction(Actions.renameTab(tabId, info.title));
          // Let the auto-title refresh keep this name (don't treat it as a manual rename).
          autoTitleRef.current[sessionId] = info.title;
          persistLayout(model);
        }
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [model, persistLayout]
  );

  // ------------------------------------------------- close tab confirmation
  const onAction = useCallback(
    (action: Action): Action | undefined => {
      if (action.type === Actions.DELETE_TAB && model) {
        const node = model.getNodeById(action.data.node as string) as TabNode | undefined;
        if (node?.getComponent() === "terminal") {
          setConfirmClose({
            tabId: node.getId(),
            sessionId: (node.getConfig() as { sessionId: string })?.sessionId,
            name: node.getName(),
          });
          return undefined; // veto — we delete it ourselves after the user picks
        }
      }
      return action;
    },
    [model]
  );

  const closeTab = useCallback(
    async (killSession: boolean) => {
      if (!confirmClose || !model) return;
      if (killSession) {
        try {
          await api(`/api/sessions/${encodeURIComponent(confirmClose.sessionId)}`, {
            method: "DELETE",
          });
        } catch (e) {
          setError((e as Error).message);
          return;
        }
      }
      // doAction bypasses onAction, so no confirmation loop.
      model.doAction(Actions.deleteTab(confirmClose.tabId));
      setConfirmClose(null);
      persistLayout(model, true);
    },
    [confirmClose, model, persistLayout]
  );

  // ---------------------------------------------------------------- presets
  const applyPreset = useCallback(
    async (count: 1 | 2 | 4 | 9) => {
      if (!model) return;
      try {
        const tabs: IJsonTabNode[] = [];
        model.visitNodes((n) => {
          if (n.getType() === "tab") {
            const t = n as TabNode;
            const comp = t.getComponent();
            if (comp === "terminal" || comp === "autonomous") {
              tabs.push({
                type: "tab",
                name: t.getName(),
                component: comp,
                config: t.getConfig(),
              });
            }
          }
        });
        while (tabs.length < count) {
          const s = await api<SessionInfo>("/api/sessions", { method: "POST", body: {} });
          tabs.push(tabJson(s));
        }
        const sets: IJsonTabNode[][] = Array.from({ length: count }, () => []);
        tabs.forEach((t, i) => sets[i % count].push(t));
        const tabset = (children: IJsonTabNode[]) => ({
          type: "tabset" as const,
          weight: 50,
          children,
        });
        let layout;
        if (count === 1) {
          layout = { type: "row" as const, children: [tabset(sets[0])] };
        } else if (count === 2) {
          layout = { type: "row" as const, children: [tabset(sets[0]), tabset(sets[1])] };
        } else {
          // Square grids (2×2, 3×3): one inner row per grid row.
          const side = Math.sqrt(count);
          layout = {
            type: "row" as const,
            children: Array.from({ length: side }, (_, r) => ({
              type: "row" as const,
              weight: 100 / side,
              children: sets.slice(r * side, (r + 1) * side).map(tabset),
            })),
          };
        }
        const m = Model.fromJson({ global: GLOBAL_LAYOUT_OPTS, borders: [], layout });
        setModel(m);
        setTabCount(countRenderableTabs(m));
        persistLayout(m);
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [model, persistLayout]
  );

  // ------------------------------------------------------ saved workspaces
  const loadWorkspaces = useCallback(() => {
    api<WorkspaceSummary[]>("/api/workspaces")
      .then(setWorkspaces)
      .catch(() => setWorkspaces([]));
  }, []);
  useEffect(loadWorkspaces, [loadWorkspaces]);

  // Save the panes open now under a name. Returns an error message, or null.
  const saveWorkspace = useCallback(
    async (name: string): Promise<string | null> => {
      if (!model) return "Nothing to save yet.";
      try {
        await api("/api/workspaces", { method: "POST", body: { name, layout: model.toJson() } });
        loadWorkspaces();
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    },
    [model, loadWorkspaces]
  );

  // Start fresh sessions for a saved workspace and switch to its layout. Tabs
  // already open are kept, as extra tabs in the first pane group — the same
  // place a refresh would put them — so nothing running gets hidden.
  const openWorkspace = useCallback(
    async (ws: WorkspaceSummary) => {
      try {
        const r = await api<{ layout: IJsonModel; sessions: SessionInfo[]; warnings: string[] }>(
          `/api/workspaces/${encodeURIComponent(ws.id)}/open`,
          { method: "POST" }
        );
        const m = Model.fromJson({ ...r.layout, global: GLOBAL_LAYOUT_OPTS });
        const shown = new Set<string>();
        let firstTabset: string | undefined;
        m.visitNodes((n) => {
          if (!firstTabset && n.getType() === "tabset") firstTabset = n.getId();
          if (n.getType() === "tab") {
            const sid = ((n as TabNode).getConfig() as { sessionId?: string })?.sessionId;
            if (sid) shown.add(sid);
          }
        });
        const extra: IJsonTabNode[] = [];
        model?.visitNodes((n) => {
          if (n.getType() !== "tab") return;
          const t = n as TabNode;
          const comp = t.getComponent();
          if (comp !== "terminal" && comp !== "autonomous") return;
          const sid = (t.getConfig() as { sessionId?: string })?.sessionId;
          if (sid && shown.has(sid)) return;
          extra.push({ type: "tab", name: t.getName(), component: comp, config: t.getConfig() });
        });
        for (const s of r.sessions) if (!shown.has(s.id)) extra.push(tabJson(s));
        if (firstTabset) {
          for (const t of extra) m.doAction(Actions.addTab(t, firstTabset, DockLocation.CENTER, -1, false));
        }
        setModel(m);
        setTabCount(countRenderableTabs(m));
        persistLayout(m, true);
        setShowWorkspaces(false);
        if (r.warnings.length) setNotice(r.warnings.join(" "));
        setHint(`Opened "${ws.name}"`);
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [model, persistLayout]
  );

  const deleteWorkspace = useCallback(
    async (ws: WorkspaceSummary) => {
      try {
        await api(`/api/workspaces/${encodeURIComponent(ws.id)}`, { method: "DELETE" });
      } catch (e) {
        setError((e as Error).message);
      }
      loadWorkspaces();
    },
    [loadWorkspaces]
  );

  // ------------------------------------------------------------ session list
  const reattach = useCallback(
    (s: SessionInfo) => {
      addSessionTab(s);
      setShowSessions(false);
    },
    [addSessionTab]
  );

  const duplicateFromList = useCallback(
    async (s: SessionInfo) => {
      try {
        const dup = await api<SessionInfo>("/api/sessions", {
          method: "POST",
          body: { cwd: s.cwd },
        });
        addSessionTab(dup);
        setShowSessions(false);
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [addSessionTab]
  );

  const killFromList = useCallback(
    async (s: SessionInfo) => {
      try {
        await api(`/api/sessions/${encodeURIComponent(s.id)}`, { method: "DELETE" });
        if (model) {
          const tab = collectTerminalTabs().find(
            (t) => (t.getConfig() as { sessionId: string })?.sessionId === s.id
          );
          if (tab) {
            model.doAction(Actions.deleteTab(tab.getId()));
            persistLayout(model, true);
          }
        }
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [model, collectTerminalTabs, persistLayout]
  );

  // ------------------------------------- title refresh + activity indicators
  useEffect(() => {
    if (!model) return;
    const tick = async () => {
      let list: SessionInfo[];
      try {
        list = await api<SessionInfo[]>("/api/sessions");
      } catch {
        return; // server briefly down — try again next tick
      }
      setLiveSessions(list);
      const byId = new Map(list.map((s) => [s.id, s]));
      const newDots: Record<string, boolean> = {};
      for (const s of list) sessionTitlesRef.current[s.id] = s.title;
      collectTerminalTabs().forEach((tab) => {
        const sid = (tab.getConfig() as { sessionId: string })?.sessionId;
        const s = sid ? byId.get(sid) : undefined;
        if (!s) return;
        sessionTitlesRef.current[sid] = tab.getName() || s.title;

        if (tab.isVisible() && document.visibilityState === "visible" && document.hasFocus()) {
          // Seen right now — no dot.
          lastSeenRef.current[sid] = Date.now();
        }

        // Keep tab titles in sync with folder + git branch, but never clobber
        // a name the user typed themselves (rename via double-click).
        autoTitleRef.current[sid] ??= tab.getName();
        if (tab.getName() === autoTitleRef.current[sid] && s.title !== tab.getName()) {
          model.doAction(Actions.renameTab(tab.getId(), s.title));
          autoTitleRef.current[sid] = s.title;
        }
      });
      for (const s of list) {
        if (s.lastBellAt > (lastSeenRef.current[s.id] ?? loadTimeRef.current)) {
          newDots[s.id] = true;
        }
      }
      setDots(newDots);
    };
    void tick();
    const t = setInterval(tick, 5000);
    return () => clearInterval(t);
  }, [model, collectTerminalTabs]);

  const onRenderTab = useCallback(
    (tabNode: TabNode, rv: ITabRenderValues) => {
      const sid = (tabNode.getConfig() as { sessionId?: string })?.sessionId;
      if (sid && dots[sid]) {
        rv.leading = (
          <span
            className="inline-block h-2 w-2 rounded-full bg-emerald-400"
            title="New output since you last looked"
          />
        );
      }
      // Git state of the session's folder: uncommitted files, and commits
      // not yet pushed (↑) or not yet pulled (↓).
      const s = sid ? liveSessions.find((x) => x.id === sid) : undefined;
      if (s?.isRepo) {
        const badges: ReactNode[] = [];
        if (s.changes) {
          badges.push(
            <span
              key="changes"
              className="text-amber-400"
              title={`${s.changes} file${s.changes === 1 ? "" : "s"} with uncommitted changes`}
            >
              ●{s.changes}
            </span>
          );
        }
        if (s.ahead) {
          badges.push(
            <span key="ahead" className="text-sky-400" title={`${s.ahead} commit${s.ahead === 1 ? "" : "s"} not pushed yet`}>
              ↑{s.ahead}
            </span>
          );
        }
        if (s.behind) {
          badges.push(
            <span key="behind" className="text-violet-400" title={`${s.behind} commit${s.behind === 1 ? "" : "s"} to pull`}>
              ↓{s.behind}
            </span>
          );
        }
        if (badges.length) {
          rv.buttons.unshift(
            <span key="git" className="ml-1 flex items-center gap-1 font-mono text-[10px]">
              {badges}
            </span>
          );
        }
      }
    },
    [dots, liveSessions]
  );

  // ----------------------------------------- attention routing (title/favicon)
  // Whenever the set of sessions wanting attention changes: reflect the count
  // in the browser tab title and favicon badge, and fire a one-shot desktop
  // notification for each session that has newly started asking for attention.
  useEffect(() => {
    const attentionIds = Object.keys(dots).filter((id) => dots[id]);
    const count = attentionIds.length;

    document.title = count > 0 ? `(${count}) multiclaude` : "multiclaude";
    updateFavicon(count);

    for (const id of attentionIds) {
      if (!notifiedRef.current.has(id)) {
        notifiedRef.current.add(id);
        const name = sessionTitlesRef.current[id] ?? "A session";
        notify("multiclaude", `${name} wants your attention`);
      }
    }
    // Allow a session to notify again next time it goes quiet then rings.
    for (const id of [...notifiedRef.current]) {
      if (!dots[id]) notifiedRef.current.delete(id);
    }
  }, [dots]);

  const attentionIds = new Set(Object.keys(dots).filter((id) => dots[id]));

  // ------------------------------------------------------ keyboard shortcuts
  const selectTab = useCallback(
    (tabId: string) => {
      if (!model) return;
      const node = model.getNodeById(tabId) as TabNode | undefined;
      model.doAction(Actions.selectTab(tabId));
      const parent = node?.getParent();
      if (parent) model.doAction(Actions.setActiveTabset(parent.getId()));
    },
    [model]
  );

  const cycleTab = useCallback(
    (dir: 1 | -1) => {
      if (!model) return;
      const tabs = collectTerminalTabs();
      if (tabs.length < 2) return;
      const active = model.getActiveTabset()?.getSelectedNode() as TabNode | undefined;
      const idx = active ? tabs.findIndex((t) => t.getId() === active.getId()) : -1;
      selectTab(tabs[(idx + dir + tabs.length) % tabs.length].getId());
    },
    [model, collectTerminalTabs, selectTab]
  );

  // Jump to the session that has been waiting for you the longest (rang the
  // bell longest ago and still unseen). Background sessions with no tab get
  // reopened in one. Each press moves on to the next waiting session.
  const jumpToWaiting = useCallback(() => {
    if (!model) return;
    const waiting = liveSessions
      .filter((s) => dots[s.id])
      .sort((a, b) => a.lastBellAt - b.lastBellAt);
    const next = waiting[0];
    if (!next) {
      setHint("No sessions are waiting for you.");
      return;
    }
    const tab = collectTerminalTabs().find(
      (t) => (t.getConfig() as { sessionId?: string })?.sessionId === next.id
    );
    if (tab) selectTab(tab.getId());
    else reattach(next);
    // Count it as seen now, so the next press goes to the next one rather
    // than waiting for the 5-second refresh to clear this dot.
    lastSeenRef.current[next.id] = Date.now();
    setDots((d) => ({ ...d, [next.id]: false }));
    // A pane that was already on screen doesn't get a "became visible"
    // event, so ask it to take keyboard focus directly.
    requestAnimationFrame(() => focusSession(next.id));
    const left = waiting.length - 1;
    setHint(left > 0 ? `${left} more waiting` : null);
  }, [model, liveSessions, dots, collectTerminalTabs, selectTab, reattach]);

  const killAllFromList = useCallback(async () => {
    try {
      const result = await api<{ killedIds: string[]; failed: string[] }>(
        "/api/sessions", { method: "DELETE" }
      );
      if (model) {
        const killed = new Set(result.killedIds);
        for (const tab of collectTerminalTabs()) {
          if (killed.has(tab.getConfig()?.sessionId)) model.doAction(Actions.deleteTab(tab.getId()));
        }
        persistLayout(model, true);
      }
      if (result.failed.length) {
        setError(`Couldn't confirm that ${result.failed.length} of the shells exited. Try again from Sessions.`);
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }, [model, collectTerminalTabs, persistLayout]);

  // Full command list for the Ctrl-K palette: jump to any pane, reattach a
  // background session, or run any action.
  const paletteCommands = useMemo((): Command[] => {
    const cmds: Command[] = [];
    const tabs = collectTerminalTabs();
    const shown = new Set(
      tabs.map((t) => (t.getConfig() as { sessionId?: string })?.sessionId)
    );
    tabs.forEach((t) => {
      const cfg = (t.getConfig() ?? {}) as { sessionId?: string; cwd?: string };
      cmds.push({
        id: `tab:${t.getId()}`,
        title: `Go to ${t.getName()}`,
        subtitle: cfg.cwd,
        group: "Sessions",
        run: () => selectTab(t.getId()),
      });
    });
    liveSessions
      .filter((s) => !shown.has(s.id))
      .forEach((s) => {
        cmds.push({
          id: `bg:${s.id}`,
          title: `Reattach ${s.title}`,
          subtitle: s.cwd,
          group: "Background sessions",
          run: () => reattach(s),
        });
      });
    cmds.push({
      id: "a:next",
      title: "Jump to next waiting session",
      subtitle: "Ctrl+Shift+Space",
      group: "Actions",
      run: jumpToWaiting,
    });
    cmds.push({ id: "a:new", title: "New session…", group: "Actions", run: () => setShowNew(true) });
    cmds.push({ id: "a:ws", title: "Workspaces — save or open…", group: "Actions", run: () => setShowWorkspaces(true) });
    (workspaces ?? []).forEach((w) =>
      cmds.push({
        id: `ws:${w.id}`,
        title: `Open workspace: ${w.name}`,
        subtitle: w.panes.map((p) => p.name).join(" · "),
        group: "Workspaces",
        run: () => void openWorkspace(w),
      })
    );
    cmds.push({ id: "a:bcast", title: "Broadcast to sessions…", group: "Actions", run: () => setShowBroadcast(true) });
    cmds.push({ id: "a:sessions", title: "Sessions list…", group: "Actions", run: () => setShowSessions(true) });
    cmds.push({ id: "a:health", title: "Health", group: "Actions", run: () => setShowHealth(true) });
    cmds.push({ id: "a:settings", title: "Settings", group: "Actions", run: () => setShowSettings(true) });
    cmds.push({ id: "l:1", title: "Layout: Single", group: "Layout", run: () => void applyPreset(1) });
    cmds.push({ id: "l:2", title: "Layout: 2-up", group: "Layout", run: () => void applyPreset(2) });
    cmds.push({ id: "l:4", title: "Layout: 2×2", group: "Layout", run: () => void applyPreset(4) });
    cmds.push({ id: "l:9", title: "Layout: 3×3", group: "Layout", run: () => void applyPreset(9) });
    cmds.push({
      id: "d:killall",
      title: "Kill all sessions",
      group: "Danger",
      danger: true,
      run: () => void killAllFromList(),
    });
    return cmds;
  }, [collectTerminalTabs, liveSessions, selectTab, reattach, applyPreset, killAllFromList, jumpToWaiting, workspaces, openWorkspace]);

  useEffect(() => {
    // Note: some browsers reserve Ctrl+Tab / Ctrl+Shift+T for themselves and
    // never let a page see them — these work where the browser allows it.
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.code === "KeyK") {
        // Intercept before the terminal sees it, and toggle the palette.
        e.preventDefault();
        e.stopPropagation();
        setShowPalette((p) => !p);
      } else if (e.ctrlKey && e.shiftKey && !e.altKey && e.code === "Space") {
        e.preventDefault();
        e.stopPropagation();
        jumpToWaiting();
      } else if (e.ctrlKey && e.shiftKey && e.code === "KeyT") {
        e.preventDefault();
        setShowNew(true);
      } else if (e.ctrlKey && e.code === "Tab") {
        e.preventDefault();
        cycleTab(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [cycleTab, jumpToWaiting]);

  // ---------------------------------------------------------------- factory
  const factory = useCallback(
    (node: TabNode) => {
      if (node.getComponent() === "terminal") {
        const cfg = (node.getConfig() ?? {}) as { sessionId: string };
        return (
          <TerminalPane
            sessionId={cfg.sessionId}
            node={node}
            fontSize={settings.fontSize}
            scrollback={settings.scrollback}
          />
        );
      }
      if (node.getComponent() === "autonomous") {
        const cfg = (node.getConfig() ?? {}) as { tabId: string; taskName?: string };
        return <AutonomousTab tabId={cfg.tabId} taskName={cfg.taskName} node={node} />;
      }
      return null;
    },
    [settings]
  );

  // --------------------------------------------------------- LAN status once
  useEffect(() => {
    api<{ lan: boolean; lanUrls: string[] }>("/api/health")
      .then((h) => setLan({ lan: h.lan, lanUrls: h.lanUrls }))
      .catch(() => {});
  }, []);

  // ------------------------------------------------------------------ toast
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), 8000);
    return () => clearTimeout(t);
  }, [error]);

  useEffect(() => {
    if (!hint) return;
    const t = setTimeout(() => setHint(null), 2500);
    return () => clearTimeout(t);
  }, [hint]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 12000);
    return () => clearTimeout(t);
  }, [notice]);

  if (!model) {
    return (
      <div className="flex h-full items-center justify-center bg-neutral-950 text-neutral-400">
        {restorable ? (
          <RestoreModal
            specs={restorable}
            error={error}
            busy={restoreBusy}
            onRestore={() => void doRestore()}
            onStartFresh={() => void doStartFresh()}
          />
        ) : error ? (
          <span className="text-red-400">{error}</span>
        ) : (
          "Starting…"
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-neutral-950">
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-neutral-800 px-2">
        <span className="mr-2 select-none text-sm font-semibold text-neutral-100">
          multi<span className="text-orange-400">claude</span>
        </span>
        {lan?.lan && (
          <span
            onClick={() => setShowHealth(true)}
            title={
              "This server is exposed to your LAN — anyone who can reach it gets a shell on this PC.\n\nReachable at:\n" +
              (lan.lanUrls.join("\n") || "(your LAN addresses)")
            }
            className="mr-2 flex cursor-pointer items-center gap-1 rounded border border-amber-600/60 bg-amber-950/60 px-2 py-0.5 text-xs font-medium text-amber-300 hover:bg-amber-900/60"
          >
            <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
            LAN exposed
          </span>
        )}
        <button
          onClick={jumpToWaiting}
          title="Jump to the session that has been waiting for you the longest (Ctrl+Shift+Space)"
          className={
            "mr-1 flex items-center gap-1.5 rounded border px-2 py-1 text-xs " +
            (attentionIds.size > 0
              ? "border-emerald-600/70 bg-emerald-950/60 text-emerald-300 hover:bg-emerald-900/60"
              : "border-neutral-700 text-neutral-500 hover:bg-neutral-700 hover:text-white")
          }
        >
          <span
            className={
              "inline-block h-2 w-2 rounded-full " +
              (attentionIds.size > 0 ? "bg-emerald-400" : "bg-neutral-600")
            }
          />
          {attentionIds.size > 0 ? `${attentionIds.size} waiting` : "None waiting"}
        </button>
        <ToolbarButton onClick={() => setShowNew(true)} title="Open a new terminal session">
          ＋ New session
        </ToolbarButton>
        <ToolbarButton
          onClick={() => setShowAutonomous(true)}
          title="Autonomous run — pre-flight & launch (re-opens pre-filled with your last project)"
        >
          ⚙ Autonomous
        </ToolbarButton>
        <ToolbarButton onClick={() => setShowSessions(true)} title="All live sessions">
          Sessions
        </ToolbarButton>
        <ToolbarButton
          onClick={() => setShowWorkspaces(true)}
          title="Save the panes you have open as a named workspace, or reopen a saved one"
        >
          Workspaces
        </ToolbarButton>
        <ToolbarButton
          onClick={() => setShowBroadcast(true)}
          title="Send a command to all sessions, or the ones you pick"
        >
          Broadcast
        </ToolbarButton>
        <div className="mx-2 h-5 w-px bg-neutral-700" />
        <span className="text-xs text-neutral-500">Layout:</span>
        <ToolbarButton onClick={() => void applyPreset(1)} title="Single pane">
          Single
        </ToolbarButton>
        <ToolbarButton onClick={() => void applyPreset(2)} title="Two panes side by side">
          2-up
        </ToolbarButton>
        <ToolbarButton onClick={() => void applyPreset(4)} title="Four panes in a grid">
          2×2
        </ToolbarButton>
        <ToolbarButton onClick={() => void applyPreset(9)} title="Nine panes in a grid">
          3×3
        </ToolbarButton>
        <div className="ml-auto flex items-center gap-1">
          <button
            onClick={() => setShowPalette(true)}
            title="Command palette — jump to a session or run a command"
            className="mr-1 flex items-center gap-1.5 rounded border border-neutral-700 px-2 py-1 text-xs text-neutral-400 hover:bg-neutral-700 hover:text-white"
          >
            <span>Search</span>
            <kbd className="rounded bg-neutral-800 px-1 font-mono text-[10px] text-neutral-400">Ctrl K</kbd>
          </button>
          <ToolbarButton onClick={() => setShowHealth(true)} title="Server and session health">
            Health
          </ToolbarButton>
          <ToolbarButton onClick={() => setShowSettings(true)} title="Font size and scrollback">
            Settings
          </ToolbarButton>
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        <Layout
          ref={layoutRef}
          model={model}
          factory={factory}
          onAction={onAction}
          onRenderTab={onRenderTab}
          onContextMenu={(node, event) => {
            if (node.getType() === "tab" && (node as TabNode).getComponent() === "terminal") {
              event.preventDefault();
              const sid = ((node as TabNode).getConfig() as { sessionId?: string })?.sessionId;
              if (sid) {
                setTabMenu({ x: event.clientX, y: event.clientY, tabId: node.getId(), sessionId: sid });
              }
            }
          }}
          onModelChange={(m, action) => {
            if (action.type === Actions.SELECT_TAB) {
              // Selecting a tab counts as "seen" — clear its dot immediately.
              const node = m.getNodeById(action.data.node as string) as TabNode | undefined;
              const sid = (node?.getConfig() as { sessionId?: string })?.sessionId;
              if (sid) {
                lastSeenRef.current[sid] = Date.now();
                setDots((d) => (d[sid] ? { ...d, [sid]: false } : d));
              }
            }
            setTabCount(countRenderableTabs(m));
            persistLayout(m);
          }}
        />
        {/* Home screen: shown over the (empty) layout whenever nothing's open. */}
        {tabCount === 0 && (
          <div className="absolute inset-0">
            <Hero
              onOpenFolder={(cwd) => void openFolderSession(cwd)}
              onNewSession={() => setShowNew(true)}
              onBlankShell={() => void openBlankShell()}
              workspaces={workspaces ?? []}
              onOpenWorkspace={(w) => void openWorkspace(w)}
            />
          </div>
        )}
      </div>

      {showNew && (
        <NewSessionDialog
          onCreated={addSessionTab}
          onClose={() => setShowNew(false)}
          onWarning={setNotice}
          onAutonomous={() => {
            setShowNew(false);
            setShowAutonomous(true);
          }}
        />
      )}

      {showAutonomous && (
        <AutonomousNewDialog
          onLaunched={addAutonomousTab}
          onDraftPlan={(s) => {
            addSessionTab(s); // a normal terminal tab running primed claude
            setAutonomousDir(s.cwd ?? ""); // remember it so the top-bar button reopens here
            setShowAutonomous(false);
          }}
          initialProjectDir={autonomousDir}
          onClose={() => setShowAutonomous(false)}
        />
      )}

      {showSessions && (
        <SessionListModal
          openSessionIds={openSessionIds}
          attentionIds={attentionIds}
          onReattach={reattach}
          onKill={killFromList}
          onKillAll={killAllFromList}
          onDuplicate={duplicateFromList}
          onClose={() => setShowSessions(false)}
        />
      )}

      {showSettings && (
        <SettingsModal
          settings={settings}
          onClose={() => setShowSettings(false)}
          onSave={(s) => {
            setSettings(s);
            api("/api/state", { method: "PUT", body: { settings: s } }).catch((e) =>
              setError((e as Error).message)
            );
          }}
        />
      )}

      {showHealth && <HealthModal onClose={() => setShowHealth(false)} />}

      {showWorkspaces && (
        <WorkspacesModal
          workspaces={workspaces}
          openPaneCount={collectTerminalTabs().length}
          onSave={saveWorkspace}
          onOpen={(w) => void openWorkspace(w)}
          onDelete={deleteWorkspace}
          onClose={() => setShowWorkspaces(false)}
        />
      )}

      {showBroadcast && (
        <BroadcastModal
          onClose={() => setShowBroadcast(false)}
          attentionIds={attentionIds}
          names={sessionTitlesRef.current}
        />
      )}

      {showPalette && (
        <CommandPalette commands={paletteCommands} onClose={() => setShowPalette(false)} />
      )}

      {/* Right-click tab menu */}
      {tabMenu && (
        <>
          <div className="fixed inset-0 z-40" onMouseDown={() => setTabMenu(null)} />
          <div
            className="fixed z-50 min-w-[180px] overflow-hidden rounded-md border border-neutral-700 bg-neutral-900 py-1 shadow-xl"
            style={{ left: tabMenu.x, top: tabMenu.y }}
          >
            <button
              onClick={() => {
                setPickFolderFor({ tabId: tabMenu.tabId, sessionId: tabMenu.sessionId });
                setTabMenu(null);
              }}
              className="block w-full px-3 py-1.5 text-left text-sm text-neutral-200 hover:bg-neutral-700"
            >
              Browse to folder…
            </button>
          </div>
        </>
      )}

      {pickFolderFor && (
        <FolderPickerModal
          title="Browse to folder — the shell will cd there"
          onClose={() => setPickFolderFor(null)}
          onPick={(folder) => {
            void changeTabFolder(pickFolderFor.tabId, pickFolderFor.sessionId, folder);
            setPickFolderFor(null);
          }}
        />
      )}

      {confirmClose && (
        <Modal title={`Close "${confirmClose.name}"`} onClose={() => setConfirmClose(null)}>
          <p className="mb-4 text-neutral-300">
            Kill the session, or keep it running in the background? Background sessions stay alive
            on the server and can be reattached from the Sessions list.
          </p>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirmClose(null)}>Cancel</Button>
            <Button onClick={() => void closeTab(false)}>Keep running</Button>
            <Button kind="danger" onClick={() => void closeTab(true)}>
              Kill session
            </Button>
          </div>
        </Modal>
      )}

      {hint && (
        <div className="pointer-events-none absolute left-1/2 top-12 z-50 -translate-x-1/2 rounded border border-neutral-700 bg-neutral-900 px-3 py-1.5 text-sm text-neutral-200 shadow-lg">
          {hint}
        </div>
      )}

      {(error || notice) && (
        <div className="absolute bottom-3 right-3 z-50 flex max-w-md flex-col gap-2">
          {notice && (
            <div className="flex items-start justify-between gap-3 rounded border border-amber-700 bg-amber-950 px-4 py-2 text-sm text-amber-200 shadow-lg">
              <span>⚠ {notice}</span>
              <button
                onClick={() => setNotice(null)}
                className="text-amber-300 hover:text-white"
                title="Dismiss"
              >
                ×
              </button>
            </div>
          )}
          {error && (
            <div className="rounded border border-red-800 bg-red-950 px-4 py-2 text-sm text-red-200 shadow-lg">
              {error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
