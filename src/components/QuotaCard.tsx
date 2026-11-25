import { memo, useCallback, useEffect, useRef, useState, type ReactNode, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { clampPercent, hoursUntilReset, preferredWindow, quotaTier, RESET_DOT_COUNT } from "../lib/format";
import { copy, normalizeLanguage } from "../lib/i18n";
import type { CSSProperties } from "react";
import type { Language, MachineStatus, ProviderDescriptorDto, ProviderSnapshot, QuotaExtras, RelaySnapshot } from "../types";
import { dailyQuota, formatBalance, geminiView, shownRelays, useMinuteNow, windowCountdown } from "../lib/countdown";
import { ExpiryPicker, SubscriptionChip } from "./Subscription";
import { dangerHeightPercent, dangerTier, diskDanger, memoryDanger, orbMachineSummary, type OrbBadge } from "../lib/machine";
import { MachineCard } from "./MachineCard";

/** Descriptors keyed by provider id, as handed down from the Rust registry. */
export type ProviderDescriptorMap = Record<string, ProviderDescriptorDto>;

interface Props {
  snapshot: ProviderSnapshot | null;
  onDrag: () => void | Promise<void>;
  onHover: (hovered: boolean) => void;
  onToggleExpanded: () => void;
  expanded?: boolean;
  language?: Language;
  descriptors?: ProviderDescriptorMap;
  /** Small corner badge for the "this Mac" status; `null`/absent hides it. */
  badge?: OrbBadge | null;
  /** Feeds the two rails (left = memory, right = disk); `null`/absent leaves both as empty tracks. */
  machine?: MachineStatus | null;
  /** Right-click (the orb's size menu). */
  onContextMenu?: () => void;
}

interface DetailsProps {
  snapshots: ProviderSnapshot[];
  onDrag: () => void | Promise<void>;
  onToggleExpanded: () => void;
  language?: Language;
  descriptors?: ProviderDescriptorMap;
  /** The "this Mac" card; `undefined` leaves it out entirely, `null` shows it still loading. */
  machine?: MachineStatus | null;
  /** Relays and subscription expiry dates; absent hides the relay card and the 订阅 chips. */
  extras?: QuotaExtras | null;
  /** Save (ISO) or clear (`null`) a manual subscription expiry. */
  onSetExpiry?: (id: string, expiresAt: string | null) => void;
  /** Fixed clock for tests and the playground; otherwise ticks every minute. */
  now?: Date;
}

/**
 * Fixed-height relay card under the provider list (like the "this Mac" card), so the window can
 * be sized before render: see {@link relaySectionHeight}. Change a height here, change it there.
 */
export const RELAY_ROW_HEIGHT = 22;
const RELAY_CARD_CHROME = 8 + 14 + 2; // margin-top + vertical padding + borders

export function relaySectionHeight(extras: QuotaExtras | null | undefined, now: Date = new Date()): number {
  const count = shownRelays(extras?.relays, extras?.expiry, now).length + (extras?.gemini ? 1 : 0);
  return count === 0 ? 0 : RELAY_CARD_CHROME + count * RELAY_ROW_HEIGHT;
}

function RelayCard({ relays, extras, now, language, onEdit, descriptors }: {
  relays: RelaySnapshot[];
  extras: QuotaExtras;
  now: Date;
  language: Language;
  onEdit?: (id: string, title: string) => void;
  descriptors?: ProviderDescriptorMap;
}) {
  const gemini = geminiView(extras.gemini, language);
  return (
    <section className="detail-relays" aria-label={language === "en" ? "Relays" : "中转站"}>
      {relays.map((relay) => {
        const accent = descriptors?.[relay.id.replace(/-relay$/, "")]?.accentHex;
        const daily = dailyQuota(relay.daily, now, language);
        return (
          <div className={`detail-relay${relay.status === "ok" ? "" : " detail-relay--stale"}`} key={relay.id} style={accent ? ({ "--provider-accent": accent } as CSSProperties) : undefined}>
            <i aria-hidden="true" />
            <strong>{relay.displayName}</strong>
            {daily ? (
              <b className={daily.empty ? "is-empty" : undefined} title={`${language === "en" ? "Daily cap" : "每日上限"} ${daily.limit}${daily.reset ? ` · ${daily.reset}` : ""}`}>
                <small>{language === "en" ? "today" : "今日"}</small>{daily.amount}
              </b>
            ) : <b title={relay.message ?? undefined}>{formatBalance(relay.balance)}</b>}
            <SubscriptionChip info={extras.expiry[relay.id]} now={now} language={language} onEdit={onEdit ? () => onEdit(relay.id, relay.displayName) : undefined} />
          </div>
        );
      })}
      {gemini ? (
        <div className={`detail-relay${gemini.stale ? " detail-relay--stale" : ""}`} style={{ "--provider-accent": "#4285f4" } as CSSProperties} title={gemini.title}>
          <i aria-hidden="true" />
          <strong>Gemini</strong>
          <b className={gemini.low ? "is-empty" : undefined}>
            <small>{language === "en" ? "bal." : "余额"}</small>{gemini.balance}
            <em>{language === "en" ? "mo." : "本月"} {gemini.month}</em>
          </b>
        </div>
      ) : null}
    </section>
  );
}

/**
 * The descriptor owns the label; the fallback only covers the window between mount and the
 * registry's first reply, and must never guess a *specific* provider's mark.
 */
function providerAbbreviation(snapshot: ProviderSnapshot, descriptors?: ProviderDescriptorMap): string {
  return descriptors?.[snapshot.provider]?.abbreviation ?? snapshot.displayName.slice(0, 2).toUpperCase();
}

/**
 * Every provider-tinted surface reads `--provider-accent`; nothing inherits a colour it did not
 * declare. Leaving the variable unset falls back to neutral grey in CSS, never to another
 * provider's hue.
 */
function accentStyle(snapshot: ProviderSnapshot, descriptors?: ProviderDescriptorMap): CSSProperties | undefined {
  const accent = descriptors?.[snapshot.provider]?.accentHex;
  return accent ? ({ "--provider-accent": accent } as CSSProperties) : undefined;
}

/** The weekly total is no longer drawn on a rail; it only feeds the hover readout. */
function weeklyEdgePercent(snapshot: ProviderSnapshot): number | null {
  return snapshot.weeklyWindow ? clampPercent(snapshot.weeklyWindow.remainingPercent) : null;
}

/** Reveal the detail panel's rounded edge bottom-up without scaling or deforming either corner. */
function weeklyRevealStyle(percent: number): CSSProperties {
  return { "--weekly-hidden": `${100 - percent}%` } as CSSProperties;
}

/** Orb inner box (80px minus its 1px borders) and corner radius, for placing the tier dot. */
const ORB_INNER = 78;
const ORB_RADIUS = 28;

/**
 * One side of the edge glow. Calm (v < 70) draws nothing at all. From 70 up the side's inner edge
 * gets a soft tier-coloured glow, confined to the outer quarter of the orb and growing with v,
 * plus one small dot at the height the danger scale gives that v.
 */
function OrbGlow({ side, danger }: { side: "left" | "right"; danger: number | null }) {
  if (danger === null || danger < 70) return null;
  const tier = dangerTier(danger);
  const k = Math.min(1, (danger - 70) / 30);
  const y = Math.max(11, ORB_INNER * (1 - dangerHeightPercent(danger) / 100));
  const cornerInset = y < ORB_RADIUS ? ORB_RADIUS - Math.sqrt(ORB_RADIUS ** 2 - (ORB_RADIUS - y) ** 2) : 0;
  const x = 5.2 + cornerInset;
  const pulse = danger >= 98 ? " orb-glow--pulse" : "";
  const data = { "data-side": side === "left" ? "memory" : "disk", "data-danger": Math.round(danger) };
  return (
    <>
      <span className={`orb-glow orb-glow--${side} orb-glow--${tier}${pulse}`} style={{ "--k": k } as CSSProperties} aria-hidden="true" {...data} />
      <i className={`orb-dot orb-dot--${tier}${pulse}`} style={{ top: `${y}px`, [side]: `${x}px` } as CSSProperties} aria-hidden="true" />
    </>
  );
}

function useClickOrDrag(onActivate: () => void, onDrag: () => void | Promise<void>) {
  const pointerStart = useRef<{ x: number; y: number } | null>(null);
  const dragging = useRef(false);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    pointerStart.current = { x: event.screenX, y: event.screenY };
    dragging.current = false;
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (!pointerStart.current || dragging.current || (event.buttons & 1) === 0) return;
    const distance = Math.hypot(event.screenX - pointerStart.current.x, event.screenY - pointerStart.current.y);
    if (distance < 5) return;
    dragging.current = true;
    void onDrag();
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !pointerStart.current) return;
    const shouldActivate = !dragging.current;
    pointerStart.current = null;
    dragging.current = false;
    if (shouldActivate) onActivate();
  };

  const onPointerCancel = () => {
    pointerStart.current = null;
    dragging.current = false;
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onActivate();
  };

  return { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onKeyDown };
}

