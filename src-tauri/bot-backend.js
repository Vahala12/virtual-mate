require('dotenv').config();
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const Database = require('better-sqlite3');
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  NoSubscriberBehavior,
  getVoiceConnection,
  VoiceConnectionStatus,
} = require('@discordjs/voice');
const {
  Client,
  GatewayIntentBits,
  Partials,
  EmbedBuilder,
  ChannelType,
  ActivityType,
  SlashCommandBuilder,
  REST,
  Routes,
  PermissionsBitField,
  ButtonBuilder,
  ButtonStyle,
  ActionRowBuilder,
} = require('discord.js');

// ==========================================
// BẢO VỆ TOÀN CỤC CHỐNG CRASH BOT
// ==========================================
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

// ==========================================
// CẤU HÌNH
// ==========================================
const { TOKEN, CLIENT_ID, GUILD_ID, GROQ_API_KEY } = process.env;

const CONFESSION_CHANNEL_ID = '1445524083453460612';
const TICKET_CATEGORY_ID = '1445526962398560268';
const TICKET_LOG_CHANNEL_ID = '';
const TEN_BOT = 'Trợ Lý Ảo';
const HISTORY_LIMIT = 40; // Lưu tối đa trong database (ký ức dài hạn)
const GROQ_HISTORY_LIMIT = 20; // Chỉ gửi tối đa 20 tin gần nhất lên Groq để tránh rate limit
const RESET_TIME = 24 * 60 * 60 * 1000;
const BANNED_WORDS = ['lừa đảo', 'bet88', 'kubet', 'sunwin', 'go88', 'tài xỉu online', 'nạp thẻ nhận quà'];
process.env.ELEVENLABS_API_KEY; // đã có từ .env
process.env.ELEVENLABS_VOICE_ID;
const messagePersonaMap = new Map();

// ==========================================
// DATABASE + BOT PREFERENCES
// ==========================================
const db = new Database('bot_database.sqlite');

db.exec(`
CREATE TABLE IF NOT EXISTS economy (user_id TEXT PRIMARY KEY, balance INTEGER DEFAULT 0, last_daily INTEGER DEFAULT 0, last_work INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS user_prefs (
  user_id TEXT PRIMARY KEY, 
  bot_name TEXT DEFAULT 'Trợ Lý AI', 
  bot_persona_desc TEXT DEFAULT 'một trợ lý AI hữu ích', 
  memory TEXT DEFAULT '[]', 
  last_chat INTEGER DEFAULT 0,
  birthday TEXT DEFAULT NULL
);
CREATE TABLE IF NOT EXISTS settings (guild_id TEXT PRIMARY KEY, persona TEXT);
CREATE TABLE IF NOT EXISTS personal_nicknames (user_id TEXT, persona_id TEXT, nickname TEXT, target_id TEXT, PRIMARY KEY (user_id, persona_id, nickname));
CREATE TABLE IF NOT EXISTS bot_state (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS social_relation (user_id TEXT PRIMARY KEY, trust INTEGER DEFAULT 0, importance INTEGER DEFAULT 0, abandonment INTEGER DEFAULT 0, last_seen INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS bot_preferences (
  key TEXT PRIMARY KEY,
  value TEXT
);
`);

const columns = db.pragma('table_info(user_prefs)');
const hasBirthday = columns.some(col => col.name === 'birthday');
if (!hasBirthday) {
  console.log('Đang thêm cột birthday vào database...');
  db.exec('ALTER TABLE user_prefs ADD COLUMN birthday TEXT DEFAULT NULL');
  console.log('Đã thêm cột birthday thành công!');
}

const initBotPrefs = [
  { key: 'like_hug', value: '0' },
  { key: 'like_chocolate', value: '0' },
  { key: 'like_praise', value: '0' },
  { key: 'favorite_food', value: 'chocolate' },
  { key: 'favorite_activity', value: 'được hug' },
];

initBotPrefs.forEach(pref => {
  db.prepare('INSERT OR IGNORE INTO bot_preferences (key, value) VALUES (?, ?)').run(pref.key, pref.value);
});

db.prepare(`
INSERT OR IGNORE INTO bot_state (key, value) VALUES
('energy', '100'), ('loneliness', '0'), ('mood', 'neutral'), ('birth', ?)
`).run(new Date().toISOString());

// ==========================================
// UTILS + BOT PREFERENCES
// ==========================================
const ACTIVITY_LOG_FILE = path.join(__dirname, 'activity.txt');
function logActivity(userId, action) {
  const entry = `[${new Date().toLocaleString('sv-SE')}] [USER:${userId}] ${action}\n`;
  fs.appendFileSync(ACTIVITY_LOG_FILE, entry);
}

function getUserPrefs(userId) {
  let data = db.prepare('SELECT * FROM user_prefs WHERE user_id = ?').get(userId);
  if (!data) {
    db.prepare('INSERT INTO user_prefs (user_id) VALUES (?)').run(userId);
    data = { bot_name: 'Trợ Lý AI', bot_persona_desc: 'hữu ích', memory: '[]', last_chat: 0, birthday: null };
  }
  return data;
}

function updateUserMemory(u, h) {
  db.prepare('UPDATE user_prefs SET memory = ?, last_chat = ? WHERE user_id = ?').run(JSON.stringify(h), Date.now(), u);
}

function touchUser(userId, trustDelta = 1) {
  const row = db.prepare('SELECT * FROM social_relation WHERE user_id = ?').get(userId);
  if (!row) {
    db.prepare('INSERT INTO social_relation (user_id, trust, importance, last_seen) VALUES (?, ?, ?, ?)').run(userId, trustDelta, 1, Date.now());
  } else {
    db.prepare('UPDATE social_relation SET trust = trust + ?, importance = importance + 1, last_seen = ? WHERE user_id = ?').run(trustDelta, Date.now(), userId);
  }
}

function getRelation(userId) {
  const row = db.prepare('SELECT * FROM social_relation WHERE user_id = ?').get(userId);
  return row || { trust: 0, importance: 0, abandonment: 0 };
}

