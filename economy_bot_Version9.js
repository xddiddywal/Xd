/**
 * economy_bot.js
 *
 * Full-featured Discord economy bot (Node.js, discord.js v14) with:
 * - Prefix and Slash command support (both enabled)
 * - Balance, Work (cooldown), Inventory, Leaderboard
 * - Shop (always-available) items and Timed Store items (random restock)
 * - Per-item media (image/gif/video), rarity, per-user purchase limits
 * - Trading system with propose / accept / reject / list
 * - Admin commands (guild owner only) to manage items and server settings
 *
 * Setup:
 * 1. npm install discord.js @discordjs/builders dotenv
 * 2. Create .env file with BOT_TOKEN=your_token_here
 * 3. node economy_bot.js
 *
 * Notes:
 * - Slash commands are registered per-guild on ready.
 * - Persistent data stored in data.json next to this file.
 * - Keep your BOT_TOKEN secret and do not commit .env.
 */

const { Client, GatewayIntentBits, EmbedBuilder } = require('discord.js');
const { SlashCommandBuilder } = require('@discordjs/builders');
require('dotenv').config();
const fs = require('fs');

const DATA_FILE = 'data.json';
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]
});

// ----------------- Persistence helpers -----------------
function loadData() {
  if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, JSON.stringify({}));
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE));
  } catch (err) {
    console.error('Failed to parse data.json, resetting file.', err);
    fs.writeFileSync(DATA_FILE, JSON.stringify({}));
    return {};
  }
}
function saveData(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}
function getGuildConfig(guildId) {
  const data = loadData();
  const key = `guild_${guildId}`;
  if (!data[key]) {
    data[key] = {
      minWage: 50,
      maxWage: 300,
      cooldown: 60,
      prefix: '!',
      currency: '💰',
      shopItems: {},    // name -> { price, description, purchaseLimit, rarity, media }
      storeItems: {}    // name -> { price, storeMinMinutes, storeMaxMinutes, storeActiveMinutes, inStock, stockEnd, purchaseLimit, rarity, media }
    };
    saveData(data);
  }
  return data[key];
}
function setGuildConfig(guildId, config) {
  const data = loadData();
  data[`guild_${guildId}`] = config;
  saveData(data);
}
function getUserData(userId) {
  const data = loadData();
  if (!data[userId]) {
    data[userId] = { balance: 0, inventory: [], lastWork: 0 };
    saveData(data);
  }
  return data[userId];
}
function updateUserData(userId, key, value) {
  const data = loadData();
  if (!data[userId]) data[userId] = { balance: 0, inventory: [], lastWork: 0 };
  data[userId][key] = value;
  saveData(data);
}

// ----------------- Trades persistence helpers -----------------
function loadTrades() {
  const data = loadData();
  if (!data.pendingTrades) data.pendingTrades = {};
  return data.pendingTrades;
}
function saveTrades(trades) {
  const data = loadData();
  data.pendingTrades = trades;
  saveData(data);
}
function createTrade(tradeObj) {
  const trades = loadTrades();
  const id = `t${Date.now().toString(36)}${Math.floor(Math.random()*9000+1000).toString(36)}`;
  trades[id] = { ...tradeObj, id };
  saveTrades(trades);
  return trades[id];
}
function getTrade(id) {
  const trades = loadTrades();
  return trades[id] || null;
}
function updateTrade(id, patch) {
  const trades = loadTrades();
  if (!trades[id]) return null;
  trades[id] = { ...trades[id], ...patch };
  saveTrades(trades);
  return trades[id];
}
function deleteTrade(id) {
  const trades = loadTrades();
  if (!trades[id]) return false;
  delete trades[id];
  saveTrades(trades);
  return true;
}

// ----------------- Media helpers -----------------
const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
const VIDEO_EXTS = ['.mp4', '.webm', '.mov', '.mkv'];
function inferMediaType(url) {
  if (!url || typeof url !== 'string') return null;
  const u = url.split('?')[0].toLowerCase();
  for (const ext of IMAGE_EXTS) if (u.endsWith(ext)) return 'image';
  for (const ext of VIDEO_EXTS) if (u.endsWith(ext)) return 'video';
  if (u.includes('.gif')) return 'image';
  return 'image';
}

// ----------------- Rarity & store timers -----------------
const RARITY_MULTIPLIER = { common: 1, uncommon: 1.1, rare: 1.5, epic: 2, legendary: 3 };
const ALLOWED_RARITIES = Object.keys(RARITY_MULTIPLIER);
const storeTimers = {}; // storeTimers[guildId][itemName] = timeoutId
function ensureTimersForGuild(guildId) { if (!storeTimers[guildId]) storeTimers[guildId] = {}; }

function scheduleRestockForItem(guildId, itemName) {
  ensureTimersForGuild(guildId);
  const cfg = getGuildConfig(guildId);
  const item = cfg.storeItems[itemName];
  if (!item) return;

  if (item.inStock) {
    const now = Date.now();
    const timeLeft = item.stockEnd - now;
    if (timeLeft > 0) {
      if (storeTimers[guildId][itemName]) clearTimeout(storeTimers[guildId][itemName]);
      storeTimers[guildId][itemName] = setTimeout(() => endStockForItem(guildId, itemName), timeLeft);
    } else {
      endStockForItem(guildId, itemName);
    }
    return;
  }

  const rarity = (item.rarity || 'common').toLowerCase();
  const mult = RARITY_MULTIPLIER[rarity] || 1;
  const minMs = (item.storeMinMinutes || 10) * 60 * 1000 * mult;
  const maxMs = (item.storeMaxMinutes || 20) * 60 * 1000 * mult;
  const restockMs = Math.max(0, Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs);

  if (storeTimers[guildId][itemName]) clearTimeout(storeTimers[guildId][itemName]);
  storeTimers[guildId][itemName] = setTimeout(() => startStockForItem(guildId, itemName), restockMs);
}

function startStockForItem(guildId, itemName) {
  const cfg = getGuildConfig(guildId);
  const item = cfg.storeItems[itemName];
  if (!item) return;

  item.inStock = true;
  item.stockEnd = Date.now() + (item.storeActiveMinutes || 5) * 60 * 1000;
  setGuildConfig(guildId, cfg);

  ensureTimersForGuild(guildId);
  if (storeTimers[guildId][itemName]) clearTimeout(storeTimers[guildId][itemName]);
  storeTimers[guildId][itemName] = setTimeout(() => endStockForItem(guildId, itemName), (item.storeActiveMinutes || 5) * 60 * 1000);

  // Optional: announce in system channel if you want (left out)
}

function endStockForItem(guildId, itemName) {
  const cfg = getGuildConfig(guildId);
  const item = cfg.storeItems[itemName];
  if (!item) return;
  item.inStock = false;
  item.stockEnd = 0;
  setGuildConfig(guildId, cfg);
  scheduleRestockForItem(guildId, itemName);
}
function setupAllStoreTimersForGuild(guildId) {
  const cfg = getGuildConfig(guildId);
  const items = cfg.storeItems || {};
  Object.keys(items).forEach(itemName => scheduleRestockForItem(guildId, itemName));
}

// ----------------- Trade helpers -----------------
function now() { return Date.now(); }
function ensureUserHasItems(userData, items) {
  if (!items || !items.length) return true;
  const counts = (userData.inventory || []).reduce((acc, it) => { acc[it] = (acc[it] || 0) + 1; return acc; }, {});
  for (const item of items) {
    const have = counts[item] || 0;
    if (have <= 0) return false;
    counts[item] -= 1;
  }
  return true;
}
function removeItemsFromUser(userData, items) {
  if (!items || !items.length) return true;
  for (const item of items) {
    const idx = userData.inventory.indexOf(item);
    if (idx === -1) return false;
    userData.inventory.splice(idx, 1);
  }
  return true;
}
function addItemsToUser(userData, items) {
  if (!items || !items.length) return;
  for (const item of items) userData.inventory.push(item);
}