function useDrag(onDrag: () => void | Promise<void>) {
  const pointerStart = useRef<{ x: number; y: number } | null>(null);
  const dragging = useRef(false);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    pointerStart.current = { x: event.screenX, y: event.screenY };
    dragging.current = false;
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (!pointerStart.current || dragging.current || (event.buttons & 1) === 0) return;
    const distance = Math.hypot(event.screenX - pointerStart.current.x, event.screenY - pointerStart.current.y);
    if (distance < 5) return;
    dragging.current = true;
    void onDrag();
  };

  const reset = () => {
    pointerStart.current = null;
    dragging.current = false;
  };

  return { onPointerDown, onPointerMove, onPointerUp: reset, onPointerCancel: reset };
}

export const QuotaOrb = memo(function QuotaOrb({ snapshot, onDrag, onHover, onToggleExpanded, expanded = false, language = "zh-CN", descriptors, badge = null, machine = null, onContextMenu }: Props) {
  const [idle, setIdle] = useState(false);
  const idleTimer = useRef<number | null>(null);
  const activeLanguage = normalizeLanguage(language);
  const interactions = useClickOrDrag(onToggleExpanded, onDrag);
  const selected = snapshot ? preferredWindow(snapshot) : null;
  const percent = selected ? clampPercent(selected.value.remainingPercent) : null;
  const available = snapshot !== null && selected !== null && percent !== null;
  const weeklyPercent = snapshot ? weeklyEdgePercent(snapshot) : null;
  // Only the 5-hour window gets a countdown, matching `snapshot_time_hours` in the tray renderer:
  // a weekly window would light every dot for days on end and tell the user nothing.
  const resetHours = selected?.kind === "short" ? hoursUntilReset(selected.value) : null;

  const startIdleTimer = useCallback(() => {
    if (idleTimer.current !== null) window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => setIdle(true), 2200);
  }, []);

  useEffect(() => {
    startIdleTimer();
    return () => {
      if (idleTimer.current !== null) window.clearTimeout(idleTimer.current);
    };
  }, [snapshot?.provider, startIdleTimer]);

  // The click-through loop took the mouse away (cursor left every drawn shape). WebKit will not
  // see a mouseleave in that case, so run the leave path from the app-level signal instead.
  useEffect(() => {
    const onOutside = () => startIdleTimer();
    window.addEventListener("cc-pointer-outside", onOutside);
    return () => window.removeEventListener("cc-pointer-outside", onOutside);
  }, [startIdleTimer]);

  const handleMouseEnter = () => {
    if (idleTimer.current !== null) window.clearTimeout(idleTimer.current);
    setIdle(false);
    onHover(true);
  };

  // Without restarting the timer here the orb stays fully opaque forever after the first hover,
  // because the effect above only re-runs when the provider changes.
  const handleMouseLeave = () => {
    startIdleTimer();
    onHover(false);
  };

  const t = copy[activeLanguage];
  const weeklyLabel = activeLanguage === "en" ? "weekly" : "周额度";
  const machineSummary = orbMachineSummary(machine, activeLanguage);
  const machineClause = machineSummary ? `${t.clauseSeparator}${machineSummary}` : "";
  const ariaLabel = available
    ? `${snapshot.displayName} ${t.availableLabel(percent, selected.kind)}${weeklyPercent !== null && selected.kind !== "weekly" ? `${t.clauseSeparator}${weeklyLabel} ${weeklyPercent}%` : ""}${machineClause}${t.clauseSeparator}${t.expandDetails}`
    : `${t.unavailableStatus}${machineClause}${t.clauseSeparator}${t.expandDetails}`;
  const tier = quotaTier(percent);
  const handleContextMenu = onContextMenu
    ? (event: { preventDefault: () => void }) => { event.preventDefault(); onContextMenu(); }
    : undefined;

  return (
    <>
    <main
      className={`quota-orb${snapshot ? "" : " quota-orb--empty"} quota-orb--tier-${tier}${idle ? " quota-orb--idle" : ""}`}
      style={snapshot ? accentStyle(snapshot, descriptors) : undefined}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      {...interactions}
      role="button"
      tabIndex={0}
      aria-label={ariaLabel}
      title={machineSummary || undefined}
      aria-expanded={expanded}
      aria-controls="quota-details-panel"
      // The panel has no collapse button, so the orb stays the focus target in both states: it is
      // what toggles the panel, and Escape is handled globally while expanded.
      data-cc-focus-target="true"
      data-hit-region="true"
      onContextMenu={handleContextMenu}
    >
      <OrbGlow side="left" danger={memoryDanger(machine)} />
      <OrbGlow side="right" danger={diskDanger(machine)} />
      {available ? (
        <section className="orb-metric" role="progressbar" aria-label={ariaLabel} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
          <span className="orb-source">{providerAbbreviation(snapshot, descriptors)}<i aria-hidden="true" />{selected.kind === "weekly" ? "W" : "5H"}</span>
          <span className="orb-value">{percent}<small>%</small></span>
          {resetHours !== null ? (
            <span className={`orb-dots${weeklyPercent !== null ? " orb-dots--with-weekly" : ""}`} aria-hidden="true">
              {Array.from({ length: RESET_DOT_COUNT }, (_, index) => (
                <i key={index} className={index < resetHours ? "is-lit" : undefined} />
              ))}
            </span>
          ) : null}
          {weeklyPercent !== null ? (
            <span className="orb-weekly-readout" aria-hidden="true">{activeLanguage === "en" ? "W" : "周"} {weeklyPercent}%</span>
          ) : null}
        </section>
      ) : (
        <section className="orb-empty" aria-live="polite"><span>CC</span><strong>—</strong></section>
      )}
    </main>
    {/* A sibling of the orb, not a child: the orb clips to its rounded corners, and the badge has
        to sit across that corner. It shares the orb's click/drag handlers, so the part of the
        badge outside the orb's rounded corner behaves exactly like the orb. */}
    {badge ? (
      <span
        className={`orb-badge${badge.alert ? " orb-badge--alert" : ""}`}
        role="status"
        aria-label={t.machineBadge(badge.count, badge.alert)}
        data-hit-region="true"
        onPointerDown={interactions.onPointerDown}
        onPointerMove={interactions.onPointerMove}
        onPointerUp={interactions.onPointerUp}
        onPointerCancel={interactions.onPointerCancel}
        onContextMenu={handleContextMenu}
      >
        {badge.label}
      </span>
    ) : null}
    </>
  );
});