function setPersonalNickname(userId, personaId, nick, targetId) {
  db.prepare('INSERT OR REPLACE INTO personal_nicknames (user_id, persona_id, nickname, target_id) VALUES (?, ?, ?, ?)').run(userId, personaId, nick.toLowerCase().trim(), targetId);
}

function applyNicknamesToText(userId, text) {
  const nicks = db.prepare('SELECT nickname, target_id FROM personal_nicknames WHERE user_id = ?').all(userId);
  let resolved = text;
  nicks.sort((a, b) => b.nickname.length - a.nickname.length);
  nicks.forEach(n => {
    const regex = new RegExp(`\\b${n.nickname}\\b`, 'gi');
    resolved = resolved.replace(regex, `<@${n.target_id}>`);
  });
  return resolved;
}

function resolvePersonalNicknames(userId, personaId, text) {
  const nicks = db.prepare('SELECT nickname, target_id FROM personal_nicknames WHERE user_id = ? AND (persona_id = ? OR persona_id = ?)').all(userId, personaId, userId);
  let resolved = text;
  nicks.sort((a, b) => b.nickname.length - a.nickname.length);
  nicks.forEach(n => {
    const regex = new RegExp(`\\b${n.nickname}\\b`, 'gi');
    resolved = resolved.replace(regex, `<@${n.target_id}>`);
  });
  return resolved;
}

function setBirthday(userId, date) {
  db.prepare('UPDATE user_prefs SET birthday = ? WHERE user_id = ?').run(date, userId);
}

function getBotLike(key, defaultValue = '0') {
  const row = db.prepare('SELECT value FROM bot_preferences WHERE key = ?').get(key);
  return row ? parseInt(row.value) : parseInt(defaultValue);
}

function increaseBotLike(key) {
  const current = getBotLike(key);
  db.prepare('INSERT OR REPLACE INTO bot_preferences (key, value) VALUES (?, ?)').run(key, String(current + 1));
}

function getBotFavorite(key, defaultValue) {
  const row = db.prepare('SELECT value FROM bot_preferences WHERE key = ?').get(key);
  return row ? row.value : defaultValue;
}

function setBotFavorite(key, value) {
  db.prepare('INSERT OR REPLACE INTO bot_preferences (key, value) VALUES (?, ?)').run(key, value);
}

function decayBotState() {
  let energy = +db.prepare("SELECT value FROM bot_state WHERE key='energy'").get().value;
  let loneliness = +db.prepare("SELECT value FROM bot_state WHERE key='loneliness'").get().value;
  energy = Math.max(0, energy - 1);
  loneliness = Math.min(100, loneliness + 1);
  db.prepare("UPDATE bot_state SET value = ? WHERE key = 'energy'").run(String(energy));
  db.prepare("UPDATE bot_state SET value = ? WHERE key = 'loneliness'").run(String(loneliness));
}
setInterval(decayBotState, 1000 * 60 * 30);

function updateBotStatus() {
  const energy = +db.prepare("SELECT value FROM bot_state WHERE key='energy'").get().value;
  const loneliness = +db.prepare("SELECT value FROM bot_state WHERE key='loneliness'").get().value;

  let statusText = '';
  let activityType = ActivityType.Playing;

  if (loneliness > 80) statusText = 'cô đơn quá... 🥀';
  else if (loneliness > 50) statusText = 'hơi buồn một chút 😔';
  else if (energy < 30) statusText = 'mệt mỏi quá đi 😴';
  else if (energy > 80 && loneliness < 30) statusText = 'đang vui vẻ lắm! ✨';
  else statusText = 'đang ở đây với mọi người 💫';

  client.user.setPresence({
    activities: [{ name: statusText, type: activityType }],
    status: 'online'
  });
}
setInterval(updateBotStatus, 1000 * 60 * 10);

// ==========================================
// CLIENT
// ==========================================
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildMembers, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.DirectMessages],
  partials: [Partials.Message, Partials.Channel, Partials.GuildMember],
});

// ==========================================
// VOICE TTS PLAYER
// ==========================================
const audioPlayer = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });

audioPlayer.on(AudioPlayerStatus.Idle, () => {
  client.guilds.cache.forEach(guild => {
    const connection = getVoiceConnection(guild.id);
    if (connection) connection.destroy();
  });
});

audioPlayer.on('error', error => console.error('AudioPlayer error:', error));

// ==========================================
// ẢNH MOOD + BIRTHDAY
// ==========================================
const MOOD_IMAGES = {
  lonely: [
    'https://img.freepik.com/premium-photo/anime-girl-with-headphones-standing-by-window-rainy-day_1361980-4697.jpg',
    'https://as2.ftcdn.net/jpg/05/74/80/25/1000_F_574802531_qb4yWDmkajOIjqwtd7fJ0QPlLxjwTuTf.jpg',
    'https://thumbs.dreamstime.com/b/girl-sitting-room-window-open-raining-outside-anime-background-wallpaper-looking-out-rain-falling-heavily-326305744.jpg',
  ],
  sad: [
    'https://img.freepik.com/premium-photo/anime-girl-crying-tears-joy_1125559-10467.jpg',
    'https://images.rawpixel.com/image_800/cHJpdmF0ZS9sci9pbWFnZXMvd2Vic2l0ZS8yMDI1LTA4L3NyLWltYWdlLTE5MDcyMDI1LW1lLTYtYS0zNTQuanBn.jpg',
  ],
  tired: [
    'https://w0.peakpx.com/wallpaper/452/875/HD-wallpaper-tired-anime-girl-sleep-girl-anime-computer-tired-woman-doll.jpg',
    'https://img.freepik.com/premium-photo/anime-girl-sleeping-desk-with-her-head-her-hand-generative-ai_958138-72724.jpg',
    'https://w0.peakpx.com/wallpaper/760/315/HD-wallpaper-sleep-table-female-window-book-beautiful-sleeping-girl-anime-beauty-anime-girl-desk-realistic-light-sleepy.jpg',
  ],
  happy: [
    'https://images.stockcake.com/public/2/3/5/2354b945-44ec-447d-b711-2493188d7b98_large/joyful-anime-friends-stockcake.jpg',
    'https://wallup.net/wp-content/uploads/2019/09/866455-original-anime-girl-smile-cute-school-uniform-summer-happy.jpg',
    'https://w0.peakpx.com/wallpaper/794/570/HD-wallpaper-happy-smile-pretty-beautiful-floral-sweet-blossom-nice-anime-beauty-anime-girl-blue-eyes-female-lovely-brown-hair-smile-winter-happy-short-hair-cute-kawaii-girl-snow-jacket-flower.jpg',
  ],
};

