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

Run `/findfiles` in a channel, thread, or DM and enter a fragment such as `q4 report` or `.blend`. The plugin checks attachment names case-insensitively in the latest 100 messages. Choose **Search older messages** to check the next batch, **Copy message links** to copy links for the current batch, or **Open result** on desktop to open a matching message.

Filters use Discord’s search index. The partial search reads channel history a page at a time, continues when you choose to search older messages, and keeps results in memory for the active search.

## Extending the plugin

Add an entry to the `filters` map in `better-search.js` to expose another Discord search array parameter. Each entry specifies its API `field` and can supply `maxLength`, an allowlist of `values`, or a `normalize` function. Reinstall or reload the edited file in Sunbird.

[Sunbird plugin API](https://github.com/sunbird-tools/sunbird/blob/main/crates/runtime/phoenix.d.ts) · [Discord message search parameters](https://docs.discord.com/developers/resources/message#search-guild-messages)
