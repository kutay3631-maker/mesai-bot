require('dotenv').config();
const fs = require('fs');
const path = require('path');

const {
  Client,
  GatewayIntentBits,
  Partials,
  PermissionsBitField,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  SlashCommandBuilder,
  REST,
  Routes,
} = require('discord.js');

const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'mesai.json');

function ensureDataFile() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, JSON.stringify({ users: {} }, null, 2), 'utf8');
}

function loadData() {
  ensureDataFile();
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    return { users: {} };
  }
}

let saveTimer = null;
function saveDataSoon(data) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
  }, 300);
}

const data = loadData();

// ===== Discord Client =====
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildPresences, // offline kontrol
  ],
  partials: [Partials.GuildMember, Partials.User],
});

// ===== Helpers =====
function getUserRec(userId) {
  if (!data.users[userId]) {
    data.users[userId] = {
      totalMs: 0,
      active: null,         // { startMs: number }
      fivemName: null,
      offlineSince: null,   // ms timestamp
      lastPunishMs: null,
    };
  }
  return data.users[userId];
}

function msToNice(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const mm = m % 60;
  const ss = s % 60;
  if (h > 0) return `${h} saat ${mm} dk`;
  if (m > 0) return `${m} dk ${ss} sn`;
  return `${s} sn`;
}

function isStaff(member) {
  const staffRoleId = process.env.STAFF_ROLE_ID;
  if (!staffRoleId) return member.permissions.has(PermissionsBitField.Flags.Administrator);
  return member.roles.cache.has(staffRoleId) || member.permissions.has(PermissionsBitField.Flags.Administrator);
}

function now() { return Date.now(); }

async function punish(member, reason) {
  const action = (process.env.PUNISH_ACTION || 'timeout').toLowerCase();
  if (action === 'none') return;

  if (action === 'timeout') {
    const mins = Number(process.env.TIMEOUT_MIN || 60);
    await member.timeout(mins * 60 * 1000, reason);
    return;
  }
  if (action === 'kick') {
    await member.kick(reason);
    return;
  }
  if (action === 'ban') {
    await member.ban({ reason });
    return;
  }
}

// ===== FiveM fetch =====
async function fivemFetchJson(url) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function isFiveMOnline() {
  const base = process.env.FIVEM_BASE_URL;
  if (!base) return { online: false, players: null };
  // players.json çoğu sunucuda var
  const players = await fivemFetchJson(`${base.replace(/\/$/, '')}/players.json`);
  if (!players) return { online: false, players: null };
  return { online: true, players };
}

function findPlayerByName(players, name) {
  if (!Array.isArray(players) || !name) return false;
  const n = name.trim().toLowerCase();
  return players.some(p => (p?.name || '').toLowerCase() === n);
}

// ===== Panel Embed =====
function buildPanelEmbed() {
  return new EmbedBuilder()
    .setTitle('BCSO | Shift System')
    .setDescription(
      [
        'Merhabalar, buradan **Mesaiye Giriş/Çıkış** işlemlerini yapabilirsiniz.',
        '',
        '• 🟢 **MESAI GIR** — Mesaiye girmenizi sağlar.',
        '• 🔴 **MESAI CIK** — Mesaiden çıkmanızı sağlar.',
        '',
        '⚠️ Mesai açıkken **offline** kalırsanız ceza uygulanır.',
        '',
        'FiveM kontrol: **aktif** (oyundaki adını `/setfivem` ile kaydet).',
      ].join('\n')
    )
    .setFooter({ text: 'Shift System' });
}

function buildPanelButtons() {
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('mesai_gir').setLabel('Mesaiye Giriş').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('mesai_cik').setLabel('Mesaiden Çıkış').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('mesai_bilgilerim').setLabel('Bilgilerim').setStyle(ButtonStyle.Secondary),
  );
  return [row];
}

// ===== Slash Commands (guild) =====
const commands = [
  new SlashCommandBuilder().setName('mesai-panel').setDescription('Panel mesajını gönder (yetkili).'),
  new SlashCommandBuilder()
    .setName('bilgilerim')
    .setDescription('Mesai bilgilerini gösterir.'),
  new SlashCommandBuilder()
    .setName('setfivem')
    .setDescription('FiveM oyuncu adını kaydeder (players.json ile kontrol).')
    .addStringOption(opt => opt.setName('isim').setDescription('FiveM oyuncu adın').setRequired(true)),
].map(c => c.toJSON());