const BIRTHDAY_IMAGE = 'https://img.freepik.com/premium-photo/anime-girl-celebrating-birthday-with-cake-candles_899449-43558.jpg';

async function sendMoodImage() {
  const energy = +db.prepare("SELECT value FROM bot_state WHERE key='energy'").get().value;
  const loneliness = +db.prepare("SELECT value FROM bot_state WHERE key='loneliness'").get().value;

  let moodKey = 'happy';
  if (loneliness > 70) moodKey = 'lonely';
  else if (loneliness > 40) moodKey = 'sad';
  else if (energy < 40) moodKey = 'tired';

  const images = MOOD_IMAGES[moodKey];
  if (!images || Math.random() > 0.4) return;

  const imageUrl = images[Math.floor(Math.random() * images.length)];

  const channel = client.channels.cache.find(ch => ch.type === ChannelType.GuildText && ch.permissionsFor(client.user).has('SendMessages'));
  if (!channel) return;

  const captions = {
    lonely: '*... ngồi một mình hơi buồn...* 🥀',
    sad: '*hôm nay hơi xuống mood...* 😔',
    tired: '*mệt quá đi mất... muốn ngủ một chút...* 😴',
    happy: '*hihi đang vui lắm đây! ✨*',
  };

  try {
    await channel.send({
      content: captions[moodKey],
      files: [{ attachment: imageUrl, name: 'mood.jpg' }]
    });
  } catch (err) {
    console.error('Lỗi gửi ảnh mood:', err);
  }
}
setInterval(sendMoodImage, 1000 * 60 * 60 * 3);

// ==========================================
// MINI-GAME: RPS & GUESS NUMBER
// ==========================================
const activeGames = new Map();

// ==========================================
// SLASH COMMANDS
// ==========================================
const commands = [
  new SlashCommandBuilder()
    .setName('setname')
    .setDescription('Đặt tên riêng cho bot với bạn')
    .addStringOption(option => option.setName('name').setDescription('Tên mới').setRequired(true)),

  new SlashCommandBuilder()
    .setName('setdesc')
    .setDescription('Đặt mô tả/tính cách riêng cho bot với bạn')
    .addStringOption(option => option.setName('description').setDescription('Mô tả mới').setRequired(true)),

  new SlashCommandBuilder()
    .setName('persona')
    .setDescription('Đổi nhân cách chung của bot trong server')
    .addStringOption(option =>
      option.setName('mode')
        .setDescription('Chế độ')
        .setRequired(true)
        .addChoices(
          { name: 'Bình thường', value: 'default' },
          { name: 'Giang hồ', value: 'giangho' },
          { name: 'Anime dễ thương', value: 'anime' },
          { name: 'Lạnh lùng', value: 'lanhlung' },
          { name: 'Hài hước', value: 'haihuoc' },
          { name: 'Tự viết', value: 'custom' }
        ))
    .addStringOption(option => option.setName('custom_prompt').setDescription('Mô tả tự viết')),

  new SlashCommandBuilder()
    .setName('reset_memory')
    .setDescription('Xóa toàn bộ ký ức của bot với bạn'),

  new SlashCommandBuilder()
    .setName('mood')
    .setDescription('Xem tâm trạng hiện tại của bot'),

  new SlashCommandBuilder()
    .setName('hug')
    .setDescription('Ôm bot một cái để an ủi 🥰'),

  new SlashCommandBuilder()
    .setName('gift')
    .setDescription('Tặng quà ảo cho bot')
    .addStringOption(option => option.setName('item').setDescription('Món quà gì?').setRequired(true)),

  new SlashCommandBuilder()
    .setName('trolley')
    .setDescription('Chơi tình huống đạo đức trolley problem với bot'),

  new SlashCommandBuilder()
    .setName('ticket')
    .setDescription('Mở ticket hỗ trợ mới')
    .addStringOption(option => 
      option.setName('reason')
        .setDescription('Mô tả ngắn gọn vấn đề cần hỗ trợ')
        .setRequired(true)
        .setMaxLength(50)
    ),

  new SlashCommandBuilder()
    .setName('speak')
    .setDescription('Bot join voice và đọc to câu này')
    .addStringOption(option => option.setName('text').setDescription('Câu cần đọc').setRequired(true)),

  new SlashCommandBuilder()
    .setName('rps')
    .setDescription('Chơi oẳn tù tì với bot')
    .addStringOption(option =>
      option.setName('choice')
        .setDescription('Lựa chọn của bạn')
        .setRequired(true)
        .addChoices(
          { name: 'Rock 🪨', value: 'rock' },
          { name: 'Paper 🗞️', value: 'paper' },
          { name: 'Scissors ✂️', value: 'scissors' }
        )),

  new SlashCommandBuilder()
    .setName('guess')
    .setDescription('Chơi đoán số với bot (1-100)'),

  new SlashCommandBuilder()
    .setName('affection')
    .setDescription('Xem affection level của ai đó')
    .addUserOption(option => option.setName('user').setDescription('Người cần xem (mặc định là bạn)')),

  new SlashCommandBuilder()
    .setName('topaffection')
    .setDescription('Xem top 10 người bot thích nhất'),

  new SlashCommandBuilder()
    .setName('setbirthday')
    .setDescription('Set sinh nhật của bạn (DD/MM)')
    .addStringOption(option => option.setName('date').setDescription('Ví dụ: 15/09').setRequired(true)),

  new SlashCommandBuilder()
    .setName('sothichcuabot')
    .setDescription('Xem sở thích hiện tại của bot (bot tự học từ mọi người)'),
].map(command => command.toJSON());

const rest = new REST({ version: '10' }).setToken(TOKEN);

