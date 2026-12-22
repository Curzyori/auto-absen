import { config } from './config.js';
import {
  state,
  saveState,
  logActivity,
  isCourseEnabled,
  getEffectiveConfig,
} from './store.js';
import { DEFAULT_PRESET, parsePreset, formatPreset } from './presets.js';
import {
  fetchCoursesCached,
  getLastCourses,
  manualAbsen,
  manualKuesioner,
  recentLog,
  runAutoCycle,
  runtimeInfo,
  statusReport,
} from './service.js';
import { sleep, formatTime } from './util.js';

const API_BASE = `https://api.telegram.org/bot${config.telegramToken}`;
const OWNER_ID = config.ownerId;

let offset = 0;

async function api(method, payload, timeoutMs = 20000) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(`${API_BASE}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = await response.json().catch(() => null);
      if (!json?.ok) {
        throw new Error(`Telegram ${method}: ${json?.description || `HTTP ${response.status}`}`);
      }
      return json.result;
    } catch (error) {
      const retryable = error instanceof TypeError
        || error.name === 'TimeoutError'
        || error.name === 'AbortError';
      if (!retryable || attempt === 2) throw error;
      lastError = error;
      await sleep(500 * (attempt + 1));
    }
  }
  throw lastError;
}

function splitText(text, limit = 3900) {
  const chunks = [];
  let current = '';
  for (const line of String(text).split('\n')) {
    if ((current + (current ? '\n' : '') + line).length > limit) {
      if (current) chunks.push(current);
      current = line.length > limit ? line.slice(0, limit) : line;
    } else {
      current += `${current ? '\n' : ''}${line}`;
    }
  }
  if (current) chunks.push(current);
  return chunks.length ? chunks : [''];
}

async function sendMessage(chatId, text, keyboard) {
  const chunks = splitText(text);
  for (let index = 0; index < chunks.length; index += 1) {
    const payload = {
      chat_id: chatId,
      text: chunks[index],
      disable_web_page_preview: true,
    };
    if (keyboard && index === chunks.length - 1) payload.reply_markup = keyboard;
    await api('sendMessage', payload);
  }
}

async function editMessage(chatId, messageId, view) {
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text: String(view.text).slice(0, 4000),
    disable_web_page_preview: true,
  };
  if (view.keyboard) payload.reply_markup = view.keyboard;
  try {
    await api('editMessageText', payload);
  } catch (error) {
    if (/message is not modified/i.test(error.message)) return;
    throw error;
  }
}

async function answerCallback(callbackId, text) {
  try {
    await api('answerCallbackQuery', {
      callback_query_id: callbackId,
      ...(text ? { text: String(text).slice(0, 200) } : {}),
    });
  } catch {
    // callback bisa sudah kedaluwarsa; abaikan
  }
}

export async function notifyOwner(text) {
  try {
    await sendMessage(OWNER_ID, text);
  } catch (error) {
    logActivity(`TELEGRAM | notify GAGAL | ${error.message}`);
  }
}

function kb(rows) {
  return { inline_keyboard: rows };
}

function button(text, callbackData) {
  return { text, callback_data: callbackData };
}

function parseCommand(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^\/([A-Za-z0-9_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return { command: match[1].toLowerCase(), args: (match[2] || '').trim() };
}

function helpText() {
  return [
    '❓ Bantuan Auto Absen MyBest',
    '',
    'Semua kontrol bisa lewat tombol di menu utama. Perintah slash tetap tersedia:',
    '/status - status auto + kehadiran semua matkul',
    '/on, /off - nyalakan / matikan auto global',
    '/absen [kode/nama] - absen manual',
    '/kuesioner [kode/nama] - isi kuesioner gate manual',
    '/matkul - daftar matkul',
    '/preset <4-5 | all5 | all4 | f31=5,f32=4> - preset global',
    '/preset <kode> <preset|reset> - preset per matkul',
    '/komentar <teks> - komentar kuesioner global',
    '/komentar <kode> <teks|reset> - komentar per matkul',
    '/log - aktivitas terakhir',
    '',
    'Saat auto aktif, bot hanya cek presensi di sekitar jadwal kuliah (WIB),',
    'lewati matkul yang sudah absen hari ini, lalu lanjut ke jadwal berikutnya.',
    'Kalau sesi dibuka: kuesioner wajib diisi otomatis lalu presensi disubmit otomatis.',
  ].join('\n');
}

function courseFromToken(token) {
  const needle = String(token || '').toLowerCase();
  if (!needle) return null;
  return getLastCourses().find((course) => (
    String(course.kode).toLowerCase() === needle
    || String(course.id).toLowerCase() === needle
  )) || null;
}

async function ensureCourses() {
  if (getLastCourses().length) return true;
  try {
    await fetchCoursesCached();
    return true;
  } catch {
    return false;
  }
}

function setCourseEntry(code, patch) {
  const existing = state.courses[code] || {};
  const merged = { ...existing, ...patch };
  if (merged.preset === null) delete merged.preset;
  if (merged.comment === null) delete merged.comment;
  if (Object.keys(merged).length) state.courses[code] = merged;
  else delete state.courses[code];
}

async function buildMainMenu() {
  const loaded = await ensureCourses();
  const courses = getLastCourses();
  const enabled = courses.filter((course) => isCourseEnabled(course.kode)).length;
  const info = runtimeInfo();
  const lines = [
    '🤖 Auto Absen MyBest',
    '',
    `Auto global: ${state.auto ? 'AKTIF' : 'NONAKTIF'}`,
    `Matkul aktif: ${loaded ? `${enabled}/${courses.length}` : '-'}`,
    `Preset global: ${formatPreset(state.global.preset)}`,
    `Komentar global: ${state.global.comment ? `"${state.global.comment}"` : '(kosong)'}`,
    `Cek otomatis: sekitar jadwal kuliah (±${config.classWindowBeforeMin}/${config.classWindowAfterMin} menit, tiap ${config.pollIntervalSec} detik)`,
    'Matkul yang sudah absen hari ini dilewati sampai jadwal berikutnya.',
  ];
  if (info.lastCycleAt) lines.push(`Siklus terakhir: ${formatTime(info.lastCycleAt)}`);
  if (info.pauseUntil > Date.now()) lines.push(`Jeda rate-limit s/d ${formatTime(new Date(info.pauseUntil))}`);
  if (!loaded) lines.push('Gagal ambil daftar matkul. Cek Log.');

  return {
    text: lines.join('\n'),
    keyboard: kb([
      [button(state.auto ? '⏸️ Matikan Auto' : '▶️ Nyalakan Auto', 'auto:toggle')],
      [button('📊 Status Lengkap', 'menu:status'), button('➕ Absen Sekarang', 'act:absen')],
      [button('📚 Matkul & Auto', 'menu:courses'), button('⚙️ Preset Global', 'presetmenu:global')],
      [button('📜 Log', 'menu:log'), button('❓ Bantuan', 'menu:help')],
    ]),
  };
}

async function buildCoursesMenu() {
  await ensureCourses();
  const courses = getLastCourses();
  if (!courses.length) {
    return {
      text: '📚 Daftar matkul kosong (gagal ambil dari Mira). Coba lagi nanti.',
      keyboard: kb([[button('⬅️ Menu Utama', 'menu:main')]]),
    };
  }
  const lines = ['📚 Matkul & Auto Absen', '', 'Tap matkul untuk atur auto, preset, dan aksi manual:'];
  const rows = [];
  for (const course of courses) {
    const code = String(course.kode);
    const on = isCourseEnabled(code);
    const cfg = getEffectiveConfig(code);
    lines.push(`${on ? '✅' : '⛔'} ${code} • ${course.nama} — ${course.hari || '-'} ${course.jam || ''} ${course.ruang || ''} (preset ${formatPreset(cfg.preset)})`);
    rows.push([button(`${on ? '✅' : '⛔'} ${code} ${course.nama}`, `course:${code}`)]);
  }
  rows.push([button('⬅️ Menu Utama', 'menu:main')]);
  return { text: lines.join('\n'), keyboard: kb(rows) };
}

async function buildCourseDetail(code) {
  await ensureCourses();
  const course = getLastCourses().find((item) => String(item.kode) === String(code));
  const key = String(course?.kode || code);
  if (!course) {
    return {
      text: `Matkul ${code} tidak ditemukan. Cek /matkul atau buka daftar matkul.`,
      keyboard: kb([[button('⬅️ Daftar Matkul', 'menu:courses')]]),
    };
  }
  const enabled = isCourseEnabled(key);
  const cfg = getEffectiveConfig(key);
  const override = state.courses[key] || {};
  const presetSource = override.preset ? 'override' : 'global';
  const commentSource = override.comment !== undefined ? 'override' : 'global';
  const lines = [
    `📘 ${key} • ${course.nama}`,
    `${course.hari || '-'} ${course.jam || ''} ${course.ruang || ''}`,
    '',
    `Auto matkul ini: ${enabled ? '✅ AKTIF' : '⛔ NONAKTIF'}`,
    `Preset: ${formatPreset(cfg.preset)} (${presetSource})`,
    `Komentar: ${cfg.comment ? `"${cfg.comment}"` : '(kosong)'} (${commentSource})`,
  ];
  return {
    text: lines.join('\n'),
    keyboard: kb([
      [button(enabled ? '⏸️ Matikan Auto Matkul Ini' : '▶️ Nyalakan Auto Matkul Ini', `togglecourse:${key}`)],
      [button('➕ Absen Matkul Ini', `act:absen:${key}`), button('📝 Isi Kuesioner', `act:kuesioner:${key}`)],
      [button('⚙️ Atur Preset Matkul', `presetmenu:course:${key}`)],
      [button('⬅️ Daftar Matkul', 'menu:courses'), button('🏠 Menu Utama', 'menu:main')],
    ]),
  };
}

async function buildPresetMenu(scope, code = '') {
  await ensureCourses();
  let title;
  let currentPreset;
  let prefix;
  let backCallback;
  if (scope === 'global') {
    title = '⚙️ Preset Global';
    currentPreset = state.global.preset;
    prefix = 'preset:global';
    backCallback = 'menu:main';
  } else {
    const course = getLastCourses().find((item) => String(item.kode) === String(code));
    title = `⚙️ Preset Matkul ${code}${course ? ` • ${course.nama}` : ''}`;
    currentPreset = getEffectiveConfig(code).preset;
    prefix = `preset:course:${code}`;
    backCallback = `course:${code}`;
  }
  const lines = [
    title,
    '',
    `Preset saat ini: ${formatPreset(currentPreset)}`,
    '',
    'Pilih preset cepat di bawah. Untuk preset map per kode pertanyaan, pakai teks:',
    '/preset f31=5,f32=4,default=3',
  ];
  if (scope !== 'global') lines.push(`/preset ${code} f31=5,f32=4,default=3`);
  return {
    text: lines.join('\n'),
    keyboard: kb([
      [button('Rentang 4-5', `${prefix}:4-5`), button('Semua 5', `${prefix}:all5`)],
      [button('Semua 4', `${prefix}:all4`), button('Rentang 3-5', `${prefix}:3-5`)],
      [button('↩️ Reset', `${prefix}:reset`)],
      [button('⬅️ Kembali', backCallback)],
    ]),
  };
}

function buildStatusView() {
  return statusReport().then((text) => ({
    text,
    keyboard: kb([
      [button('🔄 Refresh', 'menu:status'), button('🏠 Menu Utama', 'menu:main')],
    ]),
  }));
}

function buildLogView() {
  return {
    text: `📜 Log Aktivitas (20 terakhir, WIB)\n\n${recentLog(20)}`,
    keyboard: kb([
      [button('🔄 Refresh', 'menu:log'), button('🏠 Menu Utama', 'menu:main')],
    ]),
  };
}

function buildHelpView() {
  return {
    text: helpText(),
    keyboard: kb([[button('🏠 Menu Utama', 'menu:main')]]),
  };
}

async function handleAuto(args) {
  const value = args.toLowerCase();
  if (value === 'off') {
    state.auto = false;
    saveState();
    logActivity('AUTO | global NONAKTIF via Telegram');
    return { text: '⛔ Auto absen global dimatikan.', keyboard: (await buildMainMenu()).keyboard };
  }
  if (value === 'on' || value === '') {
    const changed = !state.auto;
    state.auto = true;
    saveState();
    logActivity('AUTO | global AKTIF via Telegram');
    if (changed) {
      void runAutoCycle({ notify: notifyOwner }).catch((error) => logActivity(`ERROR | cycle | ${error.message}`));
    }
    return { text: '✅ Auto absen global AKTIF.', keyboard: (await buildMainMenu()).keyboard };
  }
  return buildMainMenu();
}

async function handlePreset(args) {
  await ensureCourses();
  if (!args) {
    const lines = [`Preset global: ${formatPreset(state.global.preset)}`, '', 'Override per matkul:'];
    const entries = Object.entries(state.courses).filter(([, value]) => value.preset);
    if (!entries.length) lines.push('(belum ada)');
    for (const [code, override] of entries) {
      const course = courseFromToken(code);
      lines.push(`${code}${course ? ` ${course.nama}` : ''}: ${formatPreset(override.preset)}`);
    }
    lines.push('', 'Contoh: /preset 4-5 • /preset 104 4-5 • /preset 104 reset');
    return lines.join('\n');
  }

  const tokens = args.split(/\s+/);
  const course = courseFromToken(tokens[0]);
  if (course) {
    const code = String(course.kode);
    const rest = tokens.slice(1).join(' ').trim();
    if (!rest) {
      const override = state.courses[code] || {};
      const effective = override.preset || state.global.preset;
      return `${code} ${course.nama}\nPreset efektif: ${formatPreset(effective)}${override.preset ? ' (override)' : ' (global)'}`;
    }
    if (rest.toLowerCase() === 'reset') {
      setCourseEntry(code, { preset: null });
      saveState();
      return `↩️ Override preset ${code} ${course.nama} dihapus (pakai preset global: ${formatPreset(state.global.preset)}).`;
    }
    try {
      const preset = parsePreset(rest);
      setCourseEntry(code, { preset });
      saveState();
      return `✅ Preset ${code} ${course.nama} diset: ${formatPreset(preset)}`;
    } catch (error) {
      return `❌ ${error.message}`;
    }
  }

  if (args.toLowerCase() === 'reset') {
    state.global.preset = { ...DEFAULT_PRESET };
    saveState();
    return `↩️ Preset global direset ke ${formatPreset(state.global.preset)}.`;
  }
  try {
    const preset = parsePreset(args);
    state.global.preset = preset;
    saveState();
    return `✅ Preset global diset: ${formatPreset(preset)}`;
  } catch (error) {
    return `❌ ${error.message}`;
  }
}

async function handleKomentar(args) {
  await ensureCourses();
  if (!args) {
    const lines = [
      `Komentar global: ${state.global.comment ? `"${state.global.comment}"` : '(kosong)'}`,
      '',
      'Override per matkul:',
    ];
    const entries = Object.entries(state.courses).filter(([, value]) => value.comment !== undefined);
    if (!entries.length) lines.push('(belum ada)');
    for (const [code, override] of entries) {
      const course = courseFromToken(code);
      lines.push(`${code}${course ? ` ${course.nama}` : ''}: ${override.comment ? `"${override.comment}"` : '(kosong)'}`);
    }
    lines.push('', 'Contoh: /komentar Mantap • /komentar 104 Sangat jelas • /komentar 104 reset');
    return lines.join('\n');
  }

  const firstSpace = args.search(/\s/);
  const firstToken = firstSpace === -1 ? args : args.slice(0, firstSpace);
  const course = courseFromToken(firstToken);
  if (course) {
    const code = String(course.kode);
    const rest = firstSpace === -1 ? '' : args.slice(firstSpace + 1).trim();
    if (!rest) {
      const override = state.courses[code] || {};
      const effective = override.comment !== undefined ? override.comment : state.global.comment;
      return `${code} ${course.nama}\nKomentar efektif: ${effective ? `"${effective}"` : '(kosong)'}${override.comment !== undefined ? ' (override)' : ' (global)'}`;
    }
    if (rest.toLowerCase() === 'reset') {
      setCourseEntry(code, { comment: null });
      saveState();
      return `↩️ Override komentar ${code} ${course.nama} dihapus.`;
    }
    const comment = rest.slice(0, 1000);
    setCourseEntry(code, { comment });
    saveState();
    return `✅ Komentar ${code} ${course.nama} diset: "${comment}"`;
  }

  if (args.toLowerCase() === 'reset') {
    state.global.comment = '';
    saveState();
    return '↩️ Komentar global dikosongkan.';
  }
  const comment = args.slice(0, 1000);
  state.global.comment = comment;
  saveState();
  return `✅ Komentar global diset: "${comment}"`;
}

async function handleMessage(message) {
  if (String(message.from?.id || '') !== OWNER_ID) return;
  const parsed = parseCommand(message.text);
  if (!parsed) return;
  const chatId = message.chat?.id || OWNER_ID;
  const { command, args } = parsed;

  let reply;
  try {
    switch (command) {
      case 'start':
      case 'menu':
        reply = await buildMainMenu();
        break;
      case 'help':
        reply = buildHelpView();
        break;
      case 'status':
      case 'st':
        reply = await buildStatusView();
        break;
      case 'on':
        state.auto = true;
        saveState();
        logActivity('AUTO | global AKTIF via Telegram');
        void runAutoCycle({ notify: notifyOwner }).catch((error) => logActivity(`ERROR | cycle | ${error.message}`));
        reply = await buildMainMenu();
        break;
      case 'off':
        state.auto = false;
        saveState();
        logActivity('AUTO | global NONAKTIF via Telegram');
        reply = await buildMainMenu();
        break;
      case 'auto':
        reply = await handleAuto(args);
        break;
      case 'absen': {
        const result = await manualAbsen({ target: args });
        reply = {
          text: result,
          keyboard: kb([[button('📜 Log', 'menu:log'), button('🏠 Menu Utama', 'menu:main')]]),
        };
        break;
      }
      case 'kuesioner': {
        const result = await manualKuesioner({ target: args });
        reply = {
          text: result,
          keyboard: kb([[button('📜 Log', 'menu:log'), button('🏠 Menu Utama', 'menu:main')]]),
        };
        break;
      }
      case 'matkul':
      case 'courses':
      case 'course':
        reply = await buildCoursesMenu();
        break;
      case 'preset':
        reply = await handlePreset(args);
        break;
      case 'komentar':
        reply = await handleKomentar(args);
        break;
      case 'log':
        reply = buildLogView();
        break;
      default:
        reply = `Perintah /${command} tidak dikenal. Ketik /help atau /menu.`;
    }
  } catch (error) {
    logActivity(`ERROR | command /${command} | ${error.stack || error.message}`);
    reply = `❌ Error: ${error.message}`;
  }
  const text = typeof reply === 'string' ? reply : reply.text;
  const keyboard = typeof reply === 'string' ? undefined : reply.keyboard;
  await sendMessage(chatId, text, keyboard).catch((error) => logActivity(`TELEGRAM | sendMessage GAGAL | ${error.message}`));
}

async function handleCallback(query) {
  if (String(query.from?.id || '') !== OWNER_ID) {
    await answerCallback(query.id, 'Akses ditolak');
    return;
  }
  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;
  const data = query.data || '';

  try {
    if (data === 'auto:toggle') {
      state.auto = !state.auto;
      saveState();
      logActivity(`AUTO | global ${state.auto ? 'AKTIF' : 'NONAKTIF'} via tombol Telegram`);
      await answerCallback(query.id, state.auto ? '✅ Auto absen AKTIF' : '⛔ Auto absen NONAKTIF');
      await editMessage(chatId, messageId, await buildMainMenu());
      if (state.auto) {
        void runAutoCycle({ notify: notifyOwner }).catch((error) => logActivity(`ERROR | cycle | ${error.message}`));
      }
      return;
    }

    if (data === 'menu:main') {
      await answerCallback(query.id);
      await editMessage(chatId, messageId, await buildMainMenu());
      return;
    }
    if (data === 'menu:status') {
      await answerCallback(query.id, 'Mengambil status...');
      await editMessage(chatId, messageId, await buildStatusView());
      return;
    }
    if (data === 'menu:courses') {
      await answerCallback(query.id);
      await editMessage(chatId, messageId, await buildCoursesMenu());
      return;
    }
    if (data === 'menu:log') {
      await answerCallback(query.id);
      await editMessage(chatId, messageId, buildLogView());
      return;
    }
    if (data === 'menu:help') {
      await answerCallback(query.id);
      await editMessage(chatId, messageId, buildHelpView());
      return;
    }

    if (data.startsWith('course:')) {
      const code = data.slice('course:'.length);
      await answerCallback(query.id);
      await editMessage(chatId, messageId, await buildCourseDetail(code));
      return;
    }

    if (data.startsWith('togglecourse:')) {
      const code = data.slice('togglecourse:'.length);
      const next = !isCourseEnabled(code);
      setCourseEntry(code, { auto: next });
      saveState();
      logActivity(`AUTO | matkul ${code} ${next ? 'AKTIF' : 'NONAKTIF'} via tombol Telegram`);
      await answerCallback(query.id, next ? `✅ Auto matkul ${code} AKTIF` : `⛔ Auto matkul ${code} NONAKTIF`);
      await editMessage(chatId, messageId, await buildCourseDetail(code));
      return;
    }

    if (data === 'presetmenu:global') {
      await answerCallback(query.id);
      await editMessage(chatId, messageId, await buildPresetMenu('global'));
      return;
    }
    if (data.startsWith('presetmenu:course:')) {
      const code = data.slice('presetmenu:course:'.length);
      await answerCallback(query.id);
      await editMessage(chatId, messageId, await buildPresetMenu('course', code));
      return;
    }

    if (data.startsWith('preset:')) {
      const parts = data.split(':');
      const scope = parts[1];
      const rawValue = scope === 'global' ? parts[2] : parts.slice(3).join(':');
      const code = scope === 'global' ? '' : parts[2];
      let message;
      if (rawValue === 'reset') {
        if (scope === 'global') {
          state.global.preset = { ...DEFAULT_PRESET };
          message = `↩️ Preset global direset ke ${formatPreset(state.global.preset)}`;
        } else {
          setCourseEntry(code, { preset: null });
          message = `↩️ Override preset ${code} dihapus`;
        }
        saveState();
      } else {
        try {
          const preset = parsePreset(rawValue);
          if (scope === 'global') {
            state.global.preset = preset;
          } else {
            setCourseEntry(code, { preset });
          }
          saveState();
          message = `✅ Preset ${scope === 'global' ? 'global' : `matkul ${code}`}: ${formatPreset(preset)}`;
        } catch (error) {
          message = `❌ ${error.message}`;
        }
      }
      logActivity(`PRESET | ${scope === 'global' ? 'global' : `matkul ${code}`} | ${rawValue} | ${message.replace(/^[^A-Za-z0-9]+/, '')}`);
      await answerCallback(query.id, message);
      const view = scope === 'global'
        ? await buildPresetMenu('global')
        : await buildPresetMenu('course', code);
      await editMessage(chatId, messageId, view);
      return;
    }

    if (data === 'act:absen' || data.startsWith('act:absen:')) {
      const target = data.startsWith('act:absen:') ? data.slice('act:absen:'.length) : '';
      await answerCallback(query.id, target ? `⏳ Absen matkul ${target}...` : '⏳ Cek & absen semua matkul...');
      const result = await manualAbsen({ target: target || undefined });
      const rows = target
        ? [[button('⬅️ Kembali ke Matkul', `course:${target}`), button('🏠 Menu Utama', 'menu:main')]]
        : [[button('📜 Log', 'menu:log'), button('🏠 Menu Utama', 'menu:main')]];
      await editMessage(chatId, messageId, { text: result, keyboard: kb(rows) });
      return;
    }

    if (data === 'act:kuesioner' || data.startsWith('act:kuesioner:')) {
      const target = data.startsWith('act:kuesioner:') ? data.slice('act:kuesioner:'.length) : '';
      await answerCallback(query.id, target ? `⏳ Kuesioner matkul ${target}...` : '⏳ Cek kuesioner semua matkul...');
      const result = await manualKuesioner({ target: target || undefined });
      const rows = target
        ? [[button('⬅️ Kembali ke Matkul', `course:${target}`), button('🏠 Menu Utama', 'menu:main')]]
        : [[button('📜 Log', 'menu:log'), button('🏠 Menu Utama', 'menu:main')]];
      await editMessage(chatId, messageId, { text: result, keyboard: kb(rows) });
      return;
    }

    await answerCallback(query.id, 'Perintah tidak dikenal');
  } catch (error) {
    logActivity(`ERROR | callback ${data} | ${error.stack || error.message}`);
    await answerCallback(query.id, `❌ Error: ${error.message}`);
    try {
      await editMessage(chatId, messageId, {
        text: `❌ Error: ${error.message}`,
        keyboard: kb([[button('🏠 Menu Utama', 'menu:main')]]),
      });
    } catch {
      // abaikan kalau pesan sudah tidak bisa diedit
    }
  }
}

async function setCommandMenu() {
  try {
    await api('setMyCommands', {
      commands: [
        { command: 'menu', description: 'Buka menu tombol' },
        { command: 'status', description: 'Status auto + kehadiran semua matkul' },
        { command: 'on', description: 'Nyalakan auto absen global' },
        { command: 'off', description: 'Matikan auto absen global' },
        { command: 'matkul', description: 'Daftar matkul & auto' },
        { command: 'absen', description: 'Absen manual (opsional: kode/nama)' },
        { command: 'kuesioner', description: 'Isi kuesioner gate manual' },
        { command: 'preset', description: 'Atur preset jawaban kuesioner' },
        { command: 'komentar', description: 'Atur komentar kuesioner' },
        { command: 'log', description: 'Log aktivitas terakhir' },
        { command: 'help', description: 'Bantuan' },
      ],
    });
  } catch (error) {
    logActivity(`TELEGRAM | setMyCommands GAGAL | ${error.message}`);
  }
}

export async function startBot() {
  await setCommandMenu();
  logActivity('TELEGRAM | bot polling dimulai');
  for (;;) {
    try {
      const updates = await api('getUpdates', {
        offset,
        timeout: 10,
        allowed_updates: ['message', 'callback_query'],
      }, 20000);
      for (const update of updates) {
        offset = Math.max(offset, update.update_id + 1);
        try {
          if (update.callback_query) {
            await handleCallback(update.callback_query);
          } else if (update.message?.text) {
            await handleMessage(update.message);
          }
        } catch (error) {
          logActivity(`ERROR | update | ${error.stack || error.message}`);
        }
      }
    } catch (error) {
      const cause = error.cause?.code || error.cause?.message || '';
      logActivity(`TELEGRAM ERROR | polling | ${error.message}${cause ? ` (${cause})` : ''}`);
      await sleep(2000);
    }
  }
}

export {
  buildMainMenu,
  buildCoursesMenu,
  buildCourseDetail,
  buildPresetMenu,
  buildStatusView,
  buildLogView,
  buildHelpView,
};
