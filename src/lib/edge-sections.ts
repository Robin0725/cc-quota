export type EdgeCollapsibleSection = "quota" | "subs" | "quotaHidden";

const STORAGE_KEYS: Record<EdgeCollapsibleSection, string> = {
  quota: "cc-quota.edge.quota-open",
  subs: "cc-quota.edge.subs-open",
  quotaHidden: "cc-quota.edge.quota-hidden",
};

export function readEdgeSectionOpen(section: EdgeCollapsibleSection): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEYS[section]) === "1";
  } catch {
    return false;
  }
}

export function writeEdgeSectionOpen(section: EdgeCollapsibleSection, open: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEYS[section], open ? "1" : "0");
  } catch {
    // Storage blocked: the choice is simply not remembered.
  }
}