// ----------------- Slash command definitions -----------------
const baseCommands = [
  new SlashCommandBuilder().setName('balance').setDescription('Show your balance'),
  new SlashCommandBuilder().setName('work').setDescription('Work to earn coins (has cooldown)'),
  new SlashCommandBuilder().setName('inventory').setDescription('Show your inventory'),
  new SlashCommandBuilder().setName('leaderboard').setDescription('Show top 5 richest users'),
  new SlashCommandBuilder()
    .setName('buy')
    .setDescription('Buy an item (shop item, store item when in stock, or regular item)')
    .addStringOption(opt => opt.setName('item').setDescription('Item name').setRequired(true)),
  new SlashCommandBuilder()
    .setName('store')
    .setDescription('See store status or a specific store item')
    .addStringOption(opt => opt.setName('item').setDescription('Optional store item name')),
  new SlashCommandBuilder().setName('listitems').setDescription('List always-available shop items'),
  new SlashCommandBuilder().setName('liststoreitems').setDescription('List timed store items and settings'),
  new SlashCommandBuilder().setName('help').setDescription('Show help for bot commands'),
];

// Trading command with subcommands
const tradeCommand = new SlashCommandBuilder()
  .setName('trade')
  .setDescription('Trade items or money with another user')
  .addSubcommand(s => s
    .setName('propose')
    .setDescription('Propose a trade to a user')
    .addUserOption(o => o.setName('target').setDescription('User to trade with').setRequired(true))
    .addStringOption(o => o.setName('offer_item').setDescription('Item name you offer'))
    .addIntegerOption(o => o.setName('offer_money').setDescription('Coins you offer'))
    .addStringOption(o => o.setName('request_item').setDescription('Item name you request'))
    .addIntegerOption(o => o.setName('request_money').setDescription('Coins you request'))
    .addIntegerOption(o => o.setName('expiry').setDescription('Expiry in minutes (default 60)')))
  .addSubcommand(s => s
    .setName('accept')
    .setDescription('Accept a pending trade')
    .addStringOption(o => o.setName('trade_id').setDescription('Trade ID to accept').setRequired(true)))
  .addSubcommand(s => s
    .setName('reject')
    .setDescription('Reject a pending trade')
    .addStringOption(o => o.setName('trade_id').setDescription('Trade ID to reject').setRequired(true)))
  .addSubcommand(s => s
    .setName('list')
    .setDescription('List your incoming/outgoing pending trades')
    .addStringOption(o => o.setName('type').setDescription('incoming or outgoing').addChoices({ name: 'incoming', value: 'incoming' }, { name: 'outgoing', value: 'outgoing' })));

const adminCommands = [
  // setitem (attachment supported)
  new SlashCommandBuilder()
    .setName('setitem')
    .setDescription('Create or update a shop item (always available)')
    .addStringOption(o => o.setName('name').setDescription('Item name').setRequired(true))
    .addIntegerOption(o => o.setName('price').setDescription('Price in coins').setRequired(true))
    .addStringOption(o => o.setName('description').setDescription('Description').setRequired(false))
    .addAttachmentOption(o => o.setName('media').setDescription('Attachment (image/gif/video)').setRequired(false)),
  new SlashCommandBuilder()
    .setName('removeitem')
    .setDescription('Remove a shop item')
    .addStringOption(o => o.setName('name').setDescription('Item name').setRequired(true)),
  new SlashCommandBuilder()
    .setName('setitemlimit')
    .setDescription('Set per-user purchase limit for a shop item (0 = unlimited)')
    .addStringOption(o => o.setName('name').setDescription('Item name').setRequired(true))
    .addIntegerOption(o => o.setName('limit').setDescription('Limit').setRequired(true)),
  new SlashCommandBuilder()
    .setName('setitemrarity')
    .setDescription('Set rarity for a shop item')
    .addStringOption(o => o.setName('name').setDescription('Item name').setRequired(true))
    .addStringOption(o => {
      let opt = o.setName('rarity').setDescription('Rarity').setRequired(true);
      ALLOWED_RARITIES.forEach(r => opt.addChoices({ name: r, value: r }));
      return opt;
    }),

  // store item admin
  new SlashCommandBuilder()
    .setName('setstoreitem')
    .setDescription('Create or update a timed store item')
    .addStringOption(o => o.setName('name').setDescription('Item name').setRequired(true))
    .addIntegerOption(o => o.setName('price').setDescription('Price in coins').setRequired(true))
    .addAttachmentOption(o => o.setName('media').setDescription('Attachment (image/gif/video)').setRequired(false)),
  new SlashCommandBuilder()
    .setName('setstoretiming')
    .setDescription('Set restock interval (min, max) and active time in minutes for a store item')
    .addStringOption(o => o.setName('name').setDescription('Item name').setRequired(true))
    .addIntegerOption(o => o.setName('min').setDescription('Min minutes between restocks').setRequired(true))
    .addIntegerOption(o => o.setName('max').setDescription('Max minutes between restocks').setRequired(true))
    .addIntegerOption(o => o.setName('stockmins').setDescription('Minutes item stays in stock').setRequired(true)),
  new SlashCommandBuilder()
    .setName('setstorelimit')
    .setDescription('Set per-user purchase limit for a store item (0 = unlimited)')
    .addStringOption(o => o.setName('name').setDescription('Item name').setRequired(true))
    .addIntegerOption(o => o.setName('limit').setDescription('Limit').setRequired(true)),
  new SlashCommandBuilder()
    .setName('setstorerearity')
    .setDescription('Set rarity for a store item')
    .addStringOption(o => o.setName('name').setDescription('Item name').setRequired(true))
    .addStringOption(o => {
      let opt = o.setName('rarity').setDescription('Rarity').setRequired(true);
      ALLOWED_RARITIES.forEach(r => opt.addChoices({ name: r, value: r }));
      return opt;
    }),
  new SlashCommandBuilder()
    .setName('removestoreitem')
    .setDescription('Remove a timed store item')
    .addStringOption(o => o.setName('name').setDescription('Item name').setRequired(true)),

  // server settings
  new SlashCommandBuilder()
    .setName('setwage')
    .setDescription('Set min and max earnings for /work')
    .addIntegerOption(o => o.setName('min').setDescription('Minimum wage').setRequired(true))
    .addIntegerOption(o => o.setName('max').setDescription('Maximum wage').setRequired(true)),
  new SlashCommandBuilder()
    .setName('setcooldown')
    .setDescription('Set cooldown (seconds) for /work')
    .addIntegerOption(o => o.setName('seconds').setDescription('Cooldown seconds').setRequired(true)),
  new SlashCommandBuilder()
    .setName('setcurrency')
    .setDescription('Set the currency symbol for the server')
    .addStringOption(o => o.setName('symbol').setDescription('Currency symbol or text').setRequired(true)),

].map(c => c.toJSON());

const commands = [
  ...baseCommands.map(c => c.toJSON()),
  tradeCommand.toJSON(),
  ...adminCommands
];