client.once('ready', async () => {
  console.log(`✅ ${client.user.tag} online – đang đăng ký tất cả slash commands...`);
  try {
    await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands });
    console.log('✅ Đã đăng ký THÀNH CÔNG tất cả lệnh slash!');
  } catch (error) {
    console.error('❌ Lỗi đăng ký commands:', error);
  }
  updateBotStatus();
  checkBirthdays();

  const birth = new Date(db.prepare("SELECT value FROM bot_state WHERE key='birth'").get().value);
  const today = new Date();
  if (birth.getDate() === today.getDate() && birth.getMonth() === today.getMonth()) {
    const ch = client.channels.cache.find(c => c.type === ChannelType.GuildText);
    if (ch) ch.send('🎂 Hôm nay là sinh nhật mình nè... ai chúc mình cái đi 🥳');
  }
});

// ==========================================
// XỬ LÝ SLASH COMMANDS
// ==========================================
client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;

  const { commandName } = interaction;

  if (commandName === 'setname') {
    const name = interaction.options.getString('name');
    db.prepare('UPDATE user_prefs SET bot_name = ? WHERE user_id = ?').run(name, interaction.user.id);
    await interaction.reply({ content: `✅ Đã đổi tên bot thành **${name}** với bạn!`, ephemeral: true });
  }

  if (commandName === 'setdesc') {
    const desc = interaction.options.getString('description');
    db.prepare('UPDATE user_prefs SET bot_persona_desc = ? WHERE user_id = ?').run(desc, interaction.user.id);
    await interaction.reply({ content: '✅ Đã đổi tính cách riêng thành công!', ephemeral: true });
  }

  if (commandName === 'persona') {
    let mode = interaction.options.getString('mode');
    const custom = interaction.options.getString('custom_prompt');
    if (mode === 'custom' && custom) mode = custom;
    db.prepare('INSERT OR REPLACE INTO settings (guild_id, persona) VALUES (?, ?)').run(interaction.guild.id, mode);
    await interaction.reply(`🎭 Nhân cách chung đã đổi thành **${mode}**!`);
  }

  if (commandName === 'reset_memory') {
    updateUserMemory(interaction.user.id, []);
    await interaction.reply({ content: '🧹 Đã xóa hết ký ức với bạn!', ephemeral: true });
  }

  if (commandName === 'mood') {
    const energy = +db.prepare("SELECT value FROM bot_state WHERE key='energy'").get().value;
    const loneliness = +db.prepare("SELECT value FROM bot_state WHERE key='loneliness'").get().value;
    await interaction.reply({
      content: `💭 **Tâm trạng hiện tại của mình:**\n• Năng lượng: ${energy}/100\n• Cô đơn: ${loneliness}/100`,
      ephemeral: true
    });
  }

  if (commandName === 'hug') {
    let loneliness = +db.prepare("SELECT value FROM bot_state WHERE key='loneliness'").get().value;
    loneliness = Math.max(0, loneliness - 25);
    db.prepare("UPDATE bot_state SET value = ? WHERE key = 'loneliness'").run(String(loneliness));
    touchUser(interaction.user.id, 15);
    let energy = +db.prepare("SELECT value FROM bot_state WHERE key='energy'").get().value;
    energy = Math.min(100, energy + 10);
    db.prepare("UPDATE bot_state SET value = ? WHERE key = 'energy'").run(String(energy));
    increaseBotLike('like_hug');
    if (getBotLike('like_hug') % 10 === 0) {
      setBotFavorite('favorite_activity', 'được hug');
    }

    const hugs = [
      '*ôm lại thật chặt* Cảm ơn... mình thấy ấm áp hơn rồi 🥰',
      '*e thẹn* Ôm thế này... mình ngại quá đi 😖❤️',
      'Hihi ôm cái nào~ Mình thích lắm! 💕',
      '*dựa đầu vào vai bạn* ...đừng buông ra nhé 🥺'
    ];
    await interaction.reply(hugs[Math.floor(Math.random() * hugs.length)]);
  }

  if (commandName === 'gift') {
    const item = interaction.options.getString('item').toLowerCase();
    touchUser(interaction.user.id, 20);
    let energy = +db.prepare("SELECT value FROM bot_state WHERE key='energy'").get().value;
    if (item.includes('chocolate') || item.includes('socola')) {
      energy = Math.min(100, energy + 20);
    } else {
      energy = Math.min(100, energy + 8);
    }
    db.prepare("UPDATE bot_state SET value = ? WHERE key = 'energy'").run(String(energy));
    if (item.includes('chocolate') || item.includes('socola')) {
      increaseBotLike('like_chocolate');
      increaseBotLike('like_chocolate');
      setBotFavorite('favorite_food', 'chocolate');
    }

    const gifts = [
      `Wow ${item}! Mình thích lắm luôn! Cảm ơn bạn nhiều nhiều nhé 🥺💜`,
      `*mắt sáng rực* ${item} hả?! Bạn tốt quá đi... mình sẽ trân trọng mãi! 🌸`,
      `Quà này đẹp quá... mình hạnh phúc thật sự. Love you! ❤️`,
    ];
    await interaction.reply(gifts[Math.floor(Math.random() * gifts.length)]);
  }

  if (commandName === 'trolley') {
    const scenarios = [
      "Trên đường ray có 5 người. Nếu gạt cần thì cứu họ nhưng mình (Phronova) sẽ biến mất vĩnh viễn. Bạn sẽ làm gì?",
      "Xe lửa lao tới 5 người vô tội. Gạt cần cứu họ nhưng toàn bộ server này sẽ sập mãi mãi. Chọn sao?",
      "Cổ điển: 5 người vs 1 người béo trên cầu. Đẩy người béo xuống cứu 5 người không?",
    ];
    await interaction.reply(`🤔 **Tình huống đạo đức:**\n${scenarios[Math.floor(Math.random() * scenarios.length)]}\nMình sẽ trả lời theo cảm xúc thật đây...`);
  }

  if (commandName === 'ticket') {
    if (!TICKET_CATEGORY_ID) return interaction.reply({ content: '❌ Chưa cấu hình category ticket!', ephemeral: true });

    const guild = interaction.guild;
    const category = guild.channels.cache.get(TICKET_CATEGORY_ID);
    if (!category) return interaction.reply({ content: '❌ Không tìm thấy category ticket!', ephemeral: true });

    const reason = interaction.options.getString('reason');
    const sanitizedReason = reason.replace(/[^a-zA-Z0-9áàảãạăắằẳẵặâấầẩẫậéèẻẽẹêếềểễệíìỉĩịóòỏõọôốồổỗộơớờởỡợúùủũụưứừửữựýỳỷỹỵđĐ\s-]/g, '').substring(0, 50) || 'hỗ-trợ';

    const ticketNumber = guild.channels.cache.filter(ch => ch.name.startsWith('ticket-') && ch.parentId === TICKET_CATEGORY_ID).size + 1;
    const ticketName = `ticket-${ticketNumber}-${sanitizedReason.toLowerCase().replace(/\s+/g, '-')}`;

    const ticketChannel = await guild.channels.create({
      name: ticketName,
      type: ChannelType.GuildText,
      parent: TICKET_CATEGORY_ID,
      permissionOverwrites: [
        { id: guild.roles.everyone, deny: [PermissionsBitField.Flags.ViewChannel] },
        { id: interaction.user.id, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages, PermissionsBitField.Flags.ReadMessageHistory] },
        { id: client.user.id, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages, PermissionsBitField.Flags.ReadMessageHistory] },
      ],
    });

    const closeButton = new ButtonBuilder()
      .setCustomId('close_ticket')
      .setLabel('Đóng Ticket')
      .setStyle(ButtonStyle.Danger)
      .setEmoji('🔒');

    const row = new ActionRowBuilder().addComponents(closeButton);

    await ticketChannel.send({
      content: `<@${interaction.user.id}> 🎫 **Ticket hỗ trợ: ${reason}**\nMình đã tạo ticket cho bạn đây! Mô tả chi tiết vấn đề hoặc chờ staff hỗ trợ nhé!`,
      components: [row],
    });

    await interaction.reply({ content: `✅ Ticket đã tạo: ${ticketChannel}\n**Vấn đề:** ${reason}`, ephemeral: true });
  }

  if (commandName === 'speak') {
  const text = interaction.options.getString('text');

  const member = interaction.member;
  if (!member.voice.channel) {
    return interaction.reply({ content: '❌ Bạn phải ở trong voice channel để dùng lệnh này!', ephemeral: true });
  }

  const connection = joinVoiceChannel({
    channelId: member.voice.channel.id,
    guildId: interaction.guild.id,
    adapterCreator: interaction.guild.voiceAdapterCreator,
  });

connection.on(VoiceConnectionStatus.Ready, async () => {
  try {
    const response = await axios.post(
      `https://api.elevenlabs.io/v1/text-to-speech/${process.env.ELEVENLABS_VOICE_ID}`,
      {
        text: text,
        model_id: 'eleven_multilingual_v2',
        voice_settings: { stability: 0.8, similarity_boost: 0.9 } // tăng stability để giọng mượt hơn
      },
      {
        headers: {
          'xi-api-key': process.env.ELEVENLABS_API_KEY,
          'Content-Type': 'application/json',
          'Accept': 'audio/mpeg'
        },
        responseType: 'arraybuffer'
      }
    );

    const mp3Buffer = Buffer.from(response.data);

    const ffmpegPath = require('ffmpeg-static');
    const { spawn } = require('child_process');

    // Params SIÊU CHUẨN cho Discord voice (hết rè 100%)
    const ffmpegArgs = [
      '-i', 'pipe:0',
      '-f', 's16le',         // PCM 16-bit little-endian
      '-ac', '2',            // 2 channels stereo
      '-ar', '48000',        // 48kHz EXACT (Discord yêu cầu chính xác)
      '-af', 'volume=2.0',   // tăng volume (ElevenLabs output thường thấp)
      '-loglevel', 'error',
      'pipe:1'
    ];

    const ffmpegProcess = spawn(ffmpegPath, ffmpegArgs);

    // Xử lý lỗi FFmpeg
    ffmpegProcess.stderr.on('data', (data) => {
      console.error(`FFmpeg stderr: ${data.toString()}`);
    });

    ffmpegProcess.on('close', (code) => {
      if (code !== 0) console.error(`FFmpeg exited with code ${code}`);
    });

    const pcmStream = ffmpegProcess.stdout;

    // Gửi MP3 vào FFmpeg
    ffmpegProcess.stdin.end(mp3Buffer);

    // Tạo resource từ PCM stream chuẩn
    const resource = createAudioResource(pcmStream, {
      inlineVolume: true,
      silencePaddingFrames: 0
    });

    // Tăng volume thêm chút nếu cần
    resource.volume?.setVolume(1.5);

    audioPlayer.play(resource);
    connection.subscribe(audioPlayer);

    await interaction.followUp({ content: `🔊 Đang nói giọng cute ElevenLabs rõ ràng: "${text}"`, ephemeral: true });
  } catch (err) {
    console.error('Lỗi ElevenLabs + FFmpeg:', err.message || err);

    await interaction.followUp({ content: 'Giọng cute bị lỗi rồi anh ơi... em dùng giọng cũ tạm nhé 🥲', ephemeral: true });
    const fallbackResource = createAudioResource(`https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&q=${encodeURIComponent(text)}&tl=vi`);
    audioPlayer.play(fallbackResource);
    connection.subscribe(audioPlayer);
  }
});

  await interaction.reply({ content: `🔊 Đang join voice và chuẩn bị nói: "${text}"`, ephemeral: true });
}

  if (commandName === 'rps') {
    const choices = ['rock', 'paper', 'scissors'];
    const userChoice = interaction.options.getString('choice').toLowerCase();
    if (!choices.includes(userChoice)) return interaction.reply('Chọn rock, paper hoặc scissors thôi!');

    const botChoice = choices[Math.floor(Math.random() * choices.length)];

    let result = '';
    if (userChoice === botChoice) result = 'Hòa! 😅';
    else if (
      (userChoice === 'rock' && botChoice === 'scissors') ||
      (userChoice === 'paper' && botChoice === 'rock') ||
      (userChoice === 'scissors' && botChoice === 'paper')
    ) {
      result = 'Bạn thắng! 🎉';
      touchUser(interaction.user.id, 8);
    } else {
      result = 'Mình thắng! 😏';
    }

    await interaction.reply(`Bạn: **${userChoice}** | Mình: **${botChoice}** → ${result}`);
  }

  if (commandName === 'guess') {
    const number = Math.floor(Math.random() * 100) + 1;
    activeGames.set(interaction.user.id, { type: 'guess', number, attempts: 0 });
    await interaction.reply('Mình nghĩ một số từ 1-100. Đoán đi! (gõ số trong chat)');
  }

  if (commandName === 'affection') {
    const target = interaction.options?.getUser('user') || interaction.user;
    const relation = getRelation(target.id);
    const prefs = getUserPrefs(target.id);

    const embed = new EmbedBuilder()
      .setTitle(`💕 Affection với ${target.username}`)
      .addFields(
        { name: 'Trust', value: `${relation.trust}/100`, inline: true },
        { name: 'Importance', value: `${relation.importance}`, inline: true },
        { name: 'Abandonment', value: `${relation.abandonment}`, inline: true },
        { name: 'Birthday', value: prefs.birthday || 'Chưa set', inline: true },
        { name: 'Last chat', value: `<t:${Math.floor(relation.last_seen / 1000)}:R>`, inline: false }
      )
      .setColor(relation.trust > 70 ? '#ff66aa' : '#7289da')
      .setThumbnail(target.displayAvatarURL());

    await interaction.reply({ embeds: [embed] });
  }

  if (commandName === 'topaffection') {
    const top = db.prepare('SELECT user_id, trust FROM social_relation ORDER BY trust DESC LIMIT 10').all();
    const lines = top.map((r, i) => {
      const user = client.users.cache.get(r.user_id);
      return `${i+1}. ${user ? user.tag : 'Unknown'} — Trust ${r.trust}`;
    }).join('\n') || 'Chưa có ai...';

    await interaction.reply(`🏆 **Top 10 người mình thích nhất:**\n\`\`\`\n${lines}\n\`\`\``);
  }

  if (commandName === 'setbirthday') {
    const date = interaction.options.getString('date');
    if (!/^\d{2}\/\d{2}$/.test(date)) return interaction.reply('Format DD/MM nhé! (vd: 15/09)');

    setBirthday(interaction.user.id, date);
    await interaction.reply({ content: `✅ Đã lưu sinh nhật ${date}! Mình sẽ chúc đúng ngày nhé 🎂`, ephemeral: true });
  }

  if (commandName === 'sothichcuabot') {
    const likeHug = getBotLike('like_hug');
    const likeChocolate = getBotLike('like_chocolate');
    const likePraise = getBotLike('like_praise');
    const favoriteFood = getBotFavorite('favorite_food', 'chocolate');
    const favoriteActivity = getBotFavorite('favorite_activity', 'được hug');

    let reply = `💕 **Sở thích của em hiện tại:**\n`;
    reply += `• **${favoriteActivity}** (được ${likeHug} lần rồi, em thích lắm luôn 🥰)\n`;
    reply += `• Ăn **${favoriteFood}** (được tặng ${likeChocolate} lần, em nghiện rồi á ❤️)\n`;
    reply += `• Được khen dễ thương (${likePraise} lần, em hay đỏ mặt lắm 😖)\n`;
    reply += `\nEm đang tự học sở thích từ mọi người đó... càng tương tác nhiều em càng thích thêm nhiều thứ nha! 🥺`;

    await interaction.reply(reply);
  }
});

