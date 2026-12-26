use std::borrow::Cow;

use gpui::{App, AssetSource, SharedString, px, rgb};
use gpui_component::Theme;

pub mod tokens {
    pub const PRIMARY: u32 = 0x2e77df;
    pub const PRIMARY_HOVER: u32 = 0x245fc0;
    pub const PRIMARY_ACTIVE: u32 = 0x1f5fc0;
    pub const PRIMARY_SOFT: u32 = 0xeff6ff;
    pub const PAGE: u32 = 0xf8fafc;
    pub const SURFACE: u32 = 0xffffff;
    pub const TEXT: u32 = 0x0f172a;
    pub const TEXT_SECONDARY: u32 = 0x334155;
    pub const TEXT_MUTED: u32 = 0x64748b;
    pub const BORDER: u32 = 0xe2e8f0;
    pub const BLUE_SOFT: u32 = 0xeff6ff;
    pub const BLUE_TEXT: u32 = 0x2e77df;
    pub const GREEN_SOFT: u32 = 0xecfdf5;
    pub const GREEN_TEXT: u32 = 0x047857;
    pub const AMBER_SOFT: u32 = 0xfffbeb;
    pub const AMBER_TEXT: u32 = 0xb45309;
    pub const ROSE_SOFT: u32 = 0xfff1f2;
    pub const ROSE_TEXT: u32 = 0xbe123c;
    pub const PIN_PRIMARY: u32 = 0xf97316;
    pub const PIN_HOVER: u32 = 0xea580c;
    pub const PIN_ACTIVE: u32 = 0xc2410c;
    pub const FONT_FAMILY: &str = "Be Vietnam Pro";

    pub const NAV_HEIGHT: f32 = 64.0;
    pub const WINDOW_WIDTH: f32 = 1280.0;
    pub const WINDOW_HEIGHT: f32 = 820.0;
    pub const INPUT_HEIGHT: f32 = 56.0;
    pub const CARD_RADIUS: f32 = 28.0;
    pub const CONTROL_RADIUS: f32 = 16.0;
}

pub struct DesktopAssets;

impl AssetSource for DesktopAssets {
    fn load(&self, path: &str) -> gpui::Result<Option<Cow<'static, [u8]>>> {
        let bytes: Option<&'static [u8]> = match path {
            "edp-logo-white.png" => {
                Some(include_bytes!("../../../frontend/public/logowhiteonly.png"))
            }
            "edp-logo-school.png" => Some(include_bytes!("../../../frontend/public/logo.png")),
            _ => None,
        };
        Ok(bytes.map(Cow::Borrowed))
    }

    fn list(&self, _path: &str) -> gpui::Result<Vec<SharedString>> {
        Ok(vec![
            "edp-logo-white.png".into(),
            "edp-logo-school.png".into(),
        ])
    }
}

pub fn install_theme(cx: &mut App) {
    Theme::update(cx, |theme| {
        theme.font_family = tokens::FONT_FAMILY.into();
        theme.font_size = px(14.0);
        theme.radius = px(tokens::CONTROL_RADIUS);
        theme.radius_lg = px(tokens::CARD_RADIUS);
        theme.colors.background = rgb(tokens::SURFACE).into();
        theme.colors.foreground = rgb(tokens::TEXT).into();
        theme.colors.border = rgb(tokens::BORDER).into();
        theme.colors.input = rgb(tokens::BORDER).into();
        theme.colors.primary = rgb(tokens::PRIMARY).into();
        theme.colors.primary_hover = rgb(tokens::PRIMARY_HOVER).into();
        theme.colors.primary_active = rgb(tokens::PRIMARY_ACTIVE).into();
        theme.colors.primary_foreground = rgb(tokens::SURFACE).into();
        theme.colors.button_primary = rgb(tokens::PRIMARY).into();
        theme.colors.button_primary_hover = rgb(tokens::PRIMARY_HOVER).into();
        theme.colors.button_primary_active = rgb(tokens::PRIMARY_ACTIVE).into();
        theme.colors.button_primary_foreground = rgb(tokens::SURFACE).into();
        theme.colors.secondary = rgb(tokens::SURFACE).into();
        theme.colors.secondary_hover = rgb(tokens::PAGE).into();
        theme.colors.secondary_active = rgb(tokens::BORDER).into();
        theme.colors.secondary_foreground = rgb(tokens::TEXT_SECONDARY).into();
        theme.colors.button_secondary = rgb(tokens::SURFACE).into();
        theme.colors.button_secondary_hover = rgb(tokens::PAGE).into();
        theme.colors.button_secondary_active = rgb(tokens::BORDER).into();
        theme.colors.button_secondary_foreground = rgb(tokens::TEXT_SECONDARY).into();
        theme.colors.warning = rgb(tokens::PIN_PRIMARY).into();
        theme.colors.warning_hover = rgb(tokens::PIN_HOVER).into();
        theme.colors.warning_active = rgb(tokens::PIN_ACTIVE).into();
        theme.colors.warning_foreground = rgb(tokens::SURFACE).into();
        theme.colors.button_warning = rgb(tokens::PIN_PRIMARY).into();
        theme.colors.button_warning_hover = rgb(tokens::PIN_HOVER).into();
        theme.colors.button_warning_active = rgb(tokens::PIN_ACTIVE).into();
        theme.colors.button_warning_foreground = rgb(tokens::SURFACE).into();
        theme.colors.muted = rgb(tokens::PAGE).into();
        theme.colors.muted_foreground = rgb(tokens::TEXT_MUTED).into();
        theme.colors.ring = rgb(tokens::PRIMARY).opacity(0.25).into();
        theme.colors.accent = rgb(tokens::PRIMARY_SOFT).into();
        theme.colors.accent_foreground = rgb(tokens::PRIMARY).into();
    });
}
