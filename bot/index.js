/**
 * Pokétwo Self-Bot Catcher + Daycare Manager
 * Railway-friendly | Anti-detection | Queue-based catching
 *
 * Required env vars:
 *   DISCORD_TOKEN  — your Discord account token
 *   CATEGORY_ID    — the category ID to watch for spawns
 *
 * Hardcoded server: 1437578148236754947
 *
 * Daycare commands (type in any channel in the server):
 *   !male  <id1> <id2> ...   — set the male   Pokémon ID queue
 *   !female <id1> <id2> ...  — set the female  Pokémon ID queue
 */

const { Client } = require("discord.js-selfbot-v13");
const { resolveCatchName } = require("./aliases");

// ─── Config ──────────────────────────────────────────────────────────────────

const TOKEN      = process.env.DISCORD_TOKEN;
const CATEGORY_ID = process.env.CATEGORY_ID;

const TARGET_SERVER_ID = "1437578148236754947";
const POKETWO_BOT_ID   = "716390085896962058";

// Delay before the FIRST catch in a batch (ms).
const MIN_CATCH_DELAY_MS = 1500;
const MAX_CATCH_DELAY_MS = 3500;

// Delay between consecutive queued catches (ms).
// All 6 channels spawn simultaneously every 20s → must catch all 6 within window.
const MIN_INTER_CATCH_DELAY_MS = 800;
const MAX_INTER_CATCH_DELAY_MS = 1800;

// How long to lock a channel after catching (ms).
const CHANNEL_LOCK_DURATION_MS = 8000;

// How long to remember a sent catch message for wrong-name fallback (ms).
const WRONG_NAME_WINDOW_MS = 25000;

// How long to collect egg-produced messages before acting (ms).
// Both pairs can fire within this window, giving us an accurate egg count.
const EGG_COLLECT_WINDOW_MS = 2500;

// How long after sending dc a to auto-click Poketwo confirmation buttons (ms).
// Poketwo sends one confirm button per Pokémon added (2 per pair).
const DAYCARE_CONFIRM_WINDOW_MS = 20000;

// Pokemon names (lowercase) to silently ignore — never catch these.
const IGNORE_POKEMON = new Set([
  "absol",
]);

// ─── State ────────────────────────────────────────────────────────────────────

const catchQueue     = [];         // { channel, pokemonName, channelId }
const lockedChannels = new Set();  // channels locked after a catch

// Tracks the most recent catch attempt per channel for wrong-name retry.
// Map<channelId, { originalName, sentMsg, timer }>
const recentCatches = new Map();

// When true, no new catches are queued (verification or daycare in progress).
let isPaused = false;

let isProcessing = false;

// ─── Daycare state ────────────────────────────────────────────────────────────

