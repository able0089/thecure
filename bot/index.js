/**
 * Pokétwo Self-Bot Catcher
 * Railway-friendly | Queue-based catching
 *
 * Required env vars:
 *   DISCORD_TOKEN  — your Discord account token
 *
 * Target server  : 1572560125783314532  (all channels — spawn catching + resume trigger)
 */

const { Client } = require("discord.js-selfbot-v13");
const { resolveCatchName } = require("./aliases");

// ─── Config ──────────────────────────────────────────────────────────────────

const TOKEN = process.env.DISCORD_TOKEN;

const TARGET_SERVER_ID  = "1572560125783314532";
const POKETWO_BOT_ID    = "716390085896962058";
const NAMER_BOT_ID      = "1586405499853742183";

const MIN_CATCH_DELAY_MS       = 1500;
const MAX_CATCH_DELAY_MS       = 3500;
const MIN_INTER_CATCH_DELAY_MS = 800;
const MAX_INTER_CATCH_DELAY_MS = 1800;
const CHANNEL_LOCK_DURATION_MS = 8000;
const WRONG_NAME_WINDOW_MS     = 25000;

// ─── State ────────────────────────────────────────────────────────────────────

const catchQueue     = [];
const lockedChannels = new Set();
const recentCatches  = new Map(); // channelId → { originalName, sentMsg, timer }

let isPaused     = false;
let isProcessing = false;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function sleep(ms)          { return new Promise(r => setTimeout(r, ms)); }
function randomInt(min, max){ return Math.floor(Math.random() * (max - min + 1)) + min; }
function randomDelay(a, b)  { return sleep(randomInt(a, b)); }

function log(tag, msg) {
  console.log(`[${new Date().toISOString()}] [${tag}] ${msg}`);
}

// ─── Spawn queue processor ────────────────────────────────────────────────────

async function processQueue() {
  if (isProcessing || catchQueue.length === 0) return;
  isProcessing = true;
  let firstInBatch = true;

  while (catchQueue.length > 0) {
    const { channel, pokemonName, channelId } = catchQueue.shift();
    log("CATCH", `Processing: ${pokemonName} in #${channel.name} (${catchQueue.length} remaining)`);

    if (firstInBatch) { await randomDelay(MIN_CATCH_DELAY_MS, MAX_CATCH_DELAY_MS); firstInBatch = false; }
    else              { await randomDelay(400, 1200); }

    try {
      await channel.sendTyping();
      await sleep(randomInt(400, 900));
      const catchName = resolveCatchName(pokemonName);
      const sentMsg   = await channel.send(`<@${POKETWO_BOT_ID}> c ${catchName}`);
      log("CAUGHT", `${pokemonName} → ${catchName} in #${channel.name}`);

      if (catchName.toLowerCase() !== pokemonName.toLowerCase()) {
        const prev = recentCatches.get(channelId);
        if (prev) clearTimeout(prev.timer);
        const timer = setTimeout(() => recentCatches.delete(channelId), WRONG_NAME_WINDOW_MS);
        recentCatches.set(channelId, { originalName: pokemonName, sentMsg, timer });
      }
    } catch (err) {
      log("ERROR", `Failed to catch ${pokemonName}: ${err.message}`);
    }

    lockedChannels.add(channelId);
    setTimeout(() => { lockedChannels.delete(channelId); log("UNLOCK", `${channelId} unlocked`); }, CHANNEL_LOCK_DURATION_MS);

    if (catchQueue.length > 0) {
      log("QUEUE", `${catchQueue.length} waiting — pausing`);
      await randomDelay(MIN_INTER_CATCH_DELAY_MS, MAX_INTER_CATCH_DELAY_MS);
    }
  }
  isProcessing = false;
}

// ─── Detectors ────────────────────────────────────────────────────────────────