/**
 * The panel's ambient backdrop: one soft glow per provider actually on screen, walked along the
 * same diagonal the hand-tuned blue/orange pair used to sit on. Two providers land exactly where
 * the old hardcoded stops were; one centres the single glow; four spread evenly without crowding.
 *
 * Colours come from the descriptors rather than a fixed pair, so a third provider tints the
 * backdrop instead of leaving it advertising the two that shipped first.
 */
function backdropGlow(snapshots: ProviderSnapshot[], descriptors?: ProviderDescriptorMap): CSSProperties | undefined {
  const accents = snapshots.map((item) => descriptors?.[item.provider]?.accentHex).filter((hex): hex is string => Boolean(hex));
  if (accents.length === 0) return undefined;
  const layers = accents.map((accent, index) => {
    const t = accents.length === 1 ? 0.5 : index / (accents.length - 1);
    const x = 22 + 60 * t;
    const y = 25 + 53 * t;
    const alpha = 25 - 3 * t;
    const spread = 34 + 2 * t;
    return `radial-gradient(circle at ${x}% ${y}%, color-mix(in srgb, ${accent} ${alpha}%, transparent), transparent ${spread}%)`;
  });
  return { backgroundImage: layers.join(", ") };
}

export const QuotaDetails = memo(function QuotaDetails({ snapshots, onDrag, onToggleExpanded, language = "zh-CN", descriptors, machine, extras, onSetExpiry, now: fixedNow }: DetailsProps) {
  const activeLanguage = normalizeLanguage(language);
  const now = useMinuteNow(fixedNow);
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);
  const edit = onSetExpiry ? (id: string, title: string) => setEditing({ id, title }) : undefined;
  const relays = shownRelays(extras?.relays, extras?.expiry, now);
  let picker: ReactNode = null;
  if (editing && extras && onSetExpiry) {
    picker = (
      <ExpiryPicker
        title={editing.title}
        info={extras.expiry[editing.id]}
        now={now}
        language={activeLanguage}
        onPick={(value) => { onSetExpiry(editing.id, value); setEditing(null); }}
        onClose={() => setEditing(null)}
      />
    );
  }
  const dragInteractions = useDrag(onDrag);
  const labels = activeLanguage === "en"
    ? { title: "Quota details", weekly: "Weekly", noWeekly: "No weekly window", loading: "Reading quota" }
    : { title: "额度详情", weekly: "周额度", noWeekly: "未返回周额度", loading: "正在读取额度" };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onToggleExpanded();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onToggleExpanded]);

  return (
    <main
      id="quota-details-panel"
      className="quota-details"
      data-hit-region="true"
      {...dragInteractions}
      aria-label={labels.title}
    >
      <div className="details-glow" style={backdropGlow(snapshots, descriptors)} aria-hidden="true" />
      <header className="details-header">
        <div><span>CC</span><strong>{labels.title}</strong></div>
      </header>
      {/* Scrolling is decided by CSS overflow, not by counting providers here: how tall a card is
          depends on its content, so a count could never be the right trigger. */}
      <div className="details-providers">
        {snapshots.length > 0 ? snapshots.map((snapshot) => {
          const selected = preferredWindow(snapshot);
          const percent = selected ? clampPercent(selected.value.remainingPercent) : null;
          const weekly = snapshot.weeklyWindow;
          const weeklyPercent = weekly ? clampPercent(weekly.remainingPercent) : null;
          // A provider whose only window is the weekly one already has it above, countdown and
          // all. Repeating it below would print the same percentage twice on one card.
          const weeklyBelongsBelow = selected?.kind !== "weekly";
          const weeklyEdgeValue = weeklyEdgePercent(snapshot);
          const isStale = snapshot.status === "stale";
          return (
            <section className="detail-provider" style={accentStyle(snapshot, descriptors)} key={snapshot.provider}>
              {weeklyEdgeValue !== null ? (
                <span
                  className="detail-weekly-edge"
                  role="meter"
                  aria-label={`${snapshot.displayName} ${labels.weekly}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={weeklyEdgeValue}
                >
                  <i style={weeklyRevealStyle(weeklyEdgeValue)} />
                </span>
              ) : null}
              <div className="detail-provider-heading">
                <div><i aria-hidden="true" /><strong>{snapshot.displayName}</strong></div>
                <span className="detail-heading-right">
                  <span>{snapshot.plan ?? copy[activeLanguage].accountFallback}{isStale ? " · STALE" : ""}</span>
                  {extras ? <SubscriptionChip info={extras.expiry[snapshot.provider]} now={now} language={activeLanguage} onEdit={edit ? () => edit(snapshot.provider, snapshot.displayName) : undefined} /> : null}
                </span>
              </div>
              {selected && percent !== null ? (
                <>
                  {/* The countdown sits where the window's name used to, because the time left is
                      what the number is read against: a percentage means one thing with two hours
                      to go and another with five days. Which window it belongs to stays legible
                      from the countdown's own scale — hours for the short window, days for the
                      weekly one. */}
                  <div className="detail-primary">
                    <strong>{percent}<small>%</small></strong>
                    <span>{windowCountdown(selected.kind, selected.value, now, activeLanguage)}</span>
                  </div>
                  <div className={`detail-progress detail-progress--tier-${quotaTier(percent)}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
                    <i style={{ width: `${percent}%` }} />
                  </div>
                  {/* Meta and scoped buckets share a wrapper so the tight three-card layout can fold
                      them onto one line. They stay stacked at one and two providers. The wrapper
                      itself is dropped when both are absent, so its margin cannot pad the card out
                      below a provider that has nothing left to say. */}
                  {weeklyBelongsBelow || (snapshot.scopedWindows ?? []).length > 0 ? (
                  <div className="detail-footer">
                    {weeklyBelongsBelow ? (
                      <div className="detail-meta">
                        {/* The weekly figure carries its own reset instant, which is days away from
                            the short window's and cannot be inferred from it. */}
                        <span>
                          {weekly && weeklyPercent !== null
                            ? `${windowCountdown("weekly", weekly, now, activeLanguage)} · ${weeklyPercent}%`
                            : labels.noWeekly}
                        </span>
                      </div>
                    ) : null}
                    {(snapshot.scopedWindows ?? []).length > 0 ? (
                      <div className="detail-scoped">
                        {(snapshot.scopedWindows ?? []).map((scoped) => (
                          <span key={scoped.label}>
                            {scoped.label}{" "}
                            <span className={`detail-scoped-value detail-scoped-value--${quotaTier(clampPercent(scoped.remainingPercent))}`}>
                              {clampPercent(scoped.remainingPercent)}%
                            </span>
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                  ) : null}
                </>
              ) : (
                <p className="detail-unavailable">{snapshot.message ?? copy[activeLanguage].unavailableStatus}</p>
              )}
            </section>
          );
        }) : <p className="details-loading">{labels.loading}</p>}
      </div>
      {extras && (relays.length > 0 || extras.gemini) ? <RelayCard relays={relays} extras={extras} now={now} language={activeLanguage} onEdit={edit} descriptors={descriptors} /> : null}
      {machine !== undefined ? <MachineCard status={machine} language={activeLanguage} /> : null}
      {picker}
    </main>
  );
});