const daycare = {
  maleIds:   [],   // queue of male   Pokémon IDs (strings), set via !male
  femaleIds: [],   // queue of female Pokémon IDs (strings), set via !female

  eggCount:    0,    // eggs detected in the current collection window
  eggTimer:    null, // debounce timer before firing dc a
  eggChannel:  null, // channel object where egg(s) were detected

  // Timestamp until which we auto-click any Poketwo button (for dc a confirms).
  confirmDeadline: 0,
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomDelay(min, max) {
  return sleep(randomInt(min, max));
}

function log(tag, msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [${tag}] ${msg}`);
}

// ─── Daycare helpers ──────────────────────────────────────────────────────────

/**
 * Returns true if the Poketwo message indicates a daycare egg was produced.
 */
function isEggProducedMessage(content) {
  const lower = content.toLowerCase();
  return (lower.includes("egg") && lower.includes("produced")) ||
         (lower.includes("egg") && lower.includes("laid"));
}

/**
 * Returns true if the Poketwo message is a daycare add confirmation (has buttons).
 */
function isDaycareConfirmation(message) {
  if (!message.components || message.components.length === 0) return false;
  const lower = (message.content || "").toLowerCase();
  // Poketwo's dc add confirmation asks "Do you want to add your Pokémon..."
  return lower.includes("daycare") || lower.includes("add your") || lower.includes("do you want");
}

/**
 * Fires the daycare add command after the egg collection window closes.
 * Handles 1 or 2 pairs depending on how many eggs were detected.
 */
async function fireDaycareAdd() {
  const eggs    = Math.min(daycare.eggCount, 2);
  const channel = daycare.eggChannel;

  // Reset egg state immediately so new eggs aren't double-counted
  daycare.eggCount   = 0;
  daycare.eggTimer   = null;
  daycare.eggChannel = null;

  if (!channel) {
    log("DAYCARE", "No channel recorded for egg event — skipping");
    return;
  }

  if (daycare.maleIds.length === 0 || daycare.femaleIds.length === 0) {
    log("DAYCARE", `Egg(s) detected (×${eggs}) but ID queue is empty — use !male / !female to set IDs`);
    return;
  }

  // Take up to `eggs` pairs from the front of each queue
  const ids = [];
  let pairsToAdd = 0;
  for (let i = 0; i < eggs; i++) {
    if (daycare.maleIds.length === 0 || daycare.femaleIds.length === 0) break;
    const m = daycare.maleIds.shift();
    const f = daycare.femaleIds.shift();
    ids.push(m, f);
    pairsToAdd++;
  }

  if (pairsToAdd === 0) {
    log("DAYCARE", "Not enough IDs for any pair — skipping");
    return;
  }

  log("DAYCARE", `${pairsToAdd} egg(s) detected — adding pair(s): ${ids.join(" ")} ` +
    `(${daycare.maleIds.length} male / ${daycare.femaleIds.length} female remaining)`);

  // Pause incense before touching daycare
  isPaused = true;
  await sleep(randomInt(800, 1500));
  await channel.send(`<@${POKETWO_BOT_ID}> inc p all -y`);
  log("DAYCARE", "Incense paused");

  await sleep(2000);

  // Send the daycare add command
  const cmd = `<@${POKETWO_BOT_ID}> dc a ${ids.join(" ")}`;
  await channel.send(cmd);
  log("DAYCARE", `Sent: ${cmd}`);

  // Open a window for auto-clicking Poketwo confirmation buttons.
  // Each Pokémon added gets its own confirm button → pairsToAdd × 2 buttons.
  daycare.confirmDeadline = Date.now() + DAYCARE_CONFIRM_WINDOW_MS;
  log("DAYCARE", `Waiting up to ${DAYCARE_CONFIRM_WINDOW_MS / 1000}s for ${pairsToAdd * 2} confirm button(s)`);
}

/**
 * Click the "Yes" button on a Poketwo daycare confirmation message.
 * Poketwo shows: [Yes] [Yes (buy XP blocker)] [No]
 * We want exactly the plain "Yes" button.
 */
async function clickDaycareConfirm(message) {
  try {
    // Find the plain "Yes" button — prefer exact label match, fall back to first enabled button
    let target = null;
    for (const row of message.components) {
      for (const comp of row.components) {
        if (comp.type !== "BUTTON" || comp.disabled) continue;
        const label = (comp.label || "").trim().toLowerCase();
        if (label === "yes") { target = comp; break; }
      }
      if (target) break;
    }
    // Fallback: first non-disabled button
    if (!target) {
      for (const row of message.components) {
        target = row.components?.find(c => c.type === "BUTTON" && !c.disabled);
        if (target) break;
      }
    }

    if (!target?.customId) {
      log("DAYCARE", "No clickable button found on confirmation message");
      return;
    }

    await sleep(randomInt(600, 1400));
    await message.clickButton(target.customId);
    log("DAYCARE", `Clicked "${target.label}" (${target.customId}) in #${message.channel.name}`);
  } catch (err) {
    log("DAYCARE", `Failed to click confirm button: ${err.message}`);
  }
}

