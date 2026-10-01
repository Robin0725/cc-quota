import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { QuotaDetails, QuotaOrb, relaySectionHeight, type ProviderDescriptorMap } from "./components/QuotaCard";
import { BASE_PANEL_HEIGHT, fetchClaudeWindows, fetchMachineStatus, focusTerminalTab, listenPointerRegion, resizeCompactWidget, setHitRegions, setOrbBox, showOrbMenu, fetchProviderDescriptors, fetchQuotaExtras, fetchSnapshots, listenQuotaExtras, setSubscriptionExpiry, getPreferences, getProviderFocusState, listenDesktopEvents, resizeExpandedWidget, setWidgetExpanded, startDragging, type WidgetPlacement } from "./lib/bridge";
import { machineSectionHeight, mergeMachineStatus, orbBadge } from "./lib/machine";
import { displayableSnapshots, needsFastRefresh } from "./lib/format";
import { copy, normalizeLanguage } from "./lib/i18n";
import { mergeSnapshots } from "./lib/snapshots";
import { focusRefreshCooldownDelay, focusRefreshDelays, focusedKimiRecoveryDelay } from "./lib/active-provider";
import { ClaudeWindowsStrip } from "./components/ClaudeWindowsStrip";
import { OrbBox } from "./components/OrbBox";
import { collectHitRegions } from "./lib/hit-regions";
import { compactWindowSize, focusMessage, orbBoxSize, readOrbSize, readStripSize, readWindowsMode, stripLayout, WINDOWS_POLL_MS, writeOrbSize, writeStripSize, writeWindowsMode, type OrbSize, type StripSize, type WindowsMode } from "./lib/windows";
import type { ClaudeWindowsReport, MachineStatus, ProviderDescriptorDto, ProviderId, ProviderSnapshot, QuotaExtras, WidgetPreferences } from "./types";
import type { CSSProperties } from "react";

// "This Mac" polling: slow while only the badge is visible, faster while the panel is open.
const MACHINE_POLL_COLLAPSED_MS = 10_000;
const MACHINE_POLL_EXPANDED_MS = 3_000;

const DEFAULT_PREFS: WidgetPreferences = { locked: false, alwaysOnTop: true, widgetVisible: false, pinnedProvider: null, autoRotateSeconds: 12, language: "zh-CN" };

/**
 * Registry order is display order. Providers the registry has not described yet (a snapshot that
 * arrives before the descriptors do) sort to the end rather than jumping to the front.
 */
function orderByDescriptors(items: ProviderSnapshot[], descriptors: ProviderDescriptorDto[]): ProviderSnapshot[] {
  const rank = (provider: ProviderId) => {
    const index = descriptors.findIndex((item) => item.id === provider);
    return index === -1 ? descriptors.length : index;
  };
  return [...items].sort((a, b) => rank(a.provider) - rank(b.provider));
}

