# Agent customization

An agent may change three settings for a user. They sit in the `theme` object of `settings.json`. No other setting is on this list.

| Setting | Key | Value |
| --- | --- | --- |
| Active theme | `theme.active` | `default-light`, `default-dark`, `system`, or `custom:<file>.css` for a CSS file in the app's `themes` folder. |
| CSS overrides text | `theme.cssOverrides` | CSS text. Markable adds it after the active theme, so its rules win. Empty text adds nothing. |
| Graph style name | `theme.graphStyle` | A style name. Blank text is saved as the default name, which is the graph's current look. Other names are saved and do not change the graph yet. |

Saving one of these keeps the other two.

## How to change them

With the Agent access plugin on, call `read_settings` and `write_settings` through `scripts/markable-mcp.mjs`. `write_settings` takes `active`, `cssOverrides`, and `graphStyle` and changes only the ones it is given. The open window applies the theme and the CSS overrides right away.

Without the plugin, edit those keys in `settings.json` while Markable is closed. The file is in the app's data folder (`~/Library/Application Support/<bundle id>/` on macOS). A running Markable saves its own copy of the settings over an edit made while it is open.