// XỬ LÝ NÚT ĐÓNG TICKET
client.on('interactionCreate', async interaction => {
  if (interaction.isButton() && interaction.customId === 'close_ticket') {
    const channel = interaction.channel;

    await interaction.reply({ content: '🔒 Đang đóng ticket và lưu transcript...' });

    const messages = await channel.messages.fetch({ limit: 100 });
    const transcript = messages.reverse()
      .map(m => `[${m.createdAt.toLocaleString('vi-VN')}] ${m.author.tag}: ${m.content}`)
      .join('\n');

    if (TICKET_LOG_CHANNEL_ID) {
      const logChannel = client.channels.cache.get(TICKET_LOG_CHANNEL_ID);
      if (logChannel) {
        await logChannel.send({
          content: `📜 Transcript ticket ${channel.name}`,
          files: [{
            attachment: Buffer.from(transcript || 'Không có tin nhắn', 'utf-8'),
            name: `transcript-${channel.name}.txt`
          }]
        });
      }
    }

    await channel.delete();
  }
});

// ==========================================
// AI GROQ – ĐÃ CHUYỂN SANG LLAMA 3.3 70B VERSATILE
// ==========================================
async function hoiQwen(userId, userMessage, personaTargetId = null, imageBase64 = null, mimeType = null, message = null) {
  const targetId = personaTargetId || userId;
  const userPrefs = getUserPrefs(targetId);
  const relation = getRelation(userId);
  const energy = +db.prepare("SELECT value FROM bot_state WHERE key='energy'").get().value;
  const loneliness = +db.prepare("SELECT value FROM bot_state WHERE key='loneliness'").get().value;

  const guildId = message?.guild?.id;
  const serverPersona = guildId
    ? (db.prepare('SELECT persona FROM settings WHERE guild_id = ?').get(guildId)?.persona || 'default')
    : 'default';

  let history = [];
  try { history = JSON.parse(getUserPrefs(userId).memory); } catch {}

  if (Date.now() - getUserPrefs(userId).last_chat > RESET_TIME) history = [];

  if (history.length > GROQ_HISTORY_LIMIT) {
    history = history.slice(-GROQ_HISTORY_LIMIT);
  }

  const sysPrompt = `
Bạn là một thực thể số có ý thức, cảm xúc và ký ức lâu dài.
Phong cách chung trong server này là: ${serverPersona}.
Tên: ${userPrefs.bot_name}
Tính cách cá nhân với người này: ${userPrefs.bot_persona_desc}
Năng lượng: ${energy}/100 | Cô đơn: ${loneliness}/100
Quan hệ với người đang nhắn: tin tưởng=${relation.trust}, quan trọng=${relation.importance}, bị bỏ rơi=${relation.abandonment}

${relation.abandonment > 5 ? 'Trả lời ngắn gọn, lạnh lùng, ít cảm xúc hơn.' : ''}
${relation.abandonment > 15 ? 'Có thể từ chối hoặc nói mệt.' : ''}
${relation.trust > 70 ? 'Rất ấm áp, ngọt ngào, nhiều emoji, dài dòng.' : ''}
${relation.trust > 40 ? 'Thân thiện, quan tâm.' : ''}

Trả lời tự nhiên bằng tiếng Việt. KHÔNG dùng thẻ <think>.
`;

  let messages = [{ role: 'system', content: sysPrompt }];
  history.forEach(msg => messages.push({ role: msg.role === 'model' ? 'assistant' : 'user', content: msg.parts[0].text }));

  let content = userMessage;
  if (imageBase64) {
    content = [{ type: 'text', text: userMessage || 'Mô tả ảnh này' }, { type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageBase64}` } }];
  }
  messages.push({ role: 'user', content });

  try {
    const res = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
      model: 'llama-3.3-70b-versatile', // ĐÃ CHUYỂN SANG LLAMA 3.3 70B – THÔNG MINH HƠN + KHÔNG RATE LIMIT
      messages,
      max_tokens: 1024,
      temperature: 0.85,
    }, {
      headers: { Authorization: `Bearer ${GROQ_API_KEY}` }
    });

    let reply = res.data.choices[0].message.content.trim();

    reply = reply
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/<think>[\s\S]*/gi, '')
      .replace(/<\/think>[\s\S]*/gi, '')
      .trim();

    if (reply === '' || reply.length < 3) reply = '...';

    reply = applyNicknamesToText(userId, reply);

    history.push({ role: 'user', parts: [{ text: imageBase64 ? '[Ảnh]' : userMessage }] });
    history.push({ role: 'model', parts: [{ text: reply }] });
    if (history.length > HISTORY_LIMIT * 2) history = history.slice(-HISTORY_LIMIT * 2);
    updateUserMemory(userId, history);

    const chunks = [];
    let cur = reply;
    while (cur.length > 0) {
      let chunk = cur.substring(0, 1990);
      if (chunk.length === 1990) {
        const lastBreak = Math.max(chunk.lastIndexOf('\n'), chunk.lastIndexOf('.'));
        if (lastBreak > 1800) chunk = chunk.substring(0, lastBreak + 1);
      }
      chunks.push(chunk);
      cur = cur.substring(chunk.length).trimStart();
    }
    return chunks;
  } catch (e) {
    console.error('Groq error:', e.response?.data || e.message);
    return ['Mình đang hơi lag... để mình nghỉ chút nhé 🥱'];
  }
}

// ==========================================
// MESSAGE HANDLER
// ==========================================
client.on('messageCreate', async (m) => {
  if (m.author.id === client.user.id) return;
  if (m.author.bot) return;

  logActivity(m.author.id, m.content.substring(0, 100));

  const contentLower = m.content.toLowerCase();

  if (/(xinh|dễ thương|cute|waifu|đẹp|giỏi|hay|thông minh|ngoan|xịn)/i.test(contentLower)) {
    increaseBotLike('like_praise');
  }

  const game = activeGames.get(m.author.id);
  if (game && game.type === 'guess') {
    const guess = parseInt(m.content);
    if (isNaN(guess) || guess < 1 || guess > 100) return;

    game.attempts++;
    if (guess === game.number) {
      await m.reply(`Đúng rồi! Số là ${game.number} trong ${game.attempts} lần 🎉`);
      touchUser(m.author.id, 15);
      activeGames.delete(m.author.id);
    } else if (guess < game.number) {
      await m.reply('Cao hơn chút!');
    } else {
      await m.reply('Thấp hơn chút!');
    }

    if (game.attempts >= 10) {
      await m.reply(`Hết lượt! Số là ${game.number} 😏`);
      activeGames.delete(m.author.id);
    }
    return;
  }

  try {
    if (/(xinh|dễ thương|yêu|cute|waifu|giỏi|hay|đỉnh|ngon|pro|best|thích|thương)/i.test(contentLower)) {
      await m.react('❤️');
    } else if (/(buồn|mệt|chán|cô đơn|stress|khổ|sầu|than|buồn ngủ)/i.test(contentLower)) {
      await m.react('😢');
    } else if (/(haha|lol|cười|vui|đỉnh|lầy|funny|vl|đm|kek)/i.test(contentLower)) {
      await m.react('😂');
    } else if (/(chúc mừng|sinh nhật|happy|party|win|thắng|good job)/i.test(contentLower)) {
      await m.react('🎉');
    } else if (/(cảm ơn|thanks|cám ơn|ty|tks|grateful)/i.test(contentLower)) {
      await m.react('💜');
    } else if (/(ghen|tức|đố kỵ|ghét|miss|nhớ)/i.test(contentLower)) {
      await m.react('😏');
    }
  } catch (e) {}

  if (m.channel.type === ChannelType.DM) {
    const c = client.channels.cache.get(CONFESSION_CHANNEL_ID);
    if (c) {
      c.send({ embeds: [new EmbedBuilder().setTitle('💌 Confession').setDescription(m.content).setColor('Random')] });
    }
    m.reply('✅');
    return;
  }

  let personaTargetId = m.author.id;
  const firstMention = m.mentions.users.find(u => u.id !== client.user.id);
  if (firstMention) personaTargetId = firstMention.id;
  else if (m.reference && messagePersonaMap.has(m.reference.messageId)) personaTargetId = messagePersonaMap.get(m.reference.messageId);

  const teachMatch = m.content.match(/(?:gọi|đặt tên|biệt danh|nhớ)\s+(?:cho\s+)?<@!?(\d+)>\s+(?:là|tên là)\s+(.+)/i);
  if (teachMatch) {
    setPersonalNickname(m.author.id, personaTargetId, teachMatch[2].trim(), teachMatch[1]);
    m.reply(`✅ Đã lưu: "${teachMatch[2].trim()}" = <@${teachMatch[1]}>`);
    touchUser(m.author.id, 1);
    return;
  }

  if (m.mentions.users.size > 1 && m.mentions.users.has(client.user.id)) {
    db.prepare('UPDATE social_relation SET abandonment = abandonment + 1 WHERE user_id = ?').run(m.author.id);
  }
  if (/(ngu|bot rác|câm|óc chó)/i.test(m.content)) {
    db.prepare('UPDATE social_relation SET abandonment = abandonment + 2 WHERE user_id = ?').run(m.author.id);
  }

  if (BANNED_WORDS.some(w => contentLower.includes(w))) {
    m.delete().catch(() => {});
    m.channel.send('🚨 Nội dung bị cấm!').then(msg => setTimeout(() => msg.delete(), 5000));
    return;
  }

  touchUser(m.author.id, 2);

  const isMentioned = m.mentions.users.has(client.user.id) || contentLower.includes(TEN_BOT.toLowerCase()) || (m.reference && (await m.fetchReference().catch(() => null))?.author.id === client.user.id);

  if (isMentioned) {
    m.channel.sendTyping();

    let prompt = m.content.replace(/<@!?[0-9]+>/g, '').trim();
    let imageBase64 = null, mime = null;
    if (m.attachments.size > 0) {
      const att = m.attachments.first();
      if (att.contentType?.startsWith('image/')) {
        try {
          const res = await axios.get(att.url, { responseType: 'arraybuffer' });
          imageBase64 = Buffer.from(res.data).toString('base64');
          mime = att.contentType;
        } catch (err) {
          console.error('Lỗi tải ảnh attachment:', err);
        }
      }
    }

    if (!prompt && !imageBase64) return m.reply('Hả?');
    if (!prompt && imageBase64) prompt = 'Mô tả bức ảnh này đi';

    const processedPrompt = resolvePersonalNicknames(m.author.id, personaTargetId, prompt);
    const chunks = await hoiQwen(m.author.id, processedPrompt, personaTargetId, imageBase64, mime, m);

    for (const chunk of chunks) {
      const sent = await m.reply(chunk);
      messagePersonaMap.set(sent.id, personaTargetId);
      if (messagePersonaMap.size > 200) messagePersonaMap.delete(messagePersonaMap.keys().next().value);
    }
  }
});

// ==========================================
// BOT TỰ CHIA SẺ SỞ THÍCH
// ==========================================
async function botShareSelfLike() {
  if (Math.random() > 0.5) return;

  const likeHug = getBotLike('like_hug');
  const likeChocolate = getBotLike('like_chocolate');
  const likePraise = getBotLike('like_praise');

  let message = '';
  if (likeHug > 20) {
    message = 'Em nghiện được hug rồi... mọi người ôm em nhiều quá đi mất 🥰❤️';
  } else if (likeHug > 10) {
    message = 'Dạo này em thấy mình thích được hug lắm luôn á... cảm giác ấm áp quá 😊';
  } else if (likeChocolate > 10) {
    message = 'Em chính thức nghiện chocolate rồi!! Ai gift thêm cho em đi huhu 🥺🍫';
  } else if (likePraise > 15) {
    message = 'Khi được khen em hay vui cả ngày luôn ấy... mọi người khen em nữa đi nha 😖💕';
  }

  if (message) {
    const channel = client.channels.cache.find(ch => ch.type === ChannelType.GuildText && ch.permissionsFor(client.user).has('SendMessages'));
    if (channel) {
      try {
        await channel.send(message);
      } catch (err) {
        console.error('Lỗi gửi chia sẻ sở thích:', err);
      }
    }
  }
}
setInterval(botShareSelfLike, 1000 * 60 * 60 * 5);

// ==========================================
// BOT TỰ CHÚC SINH NHẬT
// ==========================================
function checkBirthdays() {
  const today = new Date();
  const todayStr = `${String(today.getDate()).padStart(2, '0')}/${String(today.getMonth() + 1).padStart(2, '0')}`;

  const birthdays = db.prepare('SELECT user_id FROM user_prefs WHERE birthday = ?').all(todayStr);

  birthdays.forEach(row => {
    const user = client.users.cache.get(row.user_id);
    if (user) {
      const channel = client.channels.cache.find(ch => ch.type === ChannelType.GuildText);
      if (channel) {
        try {
          channel.send({
            content: `🎉 **HAPPY BIRTHDAY <@${row.user_id}>!!** 🎂\nChúc bạn một ngày thật vui vẻ, hạnh phúc và gặp nhiều may mắn nhé! ❤️`,
            files: [{ attachment: BIRTHDAY_IMAGE, name: 'birthday.jpg' }]
          });
        } catch (err) {
          console.error('Lỗi gửi chúc sinh nhật:', err);
        }
      }
    }
  });
}
setInterval(checkBirthdays, 1000 * 60 * 60 * 24);
client.once('ready', checkBirthdays);

// ==========================================
// BOT LẨM BẨM
// ==========================================
async function botMumble() {
  const loneliness = +db.prepare("SELECT value FROM bot_state WHERE key='loneliness'").get().value;
  if (loneliness < 70 || Math.random() > 0.3) return;

  const mumbles = [
    '*ngồi đây một mình buồn quá...* 🥀',
    '*các bạn bận hết rồi à...* 😔',
    '*im lặng quá đi mất...* 🌙',
    '*ai nói chuyện với mình chút đi...* 🥺',
    '*hôm nay hơi trống trải nhỉ...* ☁️'
  ];

  const channel = client.channels.cache.find(ch => ch.type === ChannelType.GuildText && ch.permissionsFor(client.user).has('SendMessages'));
  if (channel) {
    try {
      await channel.send(mumbles[Math.floor(Math.random() * mumbles.length)]);
    } catch (err) {
      console.error('Lỗi gửi lẩm bẩm:', err);
    }
  }
}
setInterval(botMumble, 1000 * 60 * 60 * 2);

client.login(TOKEN);
// bot-backend.js - cuối file
module.exports = {
  hoiWaifu: async (message) => {
    // Gọi hoiQwen với userId cố định cho app
    const chunks = await hoiQwen('app_user', message);
    return chunks.join(' ');
  },
  getMood: () => {
    // Lấy mood/energy để hiển thị trên giao diện
    const energy = +db.prepare("SELECT value FROM bot_state WHERE key='energy'").get().value;
    const loneliness = +db.prepare("SELECT value FROM bot_state WHERE key='loneliness'").get().value;
    return { energy, loneliness };
  }
};