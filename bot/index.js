/**
 * Pokétwo Self-Bot Catcher + Daycare Manager
 * Railway-friendly | Anti-detection | Queue-based catching
 *
 * Required env vars:
 *   DISCORD_TOKEN  — your Discord account token
 *   CATEGORY_ID    — the category ID to watch for spawns
 *
 * Target server  : 15725601256833314532  (spawn catching + daycare)
 * Command server : 15725601256833314532  (management commands only)
 *
 * Commands (work in BOTH servers):
 *   !male  <id1> <id2> ...  — set male   ID queue
 *   !female <id1> <id2> ... — set female ID queue
 *   !clearid                — wipe both queues
 *   !queue                  — show next queued IDs
 *   !add 1                  — manually trigger 1-pair daycare add
 *   !add 2                  — manually trigger 2-pair daycare add
 */

const { Client } = require("discord.js-selfbot-v13");
const { resolveCatchName } = require("./aliases");

// ─── Config ──────────────────────────────────────────────────────────────────

const TOKEN       = process.env.DISCORD_TOKEN;
const CATEGORY_ID = process.env.CATEGORY_ID;

const TARGET_SERVER_ID  = "15725601256833314532";
const COMMAND_SERVER_ID = "15725601256833314532";
const POKETWO_BOT_ID    = "716390085896962058";

const MIN_CATCH_DELAY_MS      = 1500;
const MAX_CATCH_DELAY_MS      = 3500;
const MIN_INTER_CATCH_DELAY_MS = 800;
const MAX_INTER_CATCH_DELAY_MS = 1800;
const CHANNEL_LOCK_DURATION_MS = 8000;
const WRONG_NAME_WINDOW_MS     = 25000;
const EGG_COLLECT_WINDOW_MS    = 2500;
// Safety net: if not all confirms arrive in time, resume anyway
const DAYCARE_CONFIRM_TIMEOUT_MS = 20000;

const IGNORE_POKEMON = new Set(["abol"]);

// ─── State ────────────────────────────────────────────────────────────────────

const catchQueue     = [];
const lockedChannels = new Set();
const recentCatches  = new Map(); // channelId → { originalName, sentMsg, timer }

let isPaused     = false;
let isProcessing = false;

// ─── Daycare state ────────────────────────────────────────────────────────────