// ----------------- Register slash commands per-guild on ready -----------------
client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag}`);

  // restore store timers for persisted guilds
  const data = loadData();
  Object.keys(data).filter(k => k.startsWith('guild_')).forEach(k => {
    const guildId = k.replace('guild_', '');
    try { setupAllStoreTimersForGuild(guildId); } catch (e) { /* ignore */ }
  });

  // Register slash commands per guild (ok for small/medium bots)
  for (const guild of client.guilds.cache.values()) {
    try {
      await guild.commands.set(commands);
      console.log(`Registered commands for guild ${guild.id}`);
    } catch (err) {
      console.error('Failed to register commands for guild', guild.id, err);
    }
  }
});

// ----------------- Core logic used by both handlers -----------------
async function performBuy(guildId, buyerId, itemName) {
  const cfg = getGuildConfig(guildId);
  const buyer = getUserData(buyerId);
  const shopKey = Object.keys(cfg.shopItems || {}).find(k => k.toLowerCase() === itemName.toLowerCase());
  if (shopKey) {
    const it = cfg.shopItems[shopKey];
    const price = it.price || 0;
    const limit = it.purchaseLimit || 0;
    const owned = (buyer.inventory || []).filter(i => i === shopKey).length;
    if (limit > 0 && owned >= limit) return { ok: false, message: `Purchase limit reached for "${shopKey}". You have ${owned}/${limit}.` };
    if (buyer.balance < price) return { ok: false, message: `Not enough coins. Need ${cfg.currency}${price}.` };
    buyer.balance -= price;
    buyer.inventory.push(shopKey);
    updateUserData(buyerId, 'balance', buyer.balance);
    updateUserData(buyerId, 'inventory', buyer.inventory);
    return { ok: true, message: `Bought ${shopKey} for ${cfg.currency}${price}.` };
  }

  const storeKey = Object.keys(cfg.storeItems || {}).find(k => k.toLowerCase() === itemName.toLowerCase());
  if (storeKey) {
    const it = cfg.storeItems[storeKey];
    const price = it.price || 0;
    const limit = it.purchaseLimit || 0;
    const owned = (buyer.inventory || []).filter(i => i === storeKey).length;
    if (!it.inStock) return { ok: false, message: `"${storeKey}" is not in stock.` };
    if (limit > 0 && owned >= limit) return { ok: false, message: `Purchase limit reached for "${storeKey}". You have ${owned}/${limit}.` };
    if (buyer.balance < price) return { ok: false, message: `Not enough coins. Need ${cfg.currency}${price}.` };
    buyer.balance -= price;
    buyer.inventory.push(storeKey);
    updateUserData(buyerId, 'balance', buyer.balance);
    updateUserData(buyerId, 'inventory', buyer.inventory);
    return { ok: true, message: `Bought ${storeKey} for ${cfg.currency}${price}.` };
  }

  // fallback default item purchase
  const price = 100;
  if (buyer.balance < price) return { ok: false, message: `Not enough coins. Need ${cfg.currency}${price}.` };
  buyer.balance -= price;
  buyer.inventory.push(itemName);
  updateUserData(buyerId, 'balance', buyer.balance);
  updateUserData(buyerId, 'inventory', buyer.inventory);
  return { ok: true, message: `Bought ${itemName} for ${cfg.currency}${price}.` };
}

// ----------------- Interaction (slash) handler -----------------
client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  const cmd = interaction.commandName;
  const guild = interaction.guild;
  if (!guild) return interaction.reply({ content: 'This command only works in a server.', ephemeral: true });
  const guildId = guild.id;
  const cfg = getGuildConfig(guildId);
  const userId = interaction.user.id;
  let userData = getUserData(userId);
  const isOwner = (interaction.member && interaction.member.user && interaction.member.user.id === guild.ownerId);

  try {
    // Basic commands
    if (cmd === 'balance') {
      userData = getUserData(userId);
      return interaction.reply({ content: `You have ${cfg.currency} ${userData.balance} coins.` });
    }

    if (cmd === 'work') {
      userData = getUserData(userId);
      const nowTs = Date.now();
      if (nowTs - (userData.lastWork || 0) < (cfg.cooldown || 60) * 1000) {
        const wait = Math.ceil(((cfg.cooldown || 60) * 1000 - (nowTs - (userData.lastWork || 0))) / 1000);
        return interaction.reply({ content: `⏳ On cooldown! Wait ${wait}s.`, ephemeral: true });
      }
      const min = cfg.minWage || 50;
      const max = cfg.maxWage || 300;
      const earnings = Math.floor(Math.random() * (max - min + 1)) + min;
      userData.balance += earnings;
      userData.lastWork = nowTs;
      updateUserData(userId, 'balance', userData.balance);
      updateUserData(userId, 'lastWork', userData.lastWork);
      return interaction.reply({ content: `You worked and earned ${cfg.currency} ${earnings} coins!` });
    }

    if (cmd === 'inventory') {
      userData = getUserData(userId);
      const items = userData.inventory || [];
      if (!items.length) return interaction.reply({ content: 'Your inventory is empty.', ephemeral: true });
      const counts = items.reduce((acc, it) => { acc[it] = (acc[it] || 0) + 1; return acc; }, {});
      const list = Object.entries(counts).map(([k, v]) => `${k} x${v}`).join('\n');
      return interaction.reply({ content: `Your inventory:\n${list}`, ephemeral: true });
    }

    if (cmd === 'buy') {
      const item = interaction.options.getString('item', true).trim();
      const result = await performBuy(guildId, userId, item);
      return interaction.reply({ content: result.message, ephemeral: !result.ok ? true : false });
    }

    if (cmd === 'leaderboard') {
      const data = loadData();
      const sorted = Object.entries(data)
        .filter(([k]) => !k.startsWith('guild_'))
        .sort((a, b) => (b[1].balance || 0) - (a[1].balance || 0))
        .slice(0, 5);
      const embed = new EmbedBuilder().setTitle('Leaderboard').setColor(0xFFD700);
      let idx = 1;
      for (const [uId, info] of sorted) {
        const user = await client.users.fetch(uId).catch(() => null);
        const name = user ? user.tag : `UserID: ${uId}`;
        embed.addFields({ name: `${idx}. ${name}`, value: `${cfg.currency}${info.balance}`, inline: false });
        idx++;
      }
      return interaction.reply({ embeds: [embed] });
    }

    if (cmd === 'store') {
      const itemOpt = interaction.options.getString('item');
      const nowTs = Date.now();
      if (!itemOpt) {
        const items = cfg.storeItems || {};
        if (!Object.keys(items).length) {
          const embed = new EmbedBuilder().setTitle('Store Status').setColor(0x00BFFF).setDescription('No timed store items configured.');
          return interaction.reply({ embeds: [embed] });
        }
        const embeds = [];
        for (const name of Object.keys(items).slice(0, 10)) {
          const it = items[name];
          const rarity = (it.rarity || 'common').toLowerCase();
          const limitText = (it.purchaseLimit && it.purchaseLimit > 0) ? `Limit: ${it.purchaseLimit}` : 'Limit: none';
          const embed = new EmbedBuilder().setTitle(name).setColor(0x00BFFF).setDescription(`${cfg.currency}${it.price} — (${rarity})\n${limitText}`);
          if (it.inStock && it.stockEnd > nowTs) {
            const minsLeft = Math.ceil((it.stockEnd - nowTs) / 60000);
            embed.addFields({ name: 'Status', value: `🟢 In stock for ${minsLeft} more minute(s).`, inline: false });
          } else {
            embed.addFields({ name: 'Status', value: `🔴 Out of stock. Restocks every ${it.storeMinMinutes}-${it.storeMaxMinutes} mins (rarity applied) and stays ${it.storeActiveMinutes} mins.`, inline: false });
          }
          if (it.media && it.media.url) {
            if (it.media.type === 'image') embed.setThumbnail(it.media.url);
            else embed.addFields({ name: 'Media', value: it.media.url, inline: false });
          }
          embeds.push(embed);
        }
        return interaction.reply({ embeds, ephemeral: false });
      } else {
        const key = Object.keys(cfg.storeItems || {}).find(k => k.toLowerCase() === itemOpt.toLowerCase());
        if (!key) return interaction.reply({ content: `No timed store item named "${itemOpt}" configured.`, ephemeral: true });
        const it = cfg.storeItems[key];
        const rarity = (it.rarity || 'common').toLowerCase();
        const nowTs2 = Date.now();
        const limitText = (it.purchaseLimit && it.purchaseLimit > 0) ? `Limit: ${it.purchaseLimit}` : 'Limit: none';
        if (it.inStock && it.stockEnd > nowTs2) {
          const minsLeft = Math.ceil((it.stockEnd - nowTs2) / 60000);
          const embed = new EmbedBuilder().setTitle(key).setDescription(`${cfg.currency}${it.price}\nRarity: ${rarity}\n${limitText}`).setColor(0x00FF00);
          embed.addFields({ name: 'Status', value: `🟢 In stock for ${minsLeft} more minute(s).`, inline: false });
          if (it.media && it.media.url) {
            if (it.media.type === 'image') embed.setImage(it.media.url);
            else embed.addFields({ name: 'Media', value: it.media.url, inline: false });
          }
          return interaction.reply({ embeds: [embed], ephemeral: true });
        } else {
          const embed = new EmbedBuilder().setTitle(key).setDescription(`${cfg.currency}${it.price}\nRarity: ${rarity}\n${limitText}`).setColor(0xFF0000);
          embed.addFields({ name: 'Status', value: `🔴 Out of stock. Restocks every ${it.storeMinMinutes}-${it.storeMaxMinutes} mins (rarity applied) and stays ${it.storeActiveMinutes} mins.`, inline: false });
          if (it.media && it.media.url) {
            if (it.media.type === 'image') embed.setThumbnail(it.media.url);
            else embed.addFields({ name: 'Media', value: it.media.url, inline: false });
          }
          return interaction.reply({ embeds: [embed], ephemeral: true });
        }
      }
    }

    if (cmd === 'listitems') {
      const items = cfg.shopItems || {};
      const entries = Object.keys(items);
      if (!entries.length) {
        const embed = new EmbedBuilder().setTitle('Shop Items (always available)').setColor(0x00BFFF).setDescription('No shop items configured.');
        return interaction.reply({ embeds: [embed], ephemeral: true });
      }
      const embeds = [];
      for (const name of entries.slice(0, 10)) {
        const it = items[name];
        const rarity = (it.rarity || 'common').toLowerCase();
        const limitText = (it.purchaseLimit && it.purchaseLimit > 0) ? `Limit: ${it.purchaseLimit}` : 'Limit: none';
        const embed = new EmbedBuilder().setTitle(name).setColor(0x00BFFF).setDescription(`${cfg.currency}${it.price} — (${rarity})\n${it.description || 'No description.'}\n${limitText}`);
        if (it.media && it.media.url) {
          if (it.media.type === 'image') embed.setThumbnail(it.media.url);
          else embed.addFields({ name: 'Media', value: it.media.url, inline: false });
        }
        embeds.push(embed);
      }
      return interaction.reply({ embeds, ephemeral: false });
    }

    if (cmd === 'liststoreitems') {
      const items = cfg.storeItems || {};
      const entries = Object.keys(items);
      if (!entries.length) {
        const embed = new EmbedBuilder().setTitle('Timed Store Items').setColor(0x00BFFF).setDescription('No timed store items configured.');
        return interaction.reply({ embeds: [embed], ephemeral: true });
      }
      const embeds = [];
      for (const name of entries.slice(0, 10)) {
        const it = items[name];
        const rarity = (it.rarity || 'common').toLowerCase();
        const limitText = (it.purchaseLimit && it.purchaseLimit > 0) ? `Limit: ${it.purchaseLimit}` : 'Limit: none';
        const embed = new EmbedBuilder().setTitle(name).setColor(0x00BFFF).setDescription(`${cfg.currency}${it.price} — (${rarity})\nRestock: ${it.storeMinMinutes}-${it.storeMaxMinutes} mins (rarity applied)\nActive: ${it.storeActiveMinutes} mins\n${limitText}`);
        if (it.media && it.media.url) {
          if (it.media.type === 'image') embed.setThumbnail(it.media.url);
          else embed.addFields({ name: 'Media', value: it.media.url, inline: false });
        }
        embeds.push(embed);
      }
      return interaction.reply({ embeds, ephemeral: false });
    }

    if (cmd === 'help') {
      const embed = new EmbedBuilder()
        .setTitle('Economy Bot Help')
        .setColor(0x00BFFF)
        .setDescription('Slash and prefix commands are available. Admin commands require server owner.')
        .addFields(
          { name: '/balance', value: 'Show your balance.' },
          { name: '/work', value: 'Work to earn coins (cooldown).' },
          { name: '/inventory', value: 'Show inventory.' },
          { name: '/buy <item>', value: 'Buy shop/store/default items.' },
          { name: '/store [item]', value: 'Show store timed items status.' },
          { name: '/trade', value: 'Trade subcommands: propose / accept / reject / list.' }
        );
      return interaction.reply({ embeds: [embed], ephemeral: true });
    }

    // ----- Trading subcommands -----
    if (cmd === 'trade') {
      const sub = interaction.options.getSubcommand();
      if (sub === 'propose') {
        const target = interaction.options.getUser('target', true);
        if (target.id === userId) return interaction.reply({ content: 'You cannot trade with yourself.', ephemeral: true });

        const offerItemRaw = interaction.options.getString('offer_item');
        const offerMoney = interaction.options.getInteger('offer_money') || 0;
        const requestItemRaw = interaction.options.getString('request_item');
        const requestMoney = interaction.options.getInteger('request_money') || 0;
        const expiry = interaction.options.getInteger('expiry') || 60; // minutes

        if (!offerItemRaw && offerMoney <= 0 && !requestItemRaw && requestMoney <= 0) {
          return interaction.reply({ content: 'You must offer or request something.', ephemeral: true });
        }
        const offerItem = offerItemRaw ? offerItemRaw.trim() : null;
        const requestItem = requestItemRaw ? requestItemRaw.trim() : null;

        const proposer = getUserData(userId);
        if (offerMoney > 0 && proposer.balance < offerMoney) {
          return interaction.reply({ content: `You don't have enough coins to offer ${cfg.currency}${offerMoney}.`, ephemeral: true });
        }
        if (offerItem) {
          if (!ensureUserHasItems(proposer, [offerItem])) return interaction.reply({ content: `You don't have the item "${offerItem}" to offer.`, ephemeral: true });
        }

        const trade = {
          guildId,
          proposerId: userId,
          proposerTag: interaction.user.tag,
          targetId: target.id,
          targetTag: `${target.tag}`,
          offer: { items: offerItem ? [offerItem] : [], money: offerMoney || 0 },
          request: { items: requestItem ? [requestItem] : [], money: requestMoney || 0 },
          createdAt: now(),
          expiresAt: now() + expiry * 60 * 1000,
          status: 'pending'
        };
        const saved = createTrade(trade);
        await interaction.reply({ content: `Trade proposed (ID: ${saved.id}). Notifying ${target.tag}...`, ephemeral: true }).catch(()=>{});
        const tradeSummary = `Trade ID: ${saved.id}\nFrom: ${interaction.user.tag}\nOffer: ${saved.offer.items.join(', ') || 'none'} ${saved.offer.money ? `+ ${cfg.currency}${saved.offer.money}` : ''}\nRequest: ${saved.request.items.join(', ') || 'none'} ${saved.request.money ? `+ ${cfg.currency}${saved.request.money}` : ''}\nExpires in ${expiry} minute(s).\nTo accept: /trade accept ${saved.id}\nTo reject: /trade reject ${saved.id}`;
        try {
          await target.send({ content: tradeSummary });
        } catch (err) {
          await interaction.followUp({ content: `<@${target.id}>, you have a trade proposal:\n${tradeSummary}`, ephemeral: false }).catch(()=>{});
        }
        return;
      }

      if (sub === 'list') {
        const type = interaction.options.getString('type') || 'incoming';
        const allTrades = loadTrades();
        const userTrades = Object.values(allTrades).filter(t => t.status === 'pending' && (type === 'incoming' ? t.targetId === userId : t.proposerId === userId));
        if (!userTrades.length) return interaction.reply({ content: `No ${type} pending trades.`, ephemeral: true });
        const embed = new EmbedBuilder().setTitle(`Your ${type} pending trades`).setColor(0x00BFFF);
        userTrades.forEach(t => {
          const expiresIn = Math.max(0, Math.ceil((t.expiresAt - now()) / 60000));
          embed.addFields({
            name: `ID: ${t.id} — From: ${t.proposerTag} → To: ${t.targetTag}`,
            value: `Offer: ${t.offer.items.join(', ') || 'none'} ${t.offer.money ? `+ ${cfg.currency}${t.offer.money}` : ''}\nRequest: ${t.request.items.join(', ') || 'none'} ${t.request.money ? `+ ${cfg.currency}${t.request.money}` : ''}\nExpires in: ${expiresIn} min`,
            inline: false
          });
        });
        return interaction.reply({ embeds: [embed], ephemeral: true });
      }

      if (sub === 'accept' || sub === 'reject') {
        const tradeId = interaction.options.getString('trade_id', true);
        const trade = getTrade(tradeId);
        if (!trade) return interaction.reply({ content: 'Trade not found or already handled.', ephemeral: true });
        if (trade.status !== 'pending') return interaction.reply({ content: `Trade is already ${trade.status}.`, ephemeral: true });
        if (trade.guildId !== guildId) return interaction.reply({ content: 'Trade does not belong to this server.', ephemeral: true });
        if (interaction.user.id !== trade.targetId) return interaction.reply({ content: 'Only the trade target can accept or reject this trade.', ephemeral: true });
        if (now() > trade.expiresAt) {
          updateTrade(tradeId, { status: 'expired' });
          return interaction.reply({ content: 'This trade has expired.', ephemeral: true });
        }

        if (sub === 'reject') {
          updateTrade(tradeId, { status: 'rejected', resolvedAt: now() });
          try { const proposerUser = await client.users.fetch(trade.proposerId); await proposerUser.send({ content: `Your trade ${tradeId} was rejected by ${interaction.user.tag}.` }).catch(()=>{}); } catch(_) {}
          return interaction.reply({ content: `Trade ${tradeId} rejected.`, ephemeral: true });
        }

        // ACCEPT: verify resources and perform atomic transfer
        const proposerData = getUserData(trade.proposerId);
        const targetData = getUserData(trade.targetId);

        if (trade.offer.money && (proposerData.balance || 0) < trade.offer.money) {
          updateTrade(tradeId, { status: 'failed', resolvedAt: now(), failReason: 'proposer_insufficient_funds' });
          return interaction.reply({ content: `Cannot accept: proposer no longer has ${cfg.currency}${trade.offer.money}.`, ephemeral: true });
        }
        if (trade.offer.items && trade.offer.items.length && !ensureUserHasItems(proposerData, trade.offer.items)) {
          updateTrade(tradeId, { status: 'failed', resolvedAt: now(), failReason: 'proposer_missing_items' });
          return interaction.reply({ content: 'Cannot accept: proposer no longer has the offered item(s).', ephemeral: true });
        }

        if (trade.request.money && (targetData.balance || 0) < trade.request.money) {
          updateTrade(tradeId, { status: 'failed', resolvedAt: now(), failReason: 'target_insufficient_funds' });
          return interaction.reply({ content: `Cannot accept: you do not have ${cfg.currency}${trade.request.money}.`, ephemeral: true });
        }
        if (trade.request.items && trade.request.items.length && !ensureUserHasItems(targetData, trade.request.items)) {
          updateTrade(tradeId, { status: 'failed', resolvedAt: now(), failReason: 'target_missing_items' });
          return interaction.reply({ content: 'Cannot accept: you no longer have the requested item(s).', ephemeral: true });
        }

        // perform proposer -> target
        if (trade.offer.items && trade.offer.items.length) {
          const ok = removeItemsFromUser(proposerData, trade.offer.items);
          if (!ok) { updateTrade(tradeId, { status: 'failed', resolvedAt: now(), failReason: 'proposer_remove_failed' }); return interaction.reply({ content: 'Trade failed removing proposer items. Aborting.', ephemeral: true }); }
          addItemsToUser(targetData, trade.offer.items);
        }
        if (trade.offer.money && trade.offer.money > 0) {
          proposerData.balance -= trade.offer.money;
          targetData.balance = (targetData.balance || 0) + trade.offer.money;
        }

        // perform target -> proposer
        if (trade.request.items && trade.request.items.length) {
          const ok2 = removeItemsFromUser(targetData, trade.request.items);
          if (!ok2) {
            // rollback proposer side
            if (trade.offer.items && trade.offer.items.length) {
              addItemsToUser(proposerData, trade.offer.items);
              removeItemsFromUser(targetData, trade.offer.items);
            }
            if (trade.offer.money && trade.offer.money > 0) {
              proposerData.balance += trade.offer.money;
              targetData.balance -= trade.offer.money;
            }
            updateUserData(trade.proposerId, 'balance', proposerData.balance);
            updateUserData(trade.proposerId, 'inventory', proposerData.inventory);
            updateUserData(trade.targetId, 'balance', targetData.balance);
            updateUserData(trade.targetId, 'inventory', targetData.inventory);
            updateTrade(tradeId, { status: 'failed', resolvedAt: now(), failReason: 'target_remove_failed' });
            return interaction.reply({ content: 'Trade failed removing your requested items. Aborting and rolling back.', ephemeral: true });
          }
          addItemsToUser(proposerData, trade.request.items);
        }
        if (trade.request.money && trade.request.money > 0) {
          targetData.balance -= trade.request.money;
          proposerData.balance = (proposerData.balance || 0) + trade.request.money;
        }

        // Save user updates
        updateUserData(trade.proposerId, 'balance', proposerData.balance);
        updateUserData(trade.proposerId, 'inventory', proposerData.inventory);
        updateUserData(trade.targetId, 'balance', targetData.balance);
        updateUserData(trade.targetId, 'inventory', targetData.inventory);

        updateTrade(tradeId, { status: 'accepted', resolvedAt: now() });
        try { const proposerUser = await client.users.fetch(trade.proposerId); await proposerUser.send({ content: `Your trade ${tradeId} was accepted by ${interaction.user.tag}.` }).catch(()=>{}); } catch(_) {}
        return interaction.reply({ content: `Trade ${tradeId} accepted and completed successfully.`, ephemeral: true });
      }
    }

    // ----- Admin commands (owner-only) -----
    const adminList = ['setitem','removeitem','setitemlimit','setitemrarity','setstoreitem','setstoretiming','setstorelimit','setstorerearity','removestoreitem','setwage','setcooldown','setcurrency'];
    if (adminList.includes(cmd)) {
      if (!isOwner) return interaction.reply({ content: 'Only the server owner can use this command.', ephemeral: true });
      // Implement admin handlers
      if (cmd === 'setitem') {
        const name = interaction.options.getString('name', true).trim();
        const price = interaction.options.getInteger('price', true);
        const description = interaction.options.getString('description') || '';
        const attachment = interaction.options.getAttachment('media');
        let mediaObj = null;
        if (attachment && attachment.url) {
          const type = inferMediaType(attachment.url) || 'image';
          mediaObj = { url: attachment.url, type };
        }
        cfg.shopItems = cfg.shopItems || {};
        cfg.shopItems[name] = cfg.shopItems[name] || { price, description, purchaseLimit: 0, rarity: 'common', media: null };
        cfg.shopItems[name].price = price;
        cfg.shopItems[name].description = description;
        if (mediaObj) cfg.shopItems[name].media = mediaObj;
        setGuildConfig(guildId, cfg);
        return interaction.reply({ content: `✅ Shop item "${name}" set with price ${cfg.currency}${price}.`, ephemeral: true });
      }
      if (cmd === 'removeitem') {
        const name = interaction.options.getString('name', true).trim();
        cfg.shopItems = cfg.shopItems || {};
        if (!cfg.shopItems[name]) return interaction.reply({ content: `No shop item named "${name}".`, ephemeral: true });
        delete cfg.shopItems[name];
        setGuildConfig(guildId, cfg);
        return interaction.reply({ content: `✅ Shop item "${name}" removed.`, ephemeral: true });
      }
      if (cmd === 'setitemlimit') {
        const name = interaction.options.getString('name', true).trim();
        const limit = interaction.options.getInteger('limit', true);
        cfg.shopItems = cfg.shopItems || {};
        if (!cfg.shopItems[name]) return interaction.reply({ content: `No shop item named "${name}".`, ephemeral: true });
        cfg.shopItems[name].purchaseLimit = limit;
        setGuildConfig(guildId, cfg);
        return interaction.reply({ content: `✅ Shop item "${name}" per-user limit set to ${limit}.`, ephemeral: true });
      }
      if (cmd === 'setitemrarity') {
        const name = interaction.options.getString('name', true).trim();
        const rarity = interaction.options.getString('rarity', true).toLowerCase();
        if (!ALLOWED_RARITIES.includes(rarity)) return interaction.reply({ content: `Invalid rarity. Allowed: ${ALLOWED_RARITIES.join(', ')}`, ephemeral: true });
        cfg.shopItems = cfg.shopItems || {};
        if (!cfg.shopItems[name]) return interaction.reply({ content: `No shop item named "${name}".`, ephemeral: true });
        cfg.shopItems[name].rarity = rarity;
        setGuildConfig(guildId, cfg);
        return interaction.reply({ content: `✅ Shop item "${name}" rarity set to ${rarity}.`, ephemeral: true });
      }
      if (cmd === 'setstoreitem') {
        const name = interaction.options.getString('name', true).trim();
        const price = interaction.options.getInteger('price', true);
        const attachment = interaction.options.getAttachment('media');
        let mediaObj = null;
        if (attachment && attachment.url) { mediaObj = { url: attachment.url, type: inferMediaType(attachment.url) || 'image' }; }
        cfg.storeItems = cfg.storeItems || {};
        cfg.storeItems[name] = cfg.storeItems[name] || {
          price, storeMinMinutes: 10, storeMaxMinutes: 20, storeActiveMinutes: 5,
          inStock: false, stockEnd: 0, purchaseLimit: 1, rarity: 'rare', media: null
        };
        cfg.storeItems[name].price = price;
        if (mediaObj) cfg.storeItems[name].media = mediaObj;
        setGuildConfig(guildId, cfg);
        setupAllStoreTimersForGuild(guildId);
        return interaction.reply({ content: `✅ Timed store item "${name}" set with price ${cfg.currency}${price}.`, ephemeral: true });
      }
      if (cmd === 'setstoretiming') {
        const name = interaction.options.getString('name', true).trim();
        const min = interaction.options.getInteger('min', true);
        const max = interaction.options.getInteger('max', true);
        const stockmins = interaction.options.getInteger('stockmins', true);
        cfg.storeItems = cfg.storeItems || {};
        if (!cfg.storeItems[name]) return interaction.reply({ content: `No timed store item named "${name}".`, ephemeral: true });
        cfg.storeItems[name].storeMinMinutes = min;
        cfg.storeItems[name].storeMaxMinutes = max;
        cfg.storeItems[name].storeActiveMinutes = stockmins;
        setGuildConfig(guildId, cfg);
        scheduleRestockForItem(guildId, name);
        return interaction.reply({ content: `✅ Timings for "${name}" set.`, ephemeral: true });
      }
      if (cmd === 'setstorelimit') {
        const name = interaction.options.getString('name', true).trim();
        const limit = interaction.options.getInteger('limit', true);
        cfg.storeItems = cfg.storeItems || {};
        if (!cfg.storeItems[name]) return interaction.reply({ content: `No timed store item named "${name}".`, ephemeral: true });
        cfg.storeItems[name].purchaseLimit = limit;
        setGuildConfig(guildId, cfg);
        return interaction.reply({ content: `✅ Timed store item "${name}" per-user limit set to ${limit}.`, ephemeral: true });
      }
      if (cmd === 'setstorerearity') {
        const name = interaction.options.getString('name', true).trim();
        const rarity = interaction.options.getString('rarity', true).toLowerCase();
        if (!ALLOWED_RARITIES.includes(rarity)) return interaction.reply({ content: `Invalid rarity. Allowed: ${ALLOWED_RARITIES.join(', ')}`, ephemeral: true });
        cfg.storeItems = cfg.storeItems || {};
        if (!cfg.storeItems[name]) return interaction.reply({ content: `No timed store item named "${name}".`, ephemeral: true });
        cfg.storeItems[name].rarity = rarity;
        setGuildConfig(guildId, cfg);
        scheduleRestockForItem(guildId, name);
        return interaction.reply({ content: `✅ Timed store item "${name}" rarity set to ${rarity}.`, ephemeral: true });
      }
      if (cmd === 'removestoreitem') {
        const name = interaction.options.getString('name', true).trim();
        cfg.storeItems = cfg.storeItems || {};
        if (!cfg.storeItems[name]) return interaction.reply({ content: `No timed store item named "${name}".`, ephemeral: true });
        ensureTimersForGuild(guildId);
        if (storeTimers[guildId] && storeTimers[guildId][name]) { clearTimeout(storeTimers[guildId][name]); delete storeTimers[guildId][name]; }
        delete cfg.storeItems[name];
        setGuildConfig(guildId, cfg);
        return interaction.reply({ content: `✅ Timed store item "${name}" removed.`, ephemeral: true });
      }
      if (cmd === 'setwage') {
        const min = interaction.options.getInteger('min', true);
        const max = interaction.options.getInteger('max', true);
        if (min < 0 || max < min) return interaction.reply({ content: 'Invalid wage range.', ephemeral: true });
        cfg.minWage = min; cfg.maxWage = max; setGuildConfig(guildId, cfg);
        return interaction.reply({ content: `✅ Work wage set: ${min}-${max}.`, ephemeral: true });
      }
      if (cmd === 'setcooldown') {
        const seconds = interaction.options.getInteger('seconds', true);
        if (seconds < 0) return interaction.reply({ content: 'Invalid cooldown.', ephemeral: true });
        cfg.cooldown = seconds; setGuildConfig(guildId, cfg);
        return interaction.reply({ content: `✅ Work cooldown set to ${seconds}s.`, ephemeral: true });
      }
      if (cmd === 'setcurrency') {
        const sym = interaction.options.getString('symbol', true);
        cfg.currency = sym; setGuildConfig(guildId, cfg);
        return interaction.reply({ content: `✅ Currency set to: ${sym}`, ephemeral: true });
      }
    }

    return interaction.reply({ content: 'Command not implemented.', ephemeral: true });
  } catch (err) {
    console.error('Interaction handler error', err);
    return interaction.reply({ content: 'An error occurred.', ephemeral: true });
  }
});

