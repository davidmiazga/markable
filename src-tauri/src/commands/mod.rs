//! Tauri command registry.
//!
//! Each submodule exports commands that are registered via
//! the `tauri::generate_handler![]` macro in main.rs.

pub mod agent_access;
pub mod daily_note;
pub mod dialogs;
pub mod file_ops;
pub mod file_recovery;
pub mod files;
pub mod folder_icon;
pub mod io;
pub mod note_composer;
pub mod pdf;
pub mod plugins;
pub mod property_rename;
pub mod settings;
pub mod themes;
pub mod vault;

pub use agent_access::{
    agent_access_start, agent_access_stop, agent_chat_ask, agent_connection_check,
    agent_settings_file, AgentAccessState,
};
pub use daily_note::{check_paths_exist, create_daily_note};
pub use dialogs::{
    open_asset_dialog, open_file_dialog, open_folder_dialog, save_file_dialog, save_html_dialog,
    save_image_dialog, save_pdf_dialog,
};
pub use file_ops::{
    create_directory, create_file, delete_directory, delete_file, move_file, open_external_url,
    rename_file, reveal_in_finder, update_wiki_links,
};
pub use file_recovery::{list_recovered_notes, restore_recovered_note, reveal_recovered_notes};
pub use files::{
    ensure_directory, get_app_data_dir, get_home_dir, list_md_files, list_preset_files,
};
pub use io::{
    get_exif_data, get_image_dimensions, read_file, sidecar_exists, write_binary_file, write_file,
};
pub use note_composer::{compose_merge_notes, compose_split_note};
pub use pdf::render_html_pdf;
pub use plugins::{
    copy_core_plugins, list_core_plugins, list_user_plugins, read_plugin_file,
    read_plugin_settings, write_plugin_settings,
};
pub use property_rename::{merge_vault_property, rename_vault_property};
pub use settings::{get_settings, save_settings, settings_file_existed};
pub use themes::{copy_default_themes, list_themes, read_theme_css};
pub use vault::{
    build_vault_index, create_vault, delete_vault, find_tag_page, get_vault_index,
    list_vault_files, save_vault_index, scan_vault_tags, search_vault_content, switch_vault,
    unwatch_vault, update_vault, validate_vault_paths, watch_vault, WatcherRegistry,
};