const NAME_RE        = /^[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9\s'.\u2019♀♂:-]*$/;
const PCT_SUFFIX_RE  = /\s*(?:[:\-\u2013\u2014(]\s*)?\d{1,3}(?:\.\d+)?\s*%\s*\)?$/;
const LABEL_PREFIX_RE = /^(?:(?:name|possible\s+pok[eé]mon|pok[eé]mon|guess|prediction|predicted|result)\s*:\s*)/i;
const IGNORED_LABELS = new Set([
  "confidence", "accuracy", "chance", "probability", "certainty",
  "match", "score", "iv", "name", "pokemon", "pokémon",
  "possible", "guess", "prediction", "predicted", "result",
]);

function normalizeCandidate(text) {
  const name = text
    .replace(/[*_`~]+/g, "")
    .replace(LABEL_PREFIX_RE, "")
    .replace(PCT_SUFFIX_RE, "")
    .replace(/[:\-\u2013\u2014]+$/, "")
    .trim();
  if (!name) return null;
  if (name.split(/\s+/).length > 4) return null;
  if (!NAME_RE.test(name)) return null;
  if (IGNORED_LABELS.has(name.toLowerCase())) return null;
  return name.toLowerCase();
}

function extractPokemonName(message) {
  const sources = [
    message.content || "",
    ...message.embeds.flatMap(e => [e.title || "", e.description || ""]),
  ];

  // 1. Prefer lines with a confidence percentage (e.g. "Pikachu 99%", "**Pikachu**: 99.5%")
  for (const text of sources) {
    for (const line of text.split(/\r?\n/)) {
      const cleaned = line.replace(/[*_`~]+/g, "").trim();
      if (!cleaned || !PCT_SUFFIX_RE.test(cleaned)) continue;
      const name = normalizeCandidate(cleaned);
      if (name) return name;
    }
  }

  // 2. Bold text (e.g. "**Pikachu**", "It's **Pikachu**!")
  for (const text of sources) {
    for (const m of text.matchAll(/\*\*([^*]+)\*\*/g)) {
      const name = normalizeCandidate(m[1]);
      if (name) return name;
    }
  }

  // 3. Plain text lines without requiring bold (e.g. "Pikachu")
  for (const text of sources) {
    for (const line of text.split(/\r?\n/)) {
      const name = normalizeCandidate(line);
      if (name) return name;
    }
  }

  return null;
}

function isVerificationMessage(message) {
  const content   = (message.content || "").toLowerCase();
  const hasLink   = /https?:\/\/\S+/.test(message.content || "");
  const embedText = message.embeds.map(e => `${e.title || ""} ${e.description || ""}`).join(" ").toLowerCase();
  const kws       = ["verify", "captcha", "are you a bot", "human verification", "anti-bot"];
  return hasLink && (kws.some(k => content.includes(k)) || kws.some(k => embedText.includes(k)));
}

function isWrongNameMessage(content) {
  const l = content.toLowerCase();
  return l.includes("that is the wrong") || l.includes("that's the wrong") ||
         l.includes("wrong pokémon") || l.includes("wrong pokemon") ||
         l.includes("incorrect pokémon") || l.includes("incorrect pokemon");
}

// ─── Diagnostics ──────────────────────────────────────────────────────────────

function memMB() {
  const m = process.memoryUsage();
  return `rss=${(m.rss / 1024 / 1024).toFixed(1)}MB heap=${(m.heapUsed / 1024 / 1024).toFixed(1)}MB`;
}

process.on("SIGTERM", () => {
  log("SIGNAL", `Received SIGTERM (host/platform requested stop) uptime=${process.uptime().toFixed(1)}s ${memMB()}`);
  process.exit(0);
});
process.on("SIGINT", () => {
  log("SIGNAL", `Received SIGINT uptime=${process.uptime().toFixed(1)}s ${memMB()}`);
  process.exit(0);
});
process.on("beforeExit", (code) => {
  log("LIFECYCLE", `beforeExit code=${code} uptime=${process.uptime().toFixed(1)}s ${memMB()}`);
});
process.on("exit", (code) => {
  log("LIFECYCLE", `exit code=${code} uptime=${process.uptime().toFixed(1)}s ${memMB()}`);
});
process.on("uncaughtException", (err) => {
  log("FATAL", `uncaughtException: ${err.stack || err.message}`);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  log("FATAL", `unhandledRejection: ${reason && reason.stack ? reason.stack : reason}`);
});

// ─── Client ───────────────────────────────────────────────────────────────────

const client = new Client({ checkUpdate: false });

const heartbeat = setInterval(() => {
  log("HEARTBEAT", `alive uptime=${process.uptime().toFixed(1)}s wsStatus=${client.ws?.status} ping=${client.ws?.ping}ms ${memMB()} queue=${catchQueue.length} paused=${isPaused}`);
}, 10000);
heartbeat.unref();

client.on("ready", () => {
  const guild = client.guilds.cache.get(TARGET_SERVER_ID);
  log("READY", `Logged in as ${client.user.tag}`);
  log("READY", `Target server: ${TARGET_SERVER_ID}`);
  log("READY", `Guild status : ${guild ? `FOUND (${guild.name}, ${guild.channels.cache.size} channels)` : "NOT FOUND — check TARGET_SERVER_ID or account membership"}`);
  log("READY", `Namer bot    : ${NAMER_BOT_ID}`);
  log("READY", `Runtime      : node=${process.version} pid=${process.pid} ${memMB()}`);
});