export default function App() {
  const [snapshots, setSnapshots] = useState<ProviderSnapshot[]>([]);
  const [descriptors, setDescriptors] = useState<ProviderDescriptorDto[]>([]);
  const [preferences, setPreferences] = useState(DEFAULT_PREFS);
  const [activeProvider, setActiveProvider] = useState<ProviderId | null>(null);
  const [focusedProvider, setFocusedProvider] = useState<ProviderId | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [expandedPlacement, setExpandedPlacement] = useState<WidgetPlacement>({ vertical: "below", horizontal: "right" });
  const expansionBusy = useRef(false);
  const [machine, setMachine] = useState<MachineStatus | null>(null);
  const [extras, setExtras] = useState<QuotaExtras | null>(null);
  // The panel height the native window was last sized for; the layout renders with this so the
  // DOM never claims more room than the window has.
  const [appliedPanelHeight, setAppliedPanelHeight] = useState(BASE_PANEL_HEIGHT);
  const activeProviderRef = useRef<ProviderId | null>(null);
  const activeProviderInitialized = useRef(false);
  const activeProviderRefreshTimers = useRef<number[]>([]);
  const lastFocusRefreshAt = useRef(0);
  const focusedKimiRecoveryAttempt = useRef(0);
  const failures = useRef(0);
  const language = normalizeLanguage(preferences.language);
  // `refresh` is stable (empty deps), so it reads the active copy through a ref instead of
  // hardcoding English into the snapshot message.
  const copyRef = useRef(copy[language]);
  copyRef.current = copy[language];

  // Five call sites (mount, interval, focus/visibility, hover, expand) can overlap. Only the most
  // recent request may write state, otherwise a slow earlier response overwrites fresher data and
  // concurrent responses each bump `failures`, corrupting the backoff interval.
  const latestRequest = useRef(0);

  const refresh = useCallback(async (force = false) => {
    const request = ++latestRequest.current;
    try {
      const values = await fetchSnapshots(force);
      if (request !== latestRequest.current) return;
      // Healthy means "someone answered", not "everyone answered": a provider whose short-lived
      // token has lapsed while its CLI is idle (Kimi's lives ~15 minutes) reports a failure on
      // every round as its normal resting state. Counting that as failure pinned the poll at the
      // 30-minute backoff ceiling and disabled the near-reset fast path whenever Kimi was idle.
      failures.current = values.some((item) => item.status === "ok") ? 0 : failures.current + 1;
      setSnapshots((current) => mergeSnapshots(current, values));
    } catch {
      if (request !== latestRequest.current) return;
      failures.current += 1;
      setSnapshots((current) => current.map((item) => ({ ...item, status: "stale", message: copyRef.current.errorUnavailable })));
    }
  }, []);

  useEffect(() => {
    void refresh(true);
    void getPreferences()
      .then((value) => setPreferences({ ...DEFAULT_PREFS, ...value, language: normalizeLanguage(value.language) }))
      .catch(() => undefined);
    // Descriptors are static for the process lifetime, so one fetch is enough.
    void fetchProviderDescriptors().then(setDescriptors).catch(() => undefined);
  }, [refresh]);

  useEffect(() => {
    const status = snapshots.find((item) => item.provider === focusedProvider)?.status ?? null;
    const delay = focusedKimiRecoveryDelay(
      focusedProvider,
      status,
      focusedKimiRecoveryAttempt.current,
    );
    if (delay === null) {
      if (focusedProvider !== "kimicode" || status === "ok" || status === "signed_out") {
        focusedKimiRecoveryAttempt.current = 0;
      }
      return;
    }
    const timer = window.setTimeout(() => {
      focusedKimiRecoveryAttempt.current += 1;
      void refresh(true);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [focusedProvider, refresh, snapshots]);

  useEffect(() => {
    let cancelled = false;
    let pollTimer: number | undefined;
    // The backend decides this from filesystem events, so each call only reads a value it already
    // holds. Start the next poll only after this one finishes: overlapping 750ms requests can
    // otherwise make every slow response look obsolete and starve focus initialization forever.
    const syncActiveProvider = async () => {
      try {
        const focus = await getProviderFocusState();
        const provider = focus.activeProvider;
        if (!cancelled) {
          const previous = activeProviderRef.current;
          const initialized = activeProviderInitialized.current;
          const delays = focusRefreshDelays(
            activeProviderRef.current,
            provider,
            initialized,
          );
          activeProviderInitialized.current = true;
          activeProviderRef.current = provider;
          setFocusedProvider(focus.focusedProvider);
          if (provider) setActiveProvider(provider);
          // Kimi renews its short-lived token when its CLI wakes. Without a forced quota refresh,
          // focus attribution changes immediately but an unavailable cached snapshot leaves the
          // orb showing the previous provider until the ordinary five-minute poll. A short,
          // bounded retry covers the token write landing just after the focus observation.
          if (initialized && previous !== provider) {
            activeProviderRefreshTimers.current.forEach(window.clearTimeout);
            activeProviderRefreshTimers.current = [];
            const scheduleRefresh = (delay: number) => {
              const timer = window.setTimeout(() => {
                activeProviderRefreshTimers.current = activeProviderRefreshTimers.current.filter((id) => id !== timer);
                if (cancelled || activeProviderRef.current !== provider) return;
                const cooldown = focusRefreshCooldownDelay(Date.now(), lastFocusRefreshAt.current);
                if (cooldown > 0) {
                  scheduleRefresh(cooldown);
                  return;
                }
                lastFocusRefreshAt.current = Date.now();
                void refresh(true);
              }, delay);
              activeProviderRefreshTimers.current.push(timer);
            };
            delays.forEach(scheduleRefresh);
          }
        }
      } catch {
        // Keep the last meaningful provider when the detection is unavailable.
      } finally {
        if (!cancelled) pollTimer = window.setTimeout(() => void syncActiveProvider(), 750);
      }
    };
    void syncActiveProvider();
    return () => {
      cancelled = true;
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
      activeProviderRefreshTimers.current.forEach(window.clearTimeout);
      activeProviderRefreshTimers.current = [];
    };
  }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    let cleanup: () => void = () => {};
    void listenDesktopEvents({
      onPreferences: (value) => setPreferences({ ...DEFAULT_PREFS, ...value, language: normalizeLanguage(value.language) }),
      onSnapshots: (value) => {
        // The background loop's pushes count as recoveries too, or a healthy reading arriving by
        // event would leave the poll parked at the backoff ceiling it no longer deserves.
        if (value.some((item) => item.status === "ok")) failures.current = 0;
        setSnapshots((current) => mergeSnapshots(current, value));
      },
    }).then((value) => { if (cancelled) value(); else cleanup = value; }).catch(() => undefined);
    return () => { cancelled = true; cleanup(); };
  }, []);

  // Relays + subscription dates. Rust pushes an event whenever either changes; re-read on expand
  // as a safety net for an event lost while the webview was suspended.
  useEffect(() => {
    let cancelled = false;
    let cleanup: () => void = () => {};
    void listenQuotaExtras(setExtras).then((off) => { if (cancelled) off(); else cleanup = off; }).catch(() => undefined);
    return () => { cancelled = true; cleanup(); };
  }, []);
  useEffect(() => {
    void fetchQuotaExtras().then(setExtras).catch(() => undefined);
  }, [expanded]);
  const saveExpiry = useCallback((id: string, expiresAt: string | null) => {
    void setSubscriptionExpiry(id, expiresAt).then(setExtras).catch(() => undefined);
  }, []);

  const refreshMs = useMemo(() => {
    const backoff = failures.current === 0 ? 5 * 60_000 : Math.min(30 * 60_000, 30_000 * 2 ** (failures.current - 1));
    if (failures.current === 0 && snapshots.some((item) => item.status === "ok" && needsFastRefresh(item))) return 60_000;
    return backoff;
  }, [snapshots]);

  useEffect(() => {
    const id = window.setInterval(() => void refresh(), refreshMs);
    return () => window.clearInterval(id);
  }, [refresh, refreshMs]);

  useEffect(() => {
    const refreshWhenActive = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("focus", refreshWhenActive);
    document.addEventListener("visibilitychange", refreshWhenActive);
    return () => {
      window.removeEventListener("focus", refreshWhenActive);
      document.removeEventListener("visibilitychange", refreshWhenActive);
    };
  }, [refresh]);

  const available = useMemo(() => orderByDescriptors(displayableSnapshots(snapshots), descriptors), [snapshots, descriptors]);

  const current = available.find((item) => item.provider === activeProvider) ?? available[0] ?? null;

  const orderedSnapshots = useMemo(() => orderByDescriptors(snapshots, descriptors), [snapshots, descriptors]);

  const descriptorMap = useMemo<ProviderDescriptorMap>(
    () => Object.fromEntries(descriptors.map((item) => [item.id, item])),
    [descriptors],
  );

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const value = await fetchMachineStatus();
        if (!cancelled) setMachine((current) => mergeMachineStatus(current, value));
      } catch {
        // Keep the last reading; a failed probe must not blank the card or flicker the badge.
      } finally {
        if (!cancelled) timer = window.setTimeout(() => void poll(), expanded ? MACHINE_POLL_EXPANDED_MS : MACHINE_POLL_COLLAPSED_MS);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [expanded]);

  // Claude windows strip: live terminals, polled every 2 s while the widget is on screen.
  const [windowsReport, setWindowsReport] = useState<ClaudeWindowsReport>({ windows: [], machine: { unity: 0, codex: 0 } });
  const claudeWindows = windowsReport.windows;
  const [orbSize, setOrbSize] = useState<OrbSize>(() => readOrbSize());
  const [stripSize, setStripSize] = useState<StripSize>(() => readStripSize());
  const [nowSeconds, setNowSeconds] = useState(() => Math.floor(Date.now() / 1000));
  const [windowsMode, setWindowsMode] = useState<WindowsMode>(() => readWindowsMode());
  const [idleOpen, setIdleOpen] = useState(false);
  const [windowsMessage, setWindowsMessage] = useState<string | null>(null);
  const messageTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!preferences.widgetVisible) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const value = await fetchClaudeWindows();
        if (!cancelled) setWindowsReport(value);
      } catch {
        // Keep the last list; one failed ps must not empty the strip.
      } finally {
        if (!cancelled) {
          setNowSeconds(Math.floor(Date.now() / 1000));
          timer = window.setTimeout(() => void poll(), WINDOWS_POLL_MS);
        }
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [preferences.widgetVisible]);

  const changeWindowsMode = useCallback((mode: WindowsMode) => {
    setWindowsMode(mode);
    writeWindowsMode(mode);
  }, []);

  const activateWindow = useCallback((tty: string) => {
    void focusTerminalTab(tty).then((result) => {
      const message = focusMessage(result, language);
      window.clearTimeout(messageTimer.current);
      setWindowsMessage(message);
      if (message) messageTimer.current = window.setTimeout(() => setWindowsMessage(null), 4_000);
    });
  }, [language]);

  useEffect(() => () => window.clearTimeout(messageTimer.current), []);

  const orbBox = orbBoxSize(orbSize);
  const hasMachineLine = windowsReport.machine.unity > 0 || windowsReport.machine.codex > 0;
  const strip = stripLayout(claudeWindows, windowsMode, idleOpen, hasMachineLine, stripSize);
  const compactSize = compactWindowSize(orbBox, strip);
  useEffect(() => {
    setOrbBox(orbBox);
    void resizeCompactWidget(compactSize.width, compactSize.height).catch(() => undefined);
  }, [orbBox, compactSize.width, compactSize.height]);

  const resizeStrip = useCallback((size: StripSize, commit: boolean) => {
    setStripSize(size);
    if (commit) writeStripSize(size);
  }, []);

  // Right-click on the orb: 小/中/大 (+ reset the list size when it was dragged). The expanded
  // layout was computed for the old size, so an open panel is closed first.
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const toggleRef = useRef<() => void>(() => undefined);
  const openOrbMenu = useCallback(() => {
    const t = copy[language];
    void showOrbMenu({
      current: orbSize,
      labels: { small: t.orbSizeSmall, medium: t.orbSizeMedium, large: t.orbSizeLarge, resetStrip: t.stripResetSize },
      stripResized: stripSize !== null,
      onSize: (size) => {
        if (expandedRef.current) toggleRef.current();
        setOrbSize(size);
        writeOrbSize(size);
      },
      onResetStrip: () => resizeStrip(null, true),
    }).catch(() => undefined);
  }, [language, orbSize, stripSize, resizeStrip]);

  // Report the drawn shapes after every render so clicks on the transparent rest of the window
  // fall through (see src-tauri/src/hit_test.rs). Only changes are sent.
  const lastRegions = useRef("");
  const reportRegions = useCallback(() => {
    const regions = collectHitRegions();
    const key = JSON.stringify(regions);
    if (key === lastRegions.current) return;
    lastRegions.current = key;
    void setHitRegions(regions).catch(() => { lastRegions.current = ""; });
  }, []);
  useLayoutEffect(() => { reportRegions(); });
  useEffect(() => {
    window.addEventListener("resize", reportRegions);
    return () => window.removeEventListener("resize", reportRegions);
  }, [reportRegions]);

  useEffect(() => {
    let cancelled = false;
    let cleanup: () => void = () => {};
    void listenPointerRegion((inside) => {
      document.body.classList.toggle("cc-pointer-outside", !inside);
      if (!inside) window.dispatchEvent(new Event("cc-pointer-outside"));
    }).then((value) => { if (cancelled) value(); else cleanup = value; }).catch(() => undefined);
    return () => { cancelled = true; cleanup(); };
  }, []);

  const panelHeight = BASE_PANEL_HEIGHT + machineSectionHeight(machine) + relaySectionHeight(extras);
  const panelHeightRef = useRef(panelHeight);
  panelHeightRef.current = panelHeight;
  const badge = useMemo(() => orbBadge(machine), [machine]);

  useEffect(() => {
    if (!expanded || panelHeight === appliedPanelHeight) return;
    let cancelled = false;
    void resizeExpandedWidget(panelHeight).then((placement) => {
      if (cancelled || placement === null) return;
      setExpandedPlacement(placement);
      setAppliedPanelHeight(panelHeight);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [expanded, panelHeight, appliedPanelHeight]);

  const toggleExpanded = useCallback(() => {
    if (expansionBusy.current) return;
    const next = !expanded;
    expansionBusy.current = true;
    if (next) void refresh();
    const height = panelHeightRef.current;
    void setWidgetExpanded(next, height)
      .then((placement) => {
        setExpandedPlacement(placement);
        setAppliedPanelHeight(next ? height : BASE_PANEL_HEIGHT);
        setExpanded(next);
      })
      .finally(() => { expansionBusy.current = false; });
  }, [expanded, refresh]);

  toggleRef.current = toggleExpanded;

  useEffect(() => {
    if (preferences.widgetVisible || !expanded) return;
    setExpanded(false);
    void setWidgetExpanded(false);
  }, [expanded, preferences.widgetVisible]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>("[data-cc-focus-target='true']")?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [expanded]);

  if (expanded) {
    return (
      <div
        className={`expanded-widget expanded-widget--${expandedPlacement.vertical} expanded-widget--opens-${expandedPlacement.horizontal}`}
        style={{ "--panel-height": `${appliedPanelHeight}px`, "--orb-box": `${orbBox}px` } as CSSProperties}
      >
        <div className="expanded-widget-trigger">
          <OrbBox size={orbSize}>
            <QuotaOrb
              snapshot={current}
              language={language}
              descriptors={descriptorMap}
              expanded
              badge={badge}
              machine={machine}
              onDrag={() => startDragging()}
              onHover={(value) => { if (value) void refresh(); }}
              onToggleExpanded={toggleExpanded}
              onContextMenu={openOrbMenu}
            />
          </OrbBox>
        </div>
        <div className="expanded-widget-panel">
          <QuotaDetails
            snapshots={orderedSnapshots}
            language={language}
            descriptors={descriptorMap}
            machine={machine}
            extras={extras}
            onSetExpiry={saveExpiry}
            onDrag={() => startDragging()}
            onToggleExpanded={toggleExpanded}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="compact-widget">
      <OrbBox size={orbSize}>
        <QuotaOrb
          snapshot={current}
          language={language}
          descriptors={descriptorMap}
          expanded={false}
          badge={badge}
          machine={machine}
          onDrag={() => startDragging()}
          onHover={(value) => { if (value) void refresh(); }}
          onToggleExpanded={toggleExpanded}
          onContextMenu={openOrbMenu}
        />
      </OrbBox>
      {strip ? <ClaudeWindowsStrip
        windows={claudeWindows}
        machine={windowsReport.machine}
        layout={strip}
        onResize={resizeStrip}
        nowSeconds={nowSeconds}
        language={language}
        mode={windowsMode}
        onModeChange={changeWindowsMode}
        idleOpen={idleOpen}
        onIdleOpenChange={setIdleOpen}
        onActivate={activateWindow}
        onDrag={() => startDragging()}
        message={windowsMessage}
      /> : null}
    </div>
  );
}