const daycare = {
  maleIds:   [],
  femaleIds: [],

  // Egg collection window
  eggCount:   0,
  eggTimer:   null,
  eggChannel: null,   // channel where egg(s) were detected → used for dc a commands

  // Most recently seen category channel (fallback for !add from command server)
  activeChannel: null,

  // Confirmation tracking — count clicks, send inc r all -y when done
  confirmExpected: 0,   // how many Yes buttons we expect (pairsAdded × 2)
  confirmCount:    0,   // how many Yes buttons we have clicked so far
  confirmChannel:  null, // channel to send inc r all -y when done
  confirmTimer:    null, // safety-net timeout
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

function sleep(ms)          { return new Promise(r => setTimeout(r, ms)); }
function randomInt(min, max){ return Math.floor(Math.random() * (max - min + 1)) + min; }
function randomDelay(a, b)  { return sleep(randomInt(a, b)); }

function log(tag, msg) {
  console.log(`[${new Date().toISOString()}] [${tag}] ${msg}`);
}

// ─── Daycare helpers ──────────────────────────────────────────────────────────

function isEggProducedMessage(content) {
  const l = content.toLowerCase();
  return (l.includes("egg") && l.includes("produced")) ||
         (l.includes("egg") && l.includes("laid"));
}

function isDaycareConfirmation(message) {
  if (!message.components?.length) return false;
  const l = (message.content || "").toLowerCase();
  return l.includes("daycare") || l.includes("add your") || l.includes("do you want");
}

/**
 * Send inc r all -y and reset confirmation state.
 * Called either when all confirms are clicked or the safety timeout fires.
 */
async function finishDaycareAdd(reason) {
  if (!daycare.confirmChannel) return;
  if (daycare.confirmTimer) { clearTimeout(daycare.confirmTimer); daycare.confirmTimer = null; }

  const ch = daycare.confirmChannel;
  daycare.confirmExpected = 0;
  daycare.confirmCount    = 0;
  daycare.confirmChannel  = null;

  await sleep(randomInt(800, 1500));
  await ch.send(`<@${POKETWO_BOT_ID}> inc r all -y`);
  log("DAYCARE", `Incense resumed (${reason})`);
}

/**
 * Core daycare add — pauses incense, sends dc a, sets up confirm tracking.
 * pairsCount: 1 or 2
 * channel: where to send the commands
 */
async function executeDaycareAdd(pairsCount, channel) {
  if (daycare.maleIds.length === 0 || daycare.femaleIds.length === 0) {
    log("DAYCARE", `Cannot add ${pairsCount} pair(s) — ID queue empty. Use !male / !female first.`);
    return;
  }

  const ids = [];
  let pairs = 0;
  for (let i = 0; i < pairsCount; i++) {
    if (!daycare.maleIds.length || !daycare.femaleIds.length) break;
    ids.push(daycare.maleIds.shift(), daycare.femaleIds.shift());
    pairs++;
  }
  if (pairs === 0) { log("DAYCARE", "Not enough IDs for any pair"); return; }

  log("DAYCARE", `Adding ${pairs} pair(s): [${ids.join(" ")}] — ` +
    `${daycare.maleIds.length} male / ${daycare.femaleIds.length} female remaining`);

  // Pause incense + catching
  isPaused = true;
  await sleep(randomInt(800, 1500));
  await channel.send(`<@${POKETWO_BOT_ID}> inc p all -y`);
  log("DAYCARE", "Incense paused");

  await sleep(2000);

  // Send daycare add
  const cmd = `<@${POKETWO_BOT_ID}> dc a ${ids.join(" ")}`;
  await channel.send(cmd);
  log("DAYCARE", `Sent: ${cmd}`);

  // Arm confirmation counter — each Pokémon gets its own Yes button (2 per pair)
  daycare.confirmExpected = pairs * 2;
  daycare.confirmCount    = 0;
  daycare.confirmChannel  = channel;

  // Safety net: resume after timeout even if some buttons weren't clicked
  daycare.confirmTimer = setTimeout(
    () => finishDaycareAdd("safety timeout"),
    DAYCARE_CONFIRM_TIMEOUT_MS,
  );
  log("DAYCARE", `Waiting for ${daycare.confirmExpected} confirm button(s) (${DAYCARE_CONFIRM_TIMEOUT_MS / 1000}s timeout)`);
}

/**
 * Fires after the egg collection window closes (debounced).
 */
async function fireDaycareAdd() {
  const eggs    = Math.min(daycare.eggCount, 2);
  const channel = daycare.eggChannel;

  daycare.eggCount   = 0;
  daycare.eggTimer   = null;
  daycare.eggChannel = null;

  if (!channel) { log("DAYCARE", "No channel for egg event — skipping"); return; }

  await executeDaycareAdd(eggs, channel);
}

/**
 * Click the plain "Yes" button on a Poketwo daycare confirmation.
 * Poketwo shows: [Yes] [Yes (buy XP blocker)] [No]
 */
async function clickDaycareConfirm(message) {
  try {
    let target = null;

    // Prefer exact "yes" label
    outer:
    for (const row of message.components) {
      for (const comp of row.components) {
        if (comp.type !== "BUTTON" || comp.disabled) continue;
        if ((comp.label || "").trim().toLowerCase() === "yes") { target = comp; break outer; }
      }
    }
    // Fallback: first non-disabled button
    if (!target) {
      outer2:
      for (const row of message.components) {
        for (const comp of row.components) {
          if (comp.type === "BUTTON" && !comp.disabled) { target = comp; break outer2; }
        }
      }
    }

    if (!target?.customId) { log("DAYCARE", "No clickable button found"); return; }

    await sleep(randomInt(600, 1400));
    await message.clickButton(target.customId);
    log("DAYCARE", `Clicked "${target.label}" in #${message.channel.name}`);

    daycare.confirmCount++;
    log("DAYCARE", `Confirmations: ${daycare.confirmCount} / ${daycare.confirmExpected}`);

    // All expected confirms done → send inc r all -y immediately
    if (daycare.confirmCount >= daycare.confirmExpected && daycare.confirmExpected > 0) {
      await finishDaycareAdd("all confirms clicked");
    }
  } catch (err) {
    log("DAYCARE", `Failed to click confirm button: ${err.message}`);
  }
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

function extractPokemonName(message) {
  const sources = [message.content || "", ...message.embeds.flatMap(e => [e.title || "", e.description || ""])];
  for (const text of sources) {
    const m = text.match(/\*\*([A-Za-z][A-Za-z\s'.\u2019-]{0,30})\*\*/);
    if (m) {
      const name = m[1].trim();
      if (name.split(/\s+/).length <= 4 && /^[A-Za-z][A-Za-z\s'.\u2019-]+$/.test(name)) return name.toLowerCase();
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

// ─── Shared command handler ───────────────────────────────────────────────────

/**
 * Handle management commands from either server.
 * Returns true if the message was a command and should not be processed further.
 */
async function handleCommand(rawContent) {
  if (rawContent.startsWith("!male ") || rawContent === "!male") {
    const ids = rawContent.replace(/^!male\s*/, "").trim().split(/\s+/).filter(s => /^\d+$/.test(s));
    daycare.maleIds = ids;
    log("DAYCARE", `Male queue set (${ids.length}): ${ids.join(", ") || "(empty)"}`);
    return true;
  }
  if (rawContent.startsWith("!female ") || rawContent === "!female") {
    const ids = rawContent.replace(/^!female\s*/, "").trim().split(/\s+/).filter(s => /^\d+$/.test(s));
    daycare.femaleIds = ids;
    log("DAYCARE", `Female queue set (${ids.length}): ${ids.join(", ") || "(empty)"}`);
    return true;
  }
  if (rawContent === "!clearid") {
    const m = daycare.maleIds.length, f = daycare.femaleIds.length;
    daycare.maleIds = []; daycare.femaleIds = [];
    log("DAYCARE", `Cleared ${m} male + ${f} female IDs`);
    return true;
  }
  if (rawContent === "!queue") {
    const m  = daycare.maleIds.length   ? daycare.maleIds.slice(0, 4).join(", ")   : "(empty)";
    const f  = daycare.femaleIds.length ? daycare.femaleIds.slice(0, 4).join(", ") : "(empty)";
    const mT = daycare.maleIds.length, fT = daycare.femaleIds.length;
    log("DAYCARE", `Queue — Male (${mT} total): ${m}${mT > 4 ? " ..." : ""}`);
    log("DAYCARE", `Queue — Female (${fT} total): ${f}${fT > 4 ? " ..." : ""}`);
    const pairs = Math.min(mT, fT);
    log("DAYCARE", `${pairs} pair(s) available`);
    return true;
  }
  if (rawContent.startsWith("!add ")) {
    const n = parseInt(rawContent.replace("!add ", "").trim(), 10);
    if (n !== 1 && n !== 2) { log("DAYCARE", `!add: use !add 1 or !add 2`); return true; }
    const ch = daycare.activeChannel;
    if (!ch) { log("DAYCARE", `!add: no active channel known yet — wait for a spawn or egg first`); return true; }
    log("DAYCARE", `Manual add triggered: ${n} pair(s)`);
    executeDaycareAdd(n, ch).catch(err => log("ERROR", `!add failed: ${err.message}`));
    return true;
  }
  return false;
}

// ─── Client ───────────────────────────────────────────────────────────────────

const client = new Client({ checkUpdate: false });

client.on("ready", () => {
  log("READY", `Logged in as ${client.user.tag}`);
  log("READY", `Spawn server  : ${TARGET_SERVER_ID}`);
  log("READY", `Command server: ${COMMAND_SERVER_ID}`);
  log("READY", `Category      : ${CATEGORY_ID || "⚠️  NOT SET"}`);
  if (!CATEGORY_ID) console.warn("\n⚠️  CATEGORY_ID not set — bot will not catch.\n");
});

client.on("messageCreate", async (message) => {
  try {
    if (!message.guild) return;
    const guildId    = message.guild.id;
    const isTarget   = guildId === TARGET_SERVER_ID;
    const isCommand  = guildId === COMMAND_SERVER_ID;
    if (!isTarget && !isCommand) return;

    const rawContent = message.content || "";

    // ── Management commands — both servers ────────────────────────────────────
    if (await handleCommand(rawContent)) return;

    // ── Resume trigger — both servers ─────────────────────────────────────────
    if (rawContent.includes(`<@${POKETWO_BOT_ID}> inc r all -y`)) {
      if (isPaused) { isPaused = false; log("RESUME", "Bot resumed"); }
      return;
    }

    // ── Everything below: target server only ──────────────────────────────────
    if (!isTarget) return;

    // ── Category gate ────────────────────────────────────────────────────────
    if (CATEGORY_ID && message.channel.parentId !== CATEGORY_ID) return;

    // Track the most recently active category channel (used by !add)
    daycare.activeChannel = message.channel;

    // ── Poketwo messages ─────────────────────────────────────────────────────
    if (message.author.id === POKETWO_BOT_ID) {
      const lower = rawContent.toLowerCase();

      // 1. Daycare confirmation button
      if (isDaycareConfirmation(message) && daycare.confirmExpected > 0) {
        await clickDaycareConfirm(message);
        return;
      }

      // 2. Egg produced
      if (isEggProducedMessage(lower)) {
        daycare.eggCount++;
        log("DAYCARE", `Egg produced detected (×${daycare.eggCount}) in #${message.channel.name}`);
        if (!daycare.eggChannel) daycare.eggChannel = message.channel;
        if (daycare.eggTimer) clearTimeout(daycare.eggTimer);
        daycare.eggTimer = setTimeout(fireDaycareAdd, EGG_COLLECT_WINDOW_MS);
        return;
      }

      // 3. Verification — pause once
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

      // 4. Wrong Pokémon name — edit catch message to original English name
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

    // ── Spawn detection (other bots only) ─────────────────────────────────────
    if (!message.author.bot) return;
    if (isPaused) { log("PAUSED", `Spawn ignored in #${message.channel.name}`); return; }

    const pokemonName = extractPokemonName(message);
    if (!pokemonName) return;
    if (IGNORE_POKEMON.has(pokemonName)) { log("IGNORE", `Skipping: ${pokemonName}`); return; }

    const channelId = message.channel.id;
    if (lockedChannels.has(channelId)) { log("SKIP", `Locked — ignoring ${pokemonName}`); return; }
    if (catchQueue.some(i => i.channelId === channelId)) { log("SKIP", `Already queued — ignoring ${pokemonName}`); return; }

    lockedChannels.add(channelId);
    catchQueue.push({ channel: message.channel, pokemonName, channelId });
    log("QUEUE", `Queued: ${pokemonName} from #${message.channel.name} (size: ${catchQueue.length})`);
    processQueue();

  } catch (err) {
    log("ERROR", `messageCreate: ${err.message}`);
  }
});

client.on("error", err => log("ERROR", `Client: ${err.message}`));

// ─── Login ────────────────────────────────────────────────────────────────────

if (!TOKEN) { console.error("[FATAL] DISCORD_TOKEN not set"); process.exit(1); }

log("START", "Connecting...");
client.login(TOKEN).catch(err => { console.error(`[FATAL] Login failed: ${err.message}`); process.exit(1); });