// ─── Queue processor ─────────────────────────────────────────────────────────

async function processQueue() {
  if (isProcessing || catchQueue.length === 0) return;
  isProcessing = true;

  let firstInBatch = true;

  while (catchQueue.length > 0) {
    const { channel, pokemonName, channelId } = catchQueue.shift();

    log("CATCH", `Processing: ${pokemonName} in #${channel.name} (${catchQueue.length} remaining)`);

    // First catch gets full human reaction delay; subsequent catches just need
    // a short tab-switch jitter since the inter-catch delay already ran.
    if (firstInBatch) {
      await randomDelay(MIN_CATCH_DELAY_MS, MAX_CATCH_DELAY_MS);
      firstInBatch = false;
    } else {
      await randomDelay(400, 1200);
    }

    try {
      await channel.sendTyping();
      await sleep(randomInt(400, 900));

      const catchName = resolveCatchName(pokemonName);
      const sentMsg   = await channel.send(`<@${POKETWO_BOT_ID}> c ${catchName}`);
      log("CAUGHT", `${pokemonName} → ${catchName} in #${channel.name}`);

      // Store sent message + original name for wrong-name fallback.
      // Only needed when we used an alias (if no alias, English name was already sent).
      if (catchName.toLowerCase() !== pokemonName.toLowerCase()) {
        const prev = recentCatches.get(channelId);
        if (prev) clearTimeout(prev.timer);
        const timer = setTimeout(() => recentCatches.delete(channelId), WRONG_NAME_WINDOW_MS);
        recentCatches.set(channelId, { originalName: pokemonName, sentMsg, timer });
        log("TRACK", `Tracking wrong-name fallback for ${pokemonName} → ${catchName}`);
      }
    } catch (err) {
      log("ERROR", `Failed to catch ${pokemonName}: ${err.message}`);
    }

    // Lock channel so we don't re-queue the same spawn
    lockedChannels.add(channelId);
    setTimeout(() => {
      lockedChannels.delete(channelId);
      log("UNLOCK", `Channel ${channelId} unlocked`);
    }, CHANNEL_LOCK_DURATION_MS);

    if (catchQueue.length > 0) {
      log("QUEUE", `${catchQueue.length} pokemon waiting — pausing before next catch`);
      await randomDelay(MIN_INTER_CATCH_DELAY_MS, MAX_INTER_CATCH_DELAY_MS);
    }
  }

  isProcessing = false;
}

// ─── Pokemon name extractor ───────────────────────────────────────────────────

