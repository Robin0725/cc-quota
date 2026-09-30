import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";

const root = ReactDOM.createRoot(document.getElementById("root")!);
const render = (content: React.ReactNode) => root.render(<React.StrictMode>{content}</React.StrictMode>);
const designerMode = import.meta.env.DEV && new URLSearchParams(window.location.search).has("designer");
// The right-edge panel is a second native window ("edge") loading the same bundle.
type TauriInternals = { metadata?: { currentWindow?: { label?: string } } };
const windowLabel = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__?.metadata?.currentWindow?.label;

if (designerMode) {
  void import("./components/DesignPlayground").then(({ DesignPlayground }) => render(<DesignPlayground />));
} else if (windowLabel === "edge") {
  document.documentElement.classList.add("edge-window");
  void import("./components/EdgePanel").then(({ EdgePanel }) => render(<EdgePanel />));
} else {
  render(<App />);
}