// ----------------- Prefix (message) handler -----------------
client.on('messageCreate', async (message) => {
  if (message.author.bot || !message.guild) return;
  const guildId = message.guild.id;
  const cfg = getGuildConfig(guildId);
  const prefix = cfg.prefix || '!';
  if (!message.content.startsWith(prefix)) return;

  const raw = message.content.slice(prefix.length).trim();
  const args = raw.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  const cmd = args.shift().toLowerCase();
  const stripQuotes = s => s.replace(/^"(.*)"$/, '$1');

  try {
    if (cmd === 'balance') {
      const u = getUserData(message.author.id);
      return message.reply(`You have ${cfg.currency} ${u.balance} coins.`);
    }

    if (cmd === 'work') {
      const user = getUserData(message.author.id);
      const nowTs = Date.now();
      if (nowTs - (user.lastWork || 0) < (cfg.cooldown || 60) * 1000) {
        const wait = Math.ceil(((cfg.cooldown || 60) * 1000 - (nowTs - (user.lastWork || 0))) / 1000);
        return message.reply(`⏳ On cooldown! Wait ${wait}s.`);
      }
      const min = cfg.minWage || 50; const max = cfg.maxWage || 300;
      const earnings = Math.floor(Math.random() * (max - min + 1)) + min;
      user.balance += earnings; user.lastWork = nowTs;
      updateUserData(message.author.id, 'balance', user.balance); updateUserData(message.author.id, 'lastWork', user.lastWork);
      return message.reply(`You worked and earned ${cfg.currency} ${earnings} coins!`);
    }

    if (cmd === 'inventory') {
      const u = getUserData(message.author.id);
      const items = u.inventory || [];
      if (!items.length) return message.reply("Your inventory is empty!");
      const counts = items.reduce((acc, it) => { acc[it] = (acc[it] || 0) + 1; return acc; }, {});
      const list = Object.entries(counts).map(([k, v]) => `${k} x${v}`).join('\n');
      return message.reply(`Your inventory:\n${list}`);
    }

    if (cmd === 'buy') {
      if (!args.length) return message.reply(`Usage: ${prefix}buy <item>`);
      const itemName = stripQuotes(args.join(' '));
      const result = await performBuy(guildId, message.author.id, itemName);
      return message.reply(result.message);
    }

    if (cmd === 'leaderboard') {
      const data = loadData();
      const sorted = Object.entries(data)
        .filter(([k]) => !k.startsWith('guild_'))
        .sort((a, b) => (b[1].balance || 0) - (a[1].balance || 0))
        .slice(0, 5);
      const embed = new EmbedBuilder().setTitle('Leaderboard').setColor(0xFFD700);
      let idx = 1;
      for (const [uId, info] of sorted) {
        const user = await client.users.fetch(uId).catch(() => null);
        const name = user ? user.tag : `UserID: ${uId}`;
        embed.addFields({ name: `${idx}. ${name}`, value: `${cfg.currency}${info.balance}`, inline: false });
        idx++;
      }
      return message.channel.send({ embeds: [embed] });
    }

    if (cmd === 'store') {
      if (!args.length) {
        // show all
        const items = cfg.storeItems || {};
        const embed = new EmbedBuilder().setTitle('Store').setColor(0x00BFFF);
        if (!Object.keys(items).length) embed.setDescription('No timed store items configured.');
        else Object.keys(items).forEach(name => {
          const it = items[name];
          const status = (it.inStock && it.stockEnd > Date.now()) ? `🟢 In stock` : `🔴 Out of stock`;
          embed.addFields({ name: `${name} — ${cfg.currency}${it.price}`, value: `${status}. Restock: ${it.storeMinMinutes}-${it.storeMaxMinutes} mins; Active: ${it.storeActiveMinutes} mins`, inline: false });
        });
        return message.channel.send({ embeds: [embed] });
      } else {
        const itemName = stripQuotes(args.join(' '));
        const key = Object.keys(cfg.storeItems || {}).find(k => k.toLowerCase() === itemName.toLowerCase());
        if (!key) return message.reply(`No store item named "${itemName}" configured.`);
        const it = cfg.storeItems[key];
        if (it.inStock && it.stockEnd > Date.now()) {
          const mins = Math.ceil((it.stockEnd - Date.now()) / 60000);
          return message.reply(`🟢 "${key}" is in stock for ${mins} more minute(s). Price: ${cfg.currency}${it.price}. Use ${prefix}buy "${key}"`);
        } else {
          return message.reply(`🔴 "${key}" is out of stock. Restocks every ${it.storeMinMinutes}-${it.storeMaxMinutes} mins and stays ${it.storeActiveMinutes} mins.`);
        }
      }
    }

    if (cmd === 'listitems') {
      const items = cfg.shopItems || {};
      if (!Object.keys(items).length) return message.reply('No shop items configured.');
      const embed = new EmbedBuilder().setTitle('Shop Items').setColor(0x00BFFF);
      Object.keys(items).forEach(name => {
        const it = items[name];
        embed.addFields({ name: `${name} — ${cfg.currency}${it.price}`, value: `${it.description || 'No description.'}`, inline: false });
      });
      return message.channel.send({ embeds: [embed] });
    }

    if (cmd === 'help') {
      // Simple help message
      const embed = new EmbedBuilder().setTitle('Economy Bot Help').setColor(0x00BFFF).setDescription(`Prefix commands use: ${cfg.prefix}\nUse slash commands for a guided UI.`);
      embed.addFields(
        { name: `${cfg.prefix}balance or /balance`, value: 'Show balance.' },
        { name: `${cfg.prefix}work or /work`, value: 'Earn coins (cooldown).' },
        { name: `${cfg.prefix}inventory or /inventory`, value: 'Show inventory.' },
        { name: `${cfg.prefix}buy or /buy`, value: 'Buy items.' },
        { name: `${cfg.prefix}store or /store`, value: 'Show store status.' },
        { name: '/trade', value: 'Use slash /trade propose/accept/reject/list to trade items/money.' }
      );
      return message.channel.send({ embeds: [embed] });
    }

    // Prefix admin and trade commands reuse earlier message-based admin parsing
    // Admin commands (owner only)
    const ownerOnly = ['setwage','setcooldown','setcurrency','setitem','removeitem','setitemlimit','setitemrarity','setstoreitem','setstoretiming','setstorelimit','setstorerearity','removestoreitem'];
    if (ownerOnly.includes(cmd)) {
      if (message.author.id !== message.guild.ownerId) return message.reply('Only the server owner can use this command.');
      // implement similar handling as in interaction handler (parsing args). For brevity, we support key admin commands here:
      if (cmd === 'setwage') {
        if (args.length < 2 || isNaN(args[0]) || isNaN(args[1])) return message.reply(`Usage: ${prefix}setwage <min> <max>`);
        const min = Number(args[0]), max = Number(args[1]);
        if (min < 0 || max < min) return message.reply('Invalid wage range.');
        cfg.minWage = min; cfg.maxWage = max; setGuildConfig(guildId, cfg);
        return message.reply(`✅ Work wage set: ${min}-${max}.`);
      }
      if (cmd === 'setcooldown') {
        if (!args.length || isNaN(args[0])) return message.reply(`Usage: ${prefix}setcooldown <seconds>`);
        const seconds = Number(args[0]); cfg.cooldown = seconds; setGuildConfig(guildId, cfg);
        return message.reply(`✅ Cooldown set to ${seconds}s.`);
      }
      if (cmd === 'setcurrency') {
        if (!args.length) return message.reply(`Usage: ${prefix}setcurrency <symbol>`);
        cfg.currency = args.join(' '); setGuildConfig(guildId, cfg);
        return message.reply(`✅ Currency set to ${cfg.currency}`);
      }
      if (cmd === 'setitem') {
        if (args.length < 2) return message.reply(`Usage: ${prefix}setitem <name> <price> [description] (quote multi-word names)`);
        const priceIndex = args.findIndex(a => !isNaN(a));
        if (priceIndex === -1) return message.reply(`Usage: ${prefix}setitem <name> <price> [description]`);
        const price = Number(args[priceIndex]);
        const name = stripQuotes(args.slice(0, priceIndex).join(' '));
        const description = args.slice(priceIndex+1).length ? stripQuotes(args.slice(priceIndex+1).join(' ')) : '';
        let mediaObj = null;
        const att = message.attachments.first();
        if (att && att.url) mediaObj = { url: att.url, type: inferMediaType(att.url) || 'image' };
        cfg.shopItems = cfg.shopItems || {};
        cfg.shopItems[name] = cfg.shopItems[name] || { price, description, purchaseLimit: 0, rarity: 'common', media: null };
        cfg.shopItems[name].price = price; cfg.shopItems[name].description = description;
        if (mediaObj) cfg.shopItems[name].media = mediaObj;
        setGuildConfig(guildId, cfg);
        return message.reply(`✅ Shop item "${name}" set.`);
      }
      if (cmd === 'removeitem') {
        if (!args.length) return message.reply(`Usage: ${prefix}removeitem <name>`);
        const name = stripQuotes(args.join(' '));
        if (!cfg.shopItems || !cfg.shopItems[name]) return message.reply(`No shop item named "${name}".`);
        delete cfg.shopItems[name]; setGuildConfig(guildId, cfg);
        return message.reply(`✅ Shop item "${name}" removed.`);
      }
      // Similar pattern for store item commands:
      if (cmd === 'setstoreitem') {
        if (args.length < 2) return message.reply(`Usage: ${prefix}setstoreitem <name> <price>`);
        const price = Number(args[args.length-1]);
        const name = stripQuotes(args.slice(0, -1).join(' '));
        let mediaObj = null;
        const att = message.attachments.first();
        if (att && att.url) mediaObj = { url: att.url, type: inferMediaType(att.url) || 'image' };
        cfg.storeItems = cfg.storeItems || {};
        cfg.storeItems[name] = cfg.storeItems[name] || { price, storeMinMinutes:10, storeMaxMinutes:20, storeActiveMinutes:5, inStock:false, stockEnd:0, purchaseLimit:1, rarity:'rare', media:null };
        cfg.storeItems[name].price = price;
        if (mediaObj) cfg.storeItems[name].media = mediaObj;
        setGuildConfig(guildId, cfg); setupAllStoreTimersForGuild(guildId);
        return message.reply(`✅ Timed store item "${name}" set.`);
      }
      if (cmd === 'setstoretiming') {
        if (args.length < 4) return message.reply(`Usage: ${prefix}setstoretiming <name> <min> <max> <stockmins>`);
        const stockmins = Number(args[args.length-1]), max = Number(args[args.length-2]), min = Number(args[args.length-3]);
        const name = stripQuotes(args.slice(0, -3).join(' '));
        if (!cfg.storeItems || !cfg.storeItems[name]) return message.reply(`No timed store item named "${name}".`);
        cfg.storeItems[name].storeMinMinutes = min; cfg.storeItems[name].storeMaxMinutes = max; cfg.storeItems[name].storeActiveMinutes = stockmins;
        setGuildConfig(guildId, cfg); scheduleRestockForItem(guildId, name);
        return message.reply(`✅ Timings for "${name}" updated.`);
      }
      if (cmd === 'removestoreitem') {
        if (!args.length) return message.reply(`Usage: ${prefix}removestoreitem <name>`);
        const name = stripQuotes(args.join(' '));
        if (!cfg.storeItems || !cfg.storeItems[name]) return message.reply(`No timed store item named "${name}".`);
        ensureTimersForGuild(guildId); if (storeTimers[guildId] && storeTimers[guildId][name]) { clearTimeout(storeTimers[guildId][name]); delete storeTimers[guildId][name]; }
        delete cfg.storeItems[name]; setGuildConfig(guildId, cfg);
        return message.reply(`✅ Timed store item "${name}" removed.`);
      }
      // setitemlimit, setitemrarity, setstorelimit, setstorerearity follow same parsing patterns - omitted for brevity, can be added similarly.
    }

    // Trading prefix commands (simple): trade propose <@user> [offer_item] [offer_money] [request_item] [request_money] [expiry]
    if (cmd === 'trade') {
      const sub = args.shift();
      if (!sub) return message.reply(`Usage: ${prefix}trade <propose|accept|reject|list> ...`);
      if (sub === 'propose') {
        // naive parsing: expect mention first
        const mention = args.shift();
        if (!mention) return message.reply('Specify a target user (mention).');
        const match = mention.match(/^<@!?(\d+)>$/);
        if (!match) return message.reply('Invalid mention.');
        const targetId = match[1];
        const offer_item = args[0] && isNaN(args[0]) ? stripQuotes(args[0]) : null;
        const offer_money = args.find(a => /^\d+$/.test(a)) ? Number(args.find(a => /^\d+$/.test(a))) : 0;
        // For full-featured parsing use slash commands; prefix propose supports simple offers only
        const trade = {
          guildId, proposerId: message.author.id, proposerTag: message.author.tag,
          targetId, targetTag: `<@${targetId}>`,
          offer: { items: offer_item ? [offer_item] : [], money: offer_money || 0 },
          request: { items: [], money: 0 },
          createdAt: now(), expiresAt: now() + 60*60*1000, status: 'pending'
        };
        const saved = createTrade(trade);
        await message.reply(`Trade proposed (ID: ${saved.id}).`); try { await client.users.fetch(targetId).then(u => u.send(`You have a trade proposal (ID: ${saved.id}) from ${message.author.tag}. Use /trade accept ${saved.id} or /trade reject ${saved.id}`).catch(()=>{})); } catch(_) {}
        return;
      }
      if (sub === 'list') {
        const type = args[0] === 'outgoing' ? 'outgoing' : 'incoming';
        const trades = loadTrades();
        const userTrades = Object.values(trades).filter(t => t.status === 'pending' && (type === 'incoming' ? t.targetId === message.author.id : t.proposerId === message.author.id));
        if (!userTrades.length) return message.reply(`No ${type} trades.`);
        const embed = new EmbedBuilder().setTitle(`Your ${type} trades`).setColor(0x00BFFF);
        userTrades.forEach(t => embed.addFields({ name: `ID: ${t.id}`, value: `From: ${t.proposerTag} Offer: ${t.offer.items.join(', ') || 'none'} ${t.offer.money ? `+ ${cfg.currency}${t.offer.money}` : ''}`, inline: false }));
        return message.channel.send({ embeds: [embed] });
      }
      if (sub === 'accept' || sub === 'reject') {
        const id = args[0];
        if (!id) return message.reply(`Usage: ${prefix}trade ${sub} <trade_id>`);
        const trade = getTrade(id);
        if (!trade) return message.reply('Trade not found.');
        if (trade.status !== 'pending') return message.reply(`Trade already ${trade.status}.`);
        if (message.author.id !== trade.targetId) return message.reply('Only the trade target can accept/reject.');
        if (now() > trade.expiresAt) { updateTrade(id, { status: 'expired' }); return message.reply('Trade expired.'); }
        if (sub === 'reject') { updateTrade(id, { status: 'rejected', resolvedAt: now() }); try{ await client.users.fetch(trade.proposerId).then(u=>u.send(`Your trade ${id} was rejected.`).catch(()=>{})); }catch(_){ } return message.reply('Trade rejected.'); }
        // accept: prefer slash for robust checks; here we call the same accept flow as slash would (reuse code is long; for reliability ask users to use /trade accept)
        return message.reply('Please use the slash command /trade accept <id> to accept trades (it performs re-checks).');
      }
    }

    // Unknown prefix command
  } catch (err) {
    console.error('Prefix handler error', err);
    return message.reply('An error occurred while processing your command.');
  }
});

// ----------------- Periodic cleanup for expired trades -----------------
setInterval(() => {
  const trades = loadTrades();
  const nowTs = Date.now();
  let changed = false;
  for (const [id, t] of Object.entries(trades)) {
    if (t.status === 'pending' && t.expiresAt && nowTs > t.expiresAt) {
      trades[id].status = 'expired';
      trades[id].resolvedAt = nowTs;
      changed = true;
    }
  }
  if (changed) saveTrades(trades);
}, 60 * 1000);

// ----------------- Start -----------------
const token = process.env.BOT_TOKEN || 'YOUR_BOT_TOKEN';
if (!token || token === 'YOUR_BOT_TOKEN') {
  console.error('Please set BOT_TOKEN in .env (or replace YOUR_BOT_TOKEN).');
  process.exit(1);
}
client.login(token);