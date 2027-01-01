// @description Adds Discord search filters and searches DM history for partial filenames with /findfiles.
// @version 1.1.0
// @permissions discord

(() => {
  const filename = { field: "attachment_filename", maxLength: 1024 };
  const filters = new Map([
    ["file", filename],
    ["filename", filename],
    ["ext", {
      field: "attachment_extension",
      normalize(value) {
        const extension = value.replace(/^\./, "").toLowerCase();
        return /^[a-z0-9][a-z0-9_+-]*$/.test(extension) ? extension : undefined;
      },
    }],
    ["domain", {
      field: "link_hostname",
      normalize(value) {
        return /^[a-z0-9.-]+$/i.test(value) ? value.toLowerCase() : undefined;
      },
    }],
    ["provider", { field: "embed_provider" }],
    ["embed-type", { field: "embed_type", values: ["image", "video", "gif", "sound", "article"] }],
    ["author-kind", { field: "author_type", values: ["user", "bot", "webhook", "-user", "-bot", "-webhook"] }],
  ]);

  const searchPath = /^\/(?:(?:guilds|channels)\/\d+|users\/@me)\/messages\/search$/;
  const queryFields = new Set(["content", "contents", ...Array.from(filters.values(), filter => filter.field)]);
  // Keep quoted phrases together so a literal like "the file:report.pdf example" stays text.
  const searchToken = /(?:[^\s"\\]|\\(?:[\s\S]|$)|"(?:[^"\\]|\\[\s\S])*(?:"|$))+/g;
  const filterToken = /^([a-z-]+):(?:"((?:[^"\\]|\\[\s\S])*)"|([^\s"]+))$/i;

  function extractFilters(text, additions) {
    let changed = false;
    const remaining = (text.match(searchToken) || []).filter(token => {
      const match = filterToken.exec(token);
      const filter = match && filters.get(match[1].toLowerCase());
      if (!filter) return true;

      let value = match[3] ?? match[2].replace(/\\(["\\])/g, "$1");
      if (filter.normalize) value = filter.normalize(value);
      if (filter.values) value = value.toLowerCase();
      if (!value?.trim() || value.length > (filter.maxLength ?? 256)) return true;
      if (filter.values && !filter.values.includes(value)) return true;

      if (!additions.has(filter.field)) additions.set(filter.field, new Set());
      additions.get(filter.field).add(value);
      changed = true;
      return false;
    });
    return changed ? remaining.join(" ") : text;
  }

  function rewriteQuery(query) {
    const additions = new Map();
    const patch = new Map();

    if (typeof query.content === "string") {
      const content = extractFilters(query.content, additions);
      if (content !== query.content) patch.set("content", content || undefined);
    }

    if (Array.isArray(query.contents)) {
      const contents = query.contents.flatMap(term => {
        const match = typeof term === "string" && /^(\d+\|)([\s\S]*)$/.exec(term);
        if (!match) return [term];
        const content = extractFilters(match[2], additions);
        if (content === match[2]) return [term];
        return content ? [match[1] + content] : [];
      });
      if (contents.length !== query.contents.length || contents.some((term, i) => term !== query.contents[i])) {
        patch.set("contents", contents.length ? contents : undefined);
      }
    }

    for (const [field, values] of additions) {
      const existing = query[field] ?? [];
      if (!Array.isArray(existing)) return new Map();
      patch.set(field, [...new Set([...existing, ...values])]);
    }
    return patch;
  }

  function decodeParam(value) {
    return decodeURIComponent(value.replace(/\+/g, " "));
  }

  function rewriteSearchPath(request) {
    const queryStart = request.path.indexOf("?");
    if (queryStart < 0) return;
    const path = request.path.slice(0, queryStart);
    if (!searchPath.test(path)) return;

    const query = Object.create(null);
    let pairs;
    try {
      pairs = request.path.slice(queryStart + 1).split("&").map(raw => {
        const equals = raw.indexOf("=");
        const key = decodeParam(equals < 0 ? raw : raw.slice(0, equals));
        if (queryFields.has(key)) {
          const value = equals < 0 ? "" : decodeParam(raw.slice(equals + 1));
          if (key === "content") {
            if (query.content !== undefined) throw new Error("Repeated content parameter");
            query.content = value;
          } else {
            (query[key] ??= []).push(value);
          }
        }
        return { key, raw };
      });
    } catch {
      return;
    }

    const patch = rewriteQuery(query);
    if (!patch.size) return;
    const parameters = pairs.filter(({ key }) => !patch.has(key)).map(({ raw }) => raw);
    for (const [key, values] of patch) {
      if (values === undefined) continue;
      for (const value of Array.isArray(values) ? values : [values]) {
        parameters.push(`${key}=${encodeURIComponent(value)}`);
      }
    }
    return { path: `${path}?${parameters.join("&")}` };
  }

  function rewriteSearchTabs(request) {
    const path = request.path.split("?", 1)[0].slice(0, -"/tabs".length);
    if (!searchPath.test(path)) return;
    const body = request.json();
    if (!body?.tabs || typeof body.tabs !== "object" || Array.isArray(body.tabs)) return;

    let changed = false;
    for (const tab of Object.values(body.tabs)) {
      if (!tab || typeof tab !== "object" || Array.isArray(tab)) continue;
      for (const [field, value] of rewriteQuery(tab)) {
        if (value === undefined) delete tab[field];
        else tab[field] = value;
        changed = true;
      }
    }
    if (changed) return { body };
  }

  phoenix.discord.onRequest({ method: "GET", pathSuffix: "/messages/search" }, rewriteSearchPath);
  phoenix.discord.onRequest({ method: "POST", pathSuffix: "/messages/search/tabs" }, rewriteSearchTabs);

  const messagesPerPage = 100;
  const resultsPerPage = 12;
  const snowflake = value => typeof value === "string" && /^\d{1,20}$/.test(value);
  const fold = value => value.normalize("NFC").toLowerCase();
  const userName = user => user?.global_name || user?.username;
  let activeScan;

  function clearSearch() {
    activeScan?.stop();
    activeScan = undefined;
  }

  phoenix.onUnload(clearSearch);
  phoenix.onAccountSwitch?.(clearSearch);

  function isSearching(scan) {
    return activeScan === scan && !scan.stopped;
  }

  class DiscordError extends Error {
    constructor(status) {
      super(status === 429 ? "Discord is rate-limiting the search. Try again later." : `Discord returned HTTP ${status}.`);
      this.status = status;
    }
  }

  async function searchRequest(scan, send, waitForIndex = false) {
    for (let attempt = 0; isSearching(scan); attempt += 1) {
      const delay = scan.nextRequestAt - Date.now();
      if (delay > 0) {
        await new Promise((resolve, reject) => {
          scan.wake = resolve;
          phoenix.sleep(delay).then(resolve, reject);
        });
        scan.wake = undefined;
      }
      if (!isSearching(scan)) return;

      const response = await send();
      scan.nextRequestAt = Date.now() + 350;
      if (!isSearching(scan)) return;

      const indexing = waitForIndex && response.status === 202;
      if (!indexing && response.status !== 429) {
        if (!response.ok) throw new DiscordError(response.status);
        return response.json();
      }

      if (attempt === 3) throw new DiscordError(response.status);
      let seconds;
      try { seconds = response.json()?.retry_after; } catch { /* Retry using the fallback delay. */ }
      const wait = Number.isFinite(seconds) ? Math.max(1000, Math.ceil(seconds * 1000)) : 3000;
      if (wait > 3600000) throw new DiscordError(response.status);
      scan.nextRequestAt = Date.now() + wait;
      updateProgress(scan, indexing ? "Waiting for Discord’s DM index" : "Waiting for Discord’s rate limit");
    }
  }

  function describeChannel(channel) {
    const recipients = Array.isArray(channel.recipients) ? channel.recipients.map(userName).filter(Boolean) : [];
    const privateLabel = channel.type === 1 || channel.type === 3 ? `DM ${channel.id}` : "";
    return { id: channel.id, guildId: channel.guild_id, label: channel.name || recipients.join(", ") || privateLabel };
  }

  function collectFileMatches(scan, message, channel) {
    if (!snowflake(message?.id) || !snowflake(channel?.id) || scan.matches.has(message.id)) return;
    const names = new Set();
    const pending = [message];
    while (pending.length) {
      const item = pending.pop();
      for (const attachment of item.attachments ?? []) {
        const name = attachment?.filename;
        if (typeof name === "string" && fold(name).includes(scan.needle)) names.add(name);
      }
      for (const snapshot of item.message_snapshots ?? []) {
        if (snapshot?.message) pending.push(snapshot.message);
      }
    }
    if (names.size) scan.matches.set(message.id, {
      id: message.id,
      channel,
      names: [...names].join(", "),
      author: userName(message.author),
      date: message.timestamp?.slice(0, 10),
    });
  }

  function updateProgress(scan, stage) {
    const now = Date.now();
    if (now < scan.nextUpdateAt) return;
    scan.nextUpdateAt = now + (scan.panel ? 1000 : 20000);
    const text = `${stage} · ${scan.checked} messages checked · ${scan.matches.size} matches`;
    if (scan.panel) scan.panel.update({ sections: [{ type: "text", text }] });
    else phoenix.ui.toast(`${text}. Use /stopfindfiles to stop.`);
  }

  async function scanChannelHistory(scan, channels) {
    const complete = new Set();
    let remaining = [...channels];
    while (remaining.length && isSearching(scan)) {
      const nextRound = [];
      // Check the newest page of every conversation before going back further in any one of them.
      for (const channel of remaining) {
        if (!isSearching(scan)) break;
        updateProgress(scan, `Reading history (${complete.size}/${channels.length} chats finished)`);
        const before = channel.before ? `&before=${channel.before}` : "";
        let messages;
        try {
          messages = await searchRequest(scan, () => phoenix.discord.get(
            `/channels/${channel.id}/messages?limit=${messagesPerPage}${before}`,
          ));
        } catch (error) {
          if (error.status !== 403 && error.status !== 404) throw error;
          scan.skipped += 1;
          continue;
        }
        if (!isSearching(scan)) break;
        if (!Array.isArray(messages)) throw new Error("Discord returned an unexpected message list.");
        scan.checked += messages.length;
        for (const message of messages) collectFileMatches(scan, message, channel);

        if (messages.length < messagesPerPage) {
          complete.add(channel.id);
          continue;
        }
        const next = messages.at(-1)?.id;
        if (!snowflake(next) || (channel.before && BigInt(next) >= BigInt(channel.before))) {
          scan.skipped += 1;
          continue;
        }
        channel.before = next;
        nextRound.push(channel);
      }
      remaining = nextRound;
    }
    return complete;
  }

  async function scanIndexedDms(scan, complete) {
    let cursor;
    const channels = new Map();
    while (isSearching(scan)) {
      updateProgress(scan, "Checking Discord’s index for closed DMs");
      const files = { has: ["file"], limit: 25, sort_by: "timestamp", sort_order: "desc" };
      if (cursor) files.cursor = cursor;
      const data = await searchRequest(scan, () => phoenix.discord.post(
        "/users/@me/messages/search/tabs", { tabs: { files } },
      ), true);
      if (!isSearching(scan)) return;
      const tab = data?.tabs?.files;
      if (!Array.isArray(tab?.messages)) throw new Error("Discord returned an unexpected DM index response.");
      if (data.doing_deep_historical_index) scan.indexing = true;
      for (const channel of tab.channels ?? []) {
        if (snowflake(channel?.id)) channels.set(channel.id, describeChannel(channel));
      }
      for (const group of tab.messages) {
        for (const message of Array.isArray(group) ? group : [group]) {
          const id = message?.channel_id;
          if (!snowflake(id) || complete.has(id) || message.hit === false) continue;
          scan.checked += 1;
          collectFileMatches(scan, message, channels.get(id) ?? { id, label: `DM ${id}` });
        }
      }
      const next = tab.cursor;
      if (!next || !Object.keys(next).length) return;
      if (next.type !== "timestamp" || !snowflake(next.timestamp) ||
          (cursor && BigInt(next.timestamp) >= BigInt(cursor.timestamp))) {
        throw new Error("Discord stopped advancing the DM index cursor.");
      }
      cursor = next;
    }
  }

  async function showMatches(scan) {
    const ordered = [...scan.matches.values()].sort((a, b) =>
      b.id.length - a.id.length || b.id.localeCompare(a.id));
    const pages = Math.max(1, Math.ceil(ordered.length / resultsPerPage));
    const status = [
      scan.stopped ? "Search stopped. Showing matches found so far." : scan.error ? "Search ended early." : "Search complete.",
      `${ordered.length} matching messages · ${scan.checked} messages checked`,
      scan.skipped === 1 ? "One chat could not be fully read." :
        scan.skipped > 1 ? `${scan.skipped} chats could not be fully read.` : "",
      scan.indexing ? "Discord is still indexing some DM history." : "",
      scan.error,
    ].filter(Boolean).join("\n");

    let page = 0;
    while (activeScan === scan) {
      const start = page * resultsPerPage;
      const results = ordered.slice(start, start + resultsPerPage);
      const links = results.map(({ id, channel }) =>
        `https://discord.com/channels/${snowflake(channel.guildId) ? channel.guildId : "@me"}/${channel.id}/${id}`);
      const lines = results.map(({ names, channel, author, date }) =>
        [names, [channel.label, author, date].filter(Boolean).join(" · ")].filter(Boolean).join("\n"));
      const buttons = [];
      if (page > 0) buttons.push("Previous page");
      if (page + 1 < pages) buttons.push("Next page");
      if (results.length && phoenix.ui.openUrl) buttons.push("Open result");
      if (results.length) buttons.push("Copy message links");

      const choice = await phoenix.ui.showSheet({
        title: `Files containing “${scan.fragment}”`,
        text: [status, pages > 1 ? `Page ${page + 1} of ${pages}` : "", ...lines].filter(Boolean).join("\n\n"),
        options: buttons,
      });
      if (activeScan !== scan) return;
      switch (buttons[choice]) {
        case "Previous page": page -= 1; break;
        case "Next page": page += 1; break;
        case "Copy message links":
          phoenix.ui.copy(links.join("\n"));
          phoenix.ui.toast("Message links copied.");
          break;
        case "Open result": {
          const index = results.length === 1 ? 0 : await phoenix.ui.choose({
            title: "Open message",
            options: results.map(({ names, channel }) => [names, channel.label].filter(Boolean).join(" · ")),
          });
          if (activeScan === scan && links[index]) {
            phoenix.ui.openUrl(links[index]);
            return;
          }
          break;
        }
        default: return;
      }
    }
  }

  async function scanFiles(scan, channelId) {
    try {
      const desktop = ["linux", "windows", "macos"].includes(phoenix.platform);
      if (desktop && typeof phoenix.ui.showFloatingPanel === "function") {
        try {
          scan.panel = phoenix.ui.showFloatingPanel({
            title: "Finding files",
            sections: [{ type: "text", text: "Starting search…" }],
            header: [{ type: "button", label: "Stop", onPress: scan.stop }],
            onClose: scan.stop,
          });
        } catch { /* Toast progress and /stopfindfiles work without a floating panel. */ }
      }
      updateProgress(scan, channelId ? "Searching this conversation" : "Finding direct and group messages");

      let channels;
      if (channelId) {
        const here = phoenix.here?.();
        if (here?.channelId === channelId) {
          channels = [{ id: channelId, guildId: here.guildId, label: "" }];
        } else {
          const channel = await searchRequest(scan, () => phoenix.discord.get(`/channels/${channelId}`));
          if (!isSearching(scan)) return;
          channels = [describeChannel({ ...channel, id: channelId })];
        }
      } else {
        const privateChannels = await searchRequest(scan, () => phoenix.discord.get("/users/@me/channels"));
        if (!isSearching(scan)) return;
        if (!Array.isArray(privateChannels)) throw new Error("Discord returned an unexpected DM list.");
        const unique = new Map();
        for (const channel of privateChannels) {
          if (snowflake(channel?.id) && (channel.type === 1 || channel.type === 3)) {
            unique.set(channel.id, describeChannel(channel));
          }
        }
        channels = [...unique.values()];
      }

      const complete = await scanChannelHistory(scan, channels);
      if (!channelId && isSearching(scan)) {
        try {
          await scanIndexedDms(scan, complete);
        } catch (error) {
          scan.error = `The indexed search for closed DMs was incomplete. ${error.message}`;
        }
      }
    } catch (error) {
      scan.error = error.message || "Discord could not complete the search.";
    } finally {
      scan.running = false;
      scan.panel?.close();
      if (activeScan === scan) {
        await showMatches(scan);
        if (activeScan === scan) activeScan = undefined;
      }
    }
  }

  function registerFileSearch(name, description, hereOnly = false) {
    phoenix.commands.register({
      name,
      description,
      options: [{ name: "name", description: "Part of the filename", required: true, maxLength: 128 }],
      execute(args, ctx) {
        const fragment = String(ctx.options?.name ?? args).trim();
        if (!fragment || fragment.length > 128) {
          ctx.reply("Enter up to 128 characters of the filename.");
          return;
        }
        if (hereOnly && !snowflake(ctx.channelId)) {
          ctx.reply("Open the channel or DM you want to search first.");
          return;
        }
        if (activeScan?.running) {
          ctx.reply("A file search is already running. Use /stopfindfiles to stop it.");
          return;
        }

        const scan = {
          fragment,
          needle: fold(fragment),
          matches: new Map(),
          checked: 0,
          skipped: 0,
          nextRequestAt: 0,
          nextUpdateAt: 0,
          running: true,
          stop() {
            scan.stopped = true;
            scan.wake?.();
          },
        };
        activeScan = scan;
        void scanFiles(scan, hereOnly ? ctx.channelId : null).catch(error => {
          if (activeScan === scan) phoenix.ui.toast(error.message || "Could not show file search results.");
        });
      },
    });
  }

  registerFileSearch("findfiles", "Find partial filenames throughout your DM and group DM history");
  registerFileSearch("findfileshere", "Find partial filenames throughout this conversation’s history", true);
  phoenix.commands.register({
    name: "stopfindfiles",
    description: "Stop the active file search and show matches found so far",
    execute() {
      if (activeScan?.running) activeScan.stop();
      else phoenix.ui.toast("No file search is running.");
    },
  });
})();