async function registerCommands() {
  const token = process.env.TOKEN;
  const guildId = process.env.GUILD_ID;
  if (!token || !guildId) return;

  const rest = new REST({ version: '10' }).setToken(token);
  // client.user.id login sonrası hazır; ready’de çağırıyoruz
  await rest.put(
    Routes.applicationGuildCommands(client.user.id, guildId),
    { body: commands }
  );
}

// ===== Core Logic =====
async function logToChannel(guild, msg) {
  const logId = process.env.LOG_CHANNEL_ID;
  if (!logId) return;
  const ch = guild.channels.cache.get(logId) || await guild.channels.fetch(logId).catch(() => null);
  ch?.send(msg).catch(() => {});
}

async function startShift(member) {
  const rec = getUserRec(member.id);
  if (rec.active) return { ok: false, msg: 'Zaten mesaidesin.' };

  rec.active = { startMs: now() };
  rec.offlineSince = null;
  saveDataSoon(data);

  await member.roles.add(process.env.MESAI_ROLE_ID).catch(() => {});
  return { ok: true, msg: '🟢 Mesaiye girdin.' };
}

async function endShift(member) {
  const rec = getUserRec(member.id);
  if (!rec.active) return { ok: false, msg: 'Mesai açık değil.' };

  const dur = now() - rec.active.startMs;
  rec.totalMs += Math.max(0, dur);
  rec.active = null;
  rec.offlineSince = null;
  saveDataSoon(data);

  await member.roles.remove(process.env.MESAI_ROLE_ID).catch(() => {});
  return { ok: true, msg: `🔴 Mesaiden çıktın. Süre: ${msToNice(dur)}` };
}

function getShiftInfo(userId) {
  const rec = getUserRec(userId);
  const activeMs = rec.active ? (now() - rec.active.startMs) : 0;
  return {
    total: rec.totalMs,
    active: !!rec.active,
    activeMs,
    fivemName: rec.fivemName,
  };
}

// ===== Offline check loop =====
async function offlineLoop() {
  const guildId = process.env.GUILD_ID;
  if (!guildId) return;

  const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) return;

  const graceMin = Number(process.env.OFFLINE_GRACE_MIN || 10);
  const graceMs = graceMin * 60 * 1000;

  for (const userId of Object.keys(data.users)) {
    const rec = getUserRec(userId);
    if (!rec.active) continue;

    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) continue;

    // Presence yoksa genelde intent kapalıdır; onu offline sayma yerine "bilinmiyor" bırakmak daha güvenli
    const status = member.presence?.status; // 'online' | 'idle' | 'dnd' | 'offline'
    if (!status) continue;

    if (status === 'offline') {
      if (!rec.offlineSince) rec.offlineSince = now();

      const offlineFor = now() - rec.offlineSince;
      if (offlineFor >= graceMs) {
        // spam punishment engeli
        if (!rec.lastPunishMs || (now() - rec.lastPunishMs) > 10 * 60 * 1000) {
          rec.lastPunishMs = now();
          saveDataSoon(data);

          const reason = `Mesai açıkken offline (${graceMin}dk+)`;
          await punish(member, reason).catch(() => {});
          await logToChannel(guild, `🚫 ${member.user.tag} cezalandırıldı: ${reason}`);
        }
      }
    } else {
      rec.offlineSince = null;
    }
  }

  saveDataSoon(data);
}

