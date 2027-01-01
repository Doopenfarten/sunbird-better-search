# Better Search for Sunbird

Install `better-search.js` from **Settings → Sunbird → Plugins → + File** on desktop. On mobile, use the HTTPS URL of the JavaScript file in Sunbird’s plugin installer. The plugin needs Sunbird’s `discord` permission for its search-request hooks and the message history it reads for `/findfiles`.

## Search bar filters

Use these in Phoenix’s regular search box, on their own or with native filters and message text. Put the value directly after the colon and quote names that contain spaces.

| Example | Finds messages with |
| --- | --- |
| `file:report.pdf` | An attachment with the given full filename. `filename:` also works. |
| `file:"Q4 Report.pdf"` | An attachment whose name contains spaces. |
| `ext:pdf` | Attachments with a given extension. `ext:.pdf` works too. |
| `domain:github.com` | Links from a specific hostname. |
| `provider:Tenor` | Embeds from a specific provider. Provider names are case-sensitive. |
| `embed-type:article` | Embeds of type `article`, `gif`, `image`, `sound`, or `video`. |
| `author-kind:-bot` | Messages that exclude bots. Also accepts `user`, `bot`, and `webhook`, with an optional leading `-`. |

For example, `budget ext:pdf after:2026-01-01` finds messages containing `budget` with PDF attachments. `file:report.pdf file:notes.txt` sends both names in the same Discord search filter. Use the Messages tab for the widest set of results. Discord’s other result tabs apply their own filters too.

## Partial filenames

Run `/findfiles` from any chat and enter a filename fragment such as `oxide-src` or `Cargo.toml`. It checks your DMs and group DMs case-insensitively, automatically moves through older history, and checks attachments in forwarded messages. Use `/findfileshere` to search only the current channel, thread, or DM.

The search reads the history Discord makes available for open conversations and checks Discord’s cross-DM index for matches in closed conversations. Closed-DM coverage depends on what Discord has indexed. Searches run one request at a time and may take a while for large histories. Use `/stopfindfiles` or **Stop** in the desktop progress panel to see results found so far.

Results show the conversation, sender, and date when available. Choose **Copy message links** for the current results page or **Open result** on desktop to open a matching message. Attachment contents are never downloaded. Results stay in memory while the search and results sheet are open.

## Extending the plugin

Add an entry to the `filters` map in `better-search.js` to expose another Discord search array parameter. Each entry specifies its API `field` and can supply `maxLength`, an allowlist of `values`, or a `normalize` function. Reinstall or reload the edited file in Sunbird.

[Sunbird plugin API](https://github.com/sunbird-tools/sunbird/blob/main/crates/runtime/phoenix.d.ts) · [Discord message search parameters](https://docs.discord.com/developers/resources/message#search-guild-messages) · [Discord cross-DM search](https://docs.discord.food/resources/message#search-user-messages-by-tab)
