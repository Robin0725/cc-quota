use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub remaining_percent: f64,
    pub resets_at: Option<String>,
    pub window_seconds: u64,
}

/// A quota bucket that applies to one model rather than the account as a whole.
///
/// Anthropic reports these inside the `limits` array with `kind: "weekly_scoped"`, naming the
/// model only through `scope.model.display_name` (`scope.model.id` is null). The label is
/// therefore taken verbatim from the response instead of being matched against a known list, so a
/// renamed or newly restricted model shows up without a code change.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedWindow {
    pub label: String,
    pub remaining_percent: f64,
    pub resets_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSnapshot {
    pub provider: String,
    pub display_name: String,
    pub plan: Option<String>,
    pub short_window: Option<UsageWindow>,
    pub weekly_window: Option<UsageWindow>,
    #[serde(default)]
    pub scoped_windows: Vec<ScopedWindow>,
    pub reset_credits: Option<u64>,
    pub reset_credit_expires_at: Vec<String>,
    pub updated_at: String,
    pub status: String,
    pub message: Option<String>,
}

impl ProviderSnapshot {
    pub fn failure_for(provider: &str, display_name: &str, status: &str, message: &str) -> Self {
        Self {
            provider: provider.into(),
            display_name: display_name.into(),
            plan: None,
            short_window: None,
            weekly_window: None,
            scoped_windows: Vec::new(),
            reset_credits: None,
            reset_credit_expires_at: Vec::new(),
            updated_at: chrono::Utc::now().to_rfc3339(),
            status: status.into(),
            message: Some(message.into()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetPreferences {
    #[serde(default)]
    pub locked: bool,
    #[serde(default = "default_always_on_top")]
    pub always_on_top: bool,
    #[serde(default)]
    pub widget_visible: bool,
    #[serde(default)]
    pub pinned_provider: Option<String>,
    #[serde(default = "default_auto_rotate_seconds")]
    pub auto_rotate_seconds: u64,
    #[serde(default = "default_language")]
    pub language: String,
    /// Right sidebar: pinned = always shown, above every app window. Owned by the edge panel;
    /// `set_preferences` from the widget keeps whatever is stored.
    #[serde(default)]
    pub edge_pinned: bool,
    /// Right sidebar width in points, clamped to `EDGE_MIN_WIDTH..=EDGE_MAX_WIDTH`.
    #[serde(default = "default_edge_width")]
    pub edge_width: u32,
    /// Sidebar on the screen's left instead of the right (the edge it was last opened from).
    #[serde(default)]
    pub edge_left: bool,
    /// With `edge_pinned`: an ordinary window (other windows may cover it, a click brings it back)
    /// instead of floating above everything (user 10-14: report pages opened behind the pin).
    #[serde(default)]
    pub edge_windowed: bool,
    /// Sidebar text size in percent of the default (page zoom), `EDGE_MIN_FONT..=EDGE_MAX_FONT`.
    #[serde(default = "default_edge_font")]
    pub edge_font: u32,
}

pub const EDGE_MIN_WIDTH: u32 = 220;
pub const EDGE_MAX_WIDTH: u32 = 520;
pub const EDGE_DEFAULT_WIDTH: u32 = 320;
pub const EDGE_MIN_FONT: u32 = 80;
pub const EDGE_MAX_FONT: u32 = 160;

fn default_edge_width() -> u32 {
    EDGE_DEFAULT_WIDTH
}

fn default_edge_font() -> u32 {
    100
}

fn default_always_on_top() -> bool {
    true
}
fn default_language() -> String {
    "zh-CN".into()
}
fn default_auto_rotate_seconds() -> u64 {
    12
}

impl Default for WidgetPreferences {
    fn default() -> Self {
        Self {
            locked: false,
            always_on_top: true,
            widget_visible: false,
            pinned_provider: None,
            auto_rotate_seconds: default_auto_rotate_seconds(),
            language: default_language(),
            edge_pinned: false,
            edge_width: EDGE_DEFAULT_WIDTH,
            edge_left: false,
            edge_windowed: false,
            edge_font: default_edge_font(),
        }
    }
}

impl WidgetPreferences {
    pub fn normalized(mut self) -> Self {
        self.auto_rotate_seconds = self.auto_rotate_seconds.clamp(5, 300);
        self.edge_width = self.edge_width.clamp(EDGE_MIN_WIDTH, EDGE_MAX_WIDTH);
        self.edge_font = self.edge_font.clamp(EDGE_MIN_FONT, EDGE_MAX_FONT);
        // Validated against the registry rather than a literal list, so a newly registered
        // provider becomes pinnable without touching this file.
        if !self
            .pinned_provider
            .as_deref()
            .is_some_and(crate::providers::is_known)
        {
            self.pinned_provider = None;
        }
        if self.language != "en" && self.language != "zh-CN" {
            self.language = default_language();
        }
        self
    }
}

#[cfg(test)]
mod tests {
    use super::WidgetPreferences;

    #[test]
    fn missing_preference_fields_use_safe_defaults() {
        let value: WidgetPreferences = serde_json::from_str(r#"{"widgetVisible":true}"#).unwrap();
        assert!(!value.locked);
        assert!(value.always_on_top);
        assert!(value.widget_visible);
        assert!(value.pinned_provider.is_none());
        assert_eq!(value.auto_rotate_seconds, 12);
        assert_eq!(value.language, "zh-CN");
        assert!(!value.edge_pinned);
        assert_eq!(value.edge_width, 320);
    }

    #[test]
    fn edge_width_is_clamped() {
        let value: WidgetPreferences =
            serde_json::from_str(r#"{"edgeWidth":9000,"edgePinned":true}"#).unwrap();
        let value = value.normalized();
        assert!(value.edge_pinned);
        assert_eq!(value.edge_width, 520);
        let narrow: WidgetPreferences = serde_json::from_str(r#"{"edgeWidth":10}"#).unwrap();
        assert_eq!(narrow.normalized().edge_width, 220);
        let big: WidgetPreferences = serde_json::from_str(r#"{"edgeFont":400}"#).unwrap();
        assert!(!big.edge_windowed);
        assert_eq!(big.normalized().edge_font, 160);
    }
}