// ===== FiveM check loop =====
async function fivemLoop() {
  const guildId = process.env.GUILD_ID;
  if (!guildId) return;
  const base = process.env.FIVEM_BASE_URL;
  if (!base) return;

  const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) return;

  const { online, players } = await isFiveMOnline();
  if (!online) {
    // Sunucu offline ise sadece log at (istersen burada da ceza bağlarız)
    await logToChannel(guild, `⚠️ FiveM erişilemiyor / offline görünüyor.`);
    return;
  }

  // Mesaisi açık olanlar: fivemName varsa oyuncu listesinde arar
  for (const userId of Object.keys(data.users)) {
    const rec = getUserRec(userId);
    if (!rec.active) continue;
    if (!rec.fivemName) continue;

    const inGame = findPlayerByName(players, rec.fivemName);
    if (!inGame) {
      // Burayı istersen “oyunda değilse ceza” diye bağlarız; şimdilik sadece log
      const member = await guild.members.fetch(userId).catch(() => null);
      if (member) {
        await logToChannel(guild, `🎮 ${member.user.tag} mesai açık ama FiveM'de görünmüyor (adı: ${rec.fivemName})`);
      }
    }
  }
}

// ===== Interactions =====
client.on('interactionCreate', async (i) => {
  try {
    // Buttons
    if (i.isButton()) {
      const member = i.member;

      if (!isStaff(member)) {
        return i.reply({ content: 'Yetkin yok.', ephemeral: true });
      }

      if (i.customId === 'mesai_gir') {
        const r = await startShift(member);
        if (r.ok) await logToChannel(i.guild, `🟢 ${i.user.tag} mesaiye girdi`);
        return i.reply({ content: r.msg, ephemeral: true });
      }

      if (i.customId === 'mesai_cik') {
        const r = await endShift(member);
        if (r.ok) await logToChannel(i.guild, `🔴 ${i.user.tag} mesaiden çıktı`);
        return i.reply({ content: r.msg, ephemeral: true });
      }

      if (i.customId === 'mesai_bilgilerim') {
        const info = getShiftInfo(i.user.id);
        const msg = [
          `Toplam: **${msToNice(info.total)}**`,
          `Aktif: **${info.active ? 'Evet' : 'Hayır'}**`,
          info.active ? `Aktif süre: **${msToNice(info.activeMs)}**` : null,
          `FiveM adı: **${info.fivemName || 'Yok'}**`,
        ].filter(Boolean).join('\n');

        return i.reply({ content: msg, ephemeral: true });
      }
    }

    // Slash commands
    if (i.isChatInputCommand()) {
      const member = i.member;

      if (i.commandName === 'mesai-panel') {
        if (!isStaff(member)) return i.reply({ content: 'Yetkin yok.', ephemeral: true });

        const chId = process.env.PANEL_CHANNEL_ID;
        const ch = i.guild.channels.cache.get(chId) || await i.guild.channels.fetch(chId).catch(() => null);
        if (!ch) return i.reply({ content: 'Panel kanalı bulunamadı.', ephemeral: true });

        await ch.send({ embeds: [buildPanelEmbed()], components: buildPanelButtons() });
        return i.reply({ content: 'Panel gönderildi.', ephemeral: true });
      }

      if (i.commandName === 'bilgilerim') {
        const info = getShiftInfo(i.user.id);
        const msg = [
          `Toplam: **${msToNice(info.total)}**`,
          `Aktif: **${info.active ? 'Evet' : 'Hayır'}**`,
          info.active ? `Aktif süre: **${msToNice(info.activeMs)}**` : null,
          `FiveM adı: **${info.fivemName || 'Yok'}**`,
        ].filter(Boolean).join('\n');
        return i.reply({ content: msg, ephemeral: true });
      }

      if (i.commandName === 'setfivem') {
        const name = i.options.getString('isim', true);
        const rec = getUserRec(i.user.id);
        rec.fivemName = name;
        saveDataSoon(data);
        return i.reply({ content: `✅ FiveM adın kaydedildi: **${name}**`, ephemeral: true });
      }
    }
  } catch (e) {
    try { await i.reply({ content: 'Bir hata oldu. Loga bak.', ephemeral: true }); } catch {}
    console.error(e);
  }
});

// ===== Ready =====
client.once('ready', async () => {
  console.log(`Bot çalışıyor: ${client.user.tag}`);

  // Slash komutları otomatik kaydet
  await registerCommands().catch(console.error);

  // FiveM + Offline loop
  setInterval(offlineLoop, 60 * 1000);

  const sec = Number(process.env.FIVEM_CHECK_EVERY_SEC || 60);
  setInterval(fivemLoop, Math.max(30, sec) * 1000);
});

client.login(process.env.TOKEN);
