// @description Adds filename, extension, link and embed filters to Discord search, plus /findfiles for partial filenames.
// @version 1.0.0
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
  const snowflake = value => typeof value === "string" && /^\d{1,20}$/.test(value);
  const fold = value => value.normalize("NFC").toLowerCase();
  let activeScan = 0;
  const cancelScan = () => { activeScan += 1; };
  phoenix.onUnload(cancelScan);
  phoenix.onAccountSwitch?.(cancelScan);

  async function getDiscord(path) {
    const response = await phoenix.discord.get(path);
    if (response.status === 429) throw new Error("Discord rate-limited the search. Try again shortly.");
    if (response.status === 403 || response.status === 404) throw new Error("Discord could not read this channel.");
    if (!response.ok) throw new Error(`Discord returned HTTP ${response.status}.`);
    return response.json();
  }

  async function findFiles(channelId, fragment, scan) {
    const needle = fold(fragment);
    const here = phoenix.here?.();
    let guildId = here?.channelId === channelId ? here.guildId : undefined;
    let before;
    let scanned = 0;

    while (scan === activeScan) {
      const messages = await getDiscord(`/channels/${channelId}/messages?limit=${messagesPerPage}${before ? `&before=${before}` : ""}`);
      if (scan !== activeScan) return;
      if (!Array.isArray(messages)) throw new Error("Discord returned an unexpected message list.");
      scanned += messages.length;

      const results = [];
      for (const message of messages) {
        if (!snowflake(message?.id) || !Array.isArray(message.attachments)) continue;
        const names = message.attachments
          .filter(attachment => typeof attachment?.filename === "string" && fold(attachment.filename).includes(needle))
          .map(attachment => attachment.filename);
        if (names.length) results.push({ message, names });
      }

      if (results.length && guildId === undefined) {
        const channel = await getDiscord(`/channels/${channelId}`);
        if (scan !== activeScan) return;
        guildId = channel.guild_id ?? null;
      }

      const next = messages.at(-1)?.id;
      const hasOlder = messages.length === messagesPerPage && snowflake(next) &&
        (!before || BigInt(next) < BigInt(before));
      const buttons = [];
      if (hasOlder) buttons.push("Search older messages");
      if (results.length && phoenix.ui.openUrl) buttons.push("Open result");
      if (results.length) buttons.push("Copy message links");

      const summary = results.length
        ? `${results.length} matching messages in this batch.`
        : "No matching files in this batch.";
      const lines = results.map(({ message, names }) => {
        const author = message.author?.global_name || message.author?.username;
        const date = message.timestamp?.slice(0, 10);
        return [names.join(", "), [author, date].filter(Boolean).join(" · ")].filter(Boolean).join("\n");
      });
      const status = `${summary} ${scanned} messages checked.${hasOlder ? "" : " End of available history."}`;
      const choice = await phoenix.ui.showSheet({
        title: `Files containing “${fragment}”`,
        text: [status, ...lines].join("\n\n"),
        options: buttons,
      });
      if (scan !== activeScan) return;
      if (buttons[choice] === "Search older messages") {
        before = next;
        phoenix.ui.toast("Checking older messages…");
        continue;
      }

      const links = results.map(({ message }) =>
        `https://discord.com/channels/${snowflake(guildId) ? guildId : "@me"}/${channelId}/${message.id}`);
      if (buttons[choice] === "Copy message links") {
        phoenix.ui.copy(links.join("\n"));
        phoenix.ui.toast("Message links copied.");
      } else if (buttons[choice] === "Open result") {
        const result = results.length === 1 ? 0 : await phoenix.ui.choose({
          title: "Open message",
          options: results.map(({ names }) => names.join(", ")),
        });
        if (scan === activeScan && links[result]) phoenix.ui.openUrl(links[result]);
      }
      return;
    }
  }

  phoenix.commands.register({
    name: "findfiles",
    description: "Find files by part of their name in this channel or DM",
    options: [{ name: "name", description: "Part of the filename", required: true, maxLength: 128 }],
    async execute(args, ctx) {
      const fragment = String(ctx.options?.name ?? args).trim();
      if (!fragment || fragment.length > 128 || !snowflake(ctx.channelId)) {
        ctx.reply("Open a channel or DM and enter up to 128 characters of the filename.");
        return;
      }
      phoenix.ui.toast("Checking recent messages for matching files…");
      const scan = ++activeScan;
      try {
        await findFiles(ctx.channelId, fragment, scan);
      } catch (error) {
        if (scan === activeScan) phoenix.ui.toast(error.message || "Could not search this channel.");
      }
    },
  });
})();