function extractPokemonName(message) {
  const sources = [message.content || ""];
  for (const embed of message.embeds) {
    if (embed.title)       sources.push(embed.title);
    if (embed.description) sources.push(embed.description);
  }
  for (const text of sources) {
    const match = text.match(/\*\*([A-Za-z][A-Za-z\s'.\u2019-]{0,30})\*\*/);
    if (match) {
      const name      = match[1].trim();
      const wordCount = name.split(/\s+/).length;
      if (wordCount >= 1 && wordCount <= 4 && /^[A-Za-z][A-Za-z\s'.\u2019-]+$/.test(name)) {
        return name.toLowerCase();
      }
    }
  }
  return null;
}

// ─── Poketwo detectors ────────────────────────────────────────────────────────

function isVerificationMessage(message) {
  const content   = (message.content || "").toLowerCase();
  const hasLink   = /https?:\/\/\S+/.test(message.content || "");
  const embedText = message.embeds
    .map((e) => [e.title || "", e.description || ""].join(" "))
    .join(" ")
    .toLowerCase();
  const verifyKeywords = ["verify", "captcha", "are you a bot", "human verification", "anti-bot"];
  const matchesKeyword =
    verifyKeywords.some((kw) => content.includes(kw)) ||
    verifyKeywords.some((kw) => embedText.includes(kw));
  return hasLink && matchesKeyword;
}

function isWrongNameMessage(content) {
  const lower = content.toLowerCase();
  return (
    lower.includes("that is the wrong") ||
    lower.includes("that's the wrong")  ||
    lower.includes("wrong pokémon")     ||
    lower.includes("wrong pokemon")     ||
    lower.includes("incorrect pokémon") ||
    lower.includes("incorrect pokemon")
  );
}

// ─── Client setup ────────────────────────────────────────────────────────────

const client = new Client({ checkUpdate: false });

client.on("ready", () => {
  log("READY", `Logged in as ${client.user.tag}`);
  log("READY", `Target server : ${TARGET_SERVER_ID}`);
  log("READY", `Category filter: ${CATEGORY_ID || "⚠️  NOT SET"}`);
  if (!CATEGORY_ID) {
    console.warn("\n⚠️  WARNING: CATEGORY_ID is not set. Bot will NOT catch until you set it.\n");
  }
  log("READY", "Daycare queues empty — use !male / !female to set IDs");
});

client.on("messageCreate", async (message) => {
  try {
    // ── Server gate ──────────────────────────────────────────────────────────
    if (!message.guild || message.guild.id !== TARGET_SERVER_ID) return;

    const rawContent = message.content || "";

    // ── Daycare !male / !female commands (from any user, any channel) ─────────
    if (rawContent.startsWith("!male ") || rawContent === "!male") {
      const ids = rawContent.replace(/^!male\s*/, "").trim().split(/\s+/).filter(s => /^\d+$/.test(s));
      daycare.maleIds = ids;
      log("DAYCARE", `Male queue set: [${ids.join(", ")}] (${ids.length} IDs)`);
      return;
    }
    if (rawContent.startsWith("!female ") || rawContent === "!female") {
      const ids = rawContent.replace(/^!female\s*/, "").trim().split(/\s+/).filter(s => /^\d+$/.test(s));
      daycare.femaleIds = ids;
      log("DAYCARE", `Female queue set: [${ids.join(", ")}] (${ids.length} IDs)`);
      return;
    }
    if (rawContent === "!clearid") {
      const mCount = daycare.maleIds.length;
      const fCount = daycare.femaleIds.length;
      daycare.maleIds   = [];
      daycare.femaleIds = [];
      log("DAYCARE", `All IDs cleared (removed ${mCount} male, ${fCount} female)`);
      return;
    }

    // ── Resume command — works from any channel in the server ─────────────────
    if (rawContent.includes(`<@${POKETWO_BOT_ID}> inc r all -y`)) {
      if (isPaused) {
        isPaused = false;
        log("RESUME", "Bot resumed — catching is active again");
      }
      return;
    }

    // ── Category gate ────────────────────────────────────────────────────────
    if (CATEGORY_ID && message.channel.parentId !== CATEGORY_ID) return;

    // ── Poketwo message handlers ─────────────────────────────────────────────
    if (message.author.id === POKETWO_BOT_ID) {
      const content = rawContent;
      const lower   = content.toLowerCase();

      // 1. Daycare confirmation button — click it if within the confirm window
      if (isDaycareConfirmation(message) && Date.now() < daycare.confirmDeadline) {
        await clickDaycareConfirm(message);
        // Check if this was the last confirmation — if deadline is near expiry
        // after the last click, send inc r all -y to resume
        const remaining = daycare.confirmDeadline - Date.now();
        if (remaining < DAYCARE_CONFIRM_WINDOW_MS - 1000) {
          // At least one click has happened; schedule resume after a short grace period
          // so any remaining buttons are still caught
          setTimeout(async () => {
            if (Date.now() >= daycare.confirmDeadline) {
              // Deadline passed — resume now
              await message.channel.send(`<@${POKETWO_BOT_ID}> inc r all -y`);
              log("DAYCARE", "All confirmations done — sent inc r all -y");
            }
          }, DAYCARE_CONFIRM_WINDOW_MS - remaining + 1500);
        }
        return;
      }

      // 2. Egg produced — start collection window
      if (isEggProducedMessage(lower)) {
        daycare.eggCount++;
        log("DAYCARE", `Egg produced detected (count=${daycare.eggCount}) in #${message.channel.name}`);

        // Record channel (use first detection channel)
        if (!daycare.eggChannel) daycare.eggChannel = message.channel;

        // Start / reset the collection debounce timer
        if (daycare.eggTimer) clearTimeout(daycare.eggTimer);
        daycare.eggTimer = setTimeout(fireDaycareAdd, EGG_COLLECT_WINDOW_MS);
        return;
      }

      // 3. Verification — send once, then pause all catching until resume cmd
      if (isVerificationMessage(message)) {
        if (!isPaused) {
          log("VERIFY", "Verification detected — sending inc p all -y and pausing bot");
          await sleep(randomInt(1000, 3000));
          await message.channel.send(`<@${POKETWO_BOT_ID}> inc p all -y`);
          isPaused = true;
          log("PAUSED", `Bot paused. Send '<@${POKETWO_BOT_ID}> inc r all -y' to resume.`);
        } else {
          log("VERIFY", "Verification detected but bot is already paused — ignoring");
        }
        return;
      }

      // 4. Wrong pokemon name — edit catch message to use original English name
      if (isWrongNameMessage(lower)) {
        const channelId = message.channel.id;
        const tracked   = recentCatches.get(channelId);
        if (tracked) {
          const { originalName, sentMsg, timer } = tracked;
          clearTimeout(timer);
          recentCatches.delete(channelId);
          log("WRONG", `Wrong name in #${message.channel.name} — editing to: ${originalName}`);
          await sleep(randomInt(600, 1500));
          await sentMsg.edit(`<@${POKETWO_BOT_ID}> c ${originalName}`);
          log("RETRY", `Edited catch message to: ${originalName}`);
        } else {
          log("WRONG", `Wrong name in #${message.channel.name} but no tracked catch`);
        }
        return;
      }

      return;
    }

    // ── Spawn detection (only from bots, not self) ───────────────────────────
    if (!message.author.bot) return;

    // Skip all catches while paused
    if (isPaused) {
      log("PAUSED", `Spawn ignored (bot paused) in #${message.channel.name}`);
      return;
    }

    const pokemonName = extractPokemonName(message);
    if (!pokemonName) return;

    if (IGNORE_POKEMON.has(pokemonName.toLowerCase())) {
      log("IGNORE", `Skipping ignored pokemon: ${pokemonName}`);
      return;
    }

    const channelId = message.channel.id;

    if (lockedChannels.has(channelId)) {
      log("SKIP", `Channel ${channelId} locked — ignoring ${pokemonName}`);
      return;
    }

    const alreadyQueued = catchQueue.some((item) => item.channelId === channelId);
    if (alreadyQueued) {
      log("SKIP", `Channel ${channelId} already queued — ignoring duplicate ${pokemonName}`);
      return;
    }

    lockedChannels.add(channelId);
    catchQueue.push({ channel: message.channel, pokemonName, channelId });
    log("QUEUE", `Queued: ${pokemonName} from #${message.channel.name} (queue size: ${catchQueue.length})`);

    processQueue();
  } catch (err) {
    log("ERROR", `Unhandled error in messageCreate: ${err.message}`);
  }
});

client.on("error", (err) => {
  log("ERROR", `Client error: ${err.message}`);
});

// ─── Login ────────────────────────────────────────────────────────────────────

if (!TOKEN) {
  console.error("[FATAL] DISCORD_TOKEN environment variable is not set. Exiting.");
  process.exit(1);
}

log("START", "Connecting to Discord...");
client.login(TOKEN).catch((err) => {
  console.error(`[FATAL] Login failed: ${err.message}`);
  process.exit(1);
});