client.on("messageCreate", async (message) => {
  try {
    if (!message.guild) return;
    if (message.guild.id !== TARGET_SERVER_ID) return;

    const rawContent = message.content || "";

    // ── Resume trigger ────────────────────────────────────────────────────────
    if (rawContent.includes(`<@${POKETWO_BOT_ID}> inc r all -y`)) {
      if (isPaused) { isPaused = false; log("RESUME", "Bot resumed"); }
      return;
    }

    // ── Poketwo messages ─────────────────────────────────────────────────────
    if (message.author.id === POKETWO_BOT_ID) {
      const lower = rawContent.toLowerCase();

      // 1. Verification — pause once
      if (isVerificationMessage(message)) {
        if (!isPaused) {
          log("VERIFY", "Verification — sending inc p all -y and pausing");
          await sleep(randomInt(1000, 3000));
          await message.channel.send(`<@${POKETWO_BOT_ID}> inc p all -y`);
          isPaused = true;
          log("PAUSED", `Paused. Send '<@${POKETWO_BOT_ID}> inc r all -y' to resume.`);
        } else {
          log("VERIFY", "Already paused — ignoring");
        }
        return;
      }

      // 2. Wrong Pokémon name — edit catch message to original English name
      if (isWrongNameMessage(lower)) {
        const tracked = recentCatches.get(message.channel.id);
        if (tracked) {
          const { originalName, sentMsg, timer } = tracked;
          clearTimeout(timer);
          recentCatches.delete(message.channel.id);
          log("WRONG", `Wrong name in #${message.channel.name} — editing to: ${originalName}`);
          await sleep(randomInt(600, 1500));
          await sentMsg.edit(`<@${POKETWO_BOT_ID}> c ${originalName}`);
          log("RETRY", `Edited to: ${originalName}`);
        } else {
          log("WRONG", `Wrong name in #${message.channel.name} — no tracked catch to retry`);
        }
        return;
      }

      return;
    }

    // ── Spawn detection (namer bot only) ─────────────────────────────────────
    if (message.author.id !== NAMER_BOT_ID) return;
    if (isPaused) { log("PAUSED", `Spawn ignored in #${message.channel.name}`); return; }

    const pokemonName = extractPokemonName(message);
    if (!pokemonName) {
      const embeds = (message.embeds || []).map(e => ({ title: e.title, desc: (e.description || "").slice(0, 150) }));
      log("NO_MATCH", `From namer bot in #${message.channel.name}: content=${JSON.stringify(rawContent.slice(0, 150))} embeds=${JSON.stringify(embeds)}`);
      return;
    }

    const channelId = message.channel.id;
    if (lockedChannels.has(channelId)) { log("SKIP", `Locked — ignoring ${pokemonName}`); return; }
    if (catchQueue.some(i => i.channelId === channelId)) { log("SKIP", `Already queued — ignoring ${pokemonName}`); return; }

    lockedChannels.add(channelId);
    catchQueue.push({ channel: message.channel, pokemonName, channelId });
    log("QUEUE", `Queued: ${pokemonName} from #${message.channel.name} (size: ${catchQueue.length})`);
    processQueue();

  } catch (err) {
    log("ERROR", `messageCreate: ${err.stack || err.message}`);
  }
});

client.on("error", err => log("ERROR", `Client: ${err.stack || err.message}`));
client.on("warn", info => log("WARN", `Client: ${info}`));
client.on("invalidated", () => log("DISCONNECT", "Client session invalidated"));
client.on("shardDisconnect", (event, id) => {
  log("DISCONNECT", `Shard ${id} disconnected code=${event?.code} reason=${event?.reason || "none"}`);
});
client.on("shardReconnecting", (id) => log("RECONNECT", `Shard ${id} reconnecting`));
client.on("shardError", (err, id) => log("ERROR", `Shard ${id}: ${err.stack || err.message}`));

// ─── Login ────────────────────────────────────────────────────────────────────

if (!TOKEN) { console.error("[FATAL] DISCORD_TOKEN not set"); process.exit(1); }

log("START", `Connecting... (node=${process.version} pid=${process.pid} ${memMB()})`);
client.login(TOKEN).catch(err => { console.error(`[FATAL] Login failed: ${err.stack || err.message}`); process.exit(1); });
