// Mirzakhanyangallery: standalone desktop app (Electron).
// The window shows index.html; file access, folder picking and the Claude API
// go through the handlers below, called from preload.js.
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, Menu } = require('electron');
const path = require('path');
const fsp = require('fs/promises');
const fs = require('fs');
const os = require('os');

const MODEL = 'claude-sonnet-5-5';
const home = os.homedir();
const P = (p) => (typeof p === 'string' && p.startsWith('~') ? path.join(home, p.slice(1)) : p);

let win = null;
let quitting = false;
app.on('before-quit', () => { quitting = true; });
const msgBox = (o) => (win ? dialog.showMessageBox(win, o) : dialog.showMessageBox(o));

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 620,
    title: 'Mirzakhanyangallery',
    backgroundColor: '#141518',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  // links open in the normal browser, the window never navigates away
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) {
      e.preventDefault();
      if (/^https:\/\//.test(url)) shell.openExternal(url);
    }
  });
  // before closing, let the page save the last marks (at most 5 seconds)
  const w = win;
  let saved = false;
  w.on('close', (e) => {
    if (saved || w.webContents.isDestroyed() || w.webContents.isCrashed()) return;
    e.preventDefault();
    if (w.saving) return;
    w.saving = true;
    const finish = () => {
      if (saved) return;
      saved = true;
      clearTimeout(t);
      ipcMain.removeListener('flushed', finish);
      if (quitting) app.quit(); else if (!w.isDestroyed()) w.close();
    };
    const t = setTimeout(finish, 5000);
    ipcMain.on('flushed', finish);
    w.webContents.send('flush');
  });
  w.on('closed', () => { if (win === w) win = null; });
}

// ---------- files ----------
// write to a temporary file first, then swap: an XMP or marks file is never left half-written
let tmpN = 0;
async function writeSafe(file, data) {
  const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid + '-' + (++tmpN) + '.tmp');
  try {
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, file);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}
ipcMain.handle('fs', async (_e, op, a, b, c) => {
  try {
    switch (op) {
      case 'readdir': {
        const es = await fsp.readdir(P(a), { withFileTypes: true });
        return { ok: es.map((d) => ({ name: d.name, isFile: d.isFile(), isDirectory: d.isDirectory() })) };
      }
      case 'stat': {
        const s = await fsp.stat(P(a));
        return { ok: { size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, birthtimeMs: s.birthtimeMs, isFile: s.isFile(), isDirectory: s.isDirectory() } };
      }
      case 'exists':
        return { ok: fs.existsSync(P(a)) };
      case 'readFile': {
        const buf = await fsp.readFile(P(a));
        return { ok: b === 'utf8' ? buf.toString('utf8') : new Uint8Array(buf.buffer, buf.byteOffset, buf.length) };
      }
      case 'writeFile':
        await writeSafe(P(a), typeof b === 'string' ? b : Buffer.from(b));
        return { ok: true };
      case 'rename':
        await fsp.rename(P(a), P(b));
        return { ok: true };
      case 'mkdir':
        await fsp.mkdir(P(a), { recursive: true });
        return { ok: true };
      case 'copyFile':
        await fsp.copyFile(P(a), P(b));
        return { ok: true };
      default:
        return { err: 'EINVAL: ' + op };
    }
  } catch (e) {
    return { err: (e.code ? e.code + ': ' : '') + e.message };
  }
});

// a folder listing with sizes in one call (instead of one call per file)
ipcMain.handle('readdirStat', async (_e, dir) => {
  try {
    const es = await fsp.readdir(P(dir), { withFileTypes: true });
    const out = await Promise.all(es.map(async (d) => {
      const o = { name: d.name, isFile: d.isFile(), isDirectory: d.isDirectory() };
      if (o.isFile) { try { const s = await fsp.stat(path.join(P(dir), d.name)); o.size = s.size; o.mtimeMs = s.mtimeMs; } catch (e) {} }
      return o;
    }));
    return { ok: out };
  } catch (e) { return { err: (e.code ? e.code + ': ' : '') + e.message }; }
});

// only the embedded JPEG of a RAW file goes to the window; recent ones are kept in memory
const raw = require('./raw');
const PCACHE = new Map();
let pcacheBytes = 0;
ipcMain.handle('preview', async (_e, p) => {
  try {
    const st = await fsp.stat(P(p));
    const key = p + '|' + st.size + '|' + st.mtimeMs;
    if (PCACHE.has(key)) { const v = PCACHE.get(key); PCACHE.delete(key); PCACHE.set(key, v); return { ok: v }; }
    const r = raw.extract(await fsp.readFile(P(p)));
    if (!r) return { err: 'нет встроенного превью' };
    if (!PCACHE.has(key)) pcacheBytes += r.jpeg.length;
    PCACHE.set(key, r);
    while (pcacheBytes > 400 * 1024 * 1024 && PCACHE.size > 1) {
      const [k, v] = PCACHE.entries().next().value; PCACHE.delete(k); pcacheBytes -= v.jpeg.length;
    }
    return { ok: r };
  } catch (e) { return { err: (e.code ? e.code + ': ' : '') + e.message }; }
});

ipcMain.handle('pickFolder', async (_e, prompt) => {
  const r = await dialog.showOpenDialog(win, { title: prompt || 'Выберите папку', message: prompt || '', properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  return r.filePaths[0].replace(/\/?$/, '/');
});
ipcMain.handle('trash', async (_e, p) => { await shell.trashItem(P(p)); return true; });
ipcMain.handle('reveal', async (_e, p) => { shell.showItemInFolder(P(p)); return true; });
ipcMain.handle('tmpdir', () => os.tmpdir());
ipcMain.handle('saveFile', async (_e, name, data) => {
  const r = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('downloads'), name) });
  if (r.canceled || !r.filePath) return false;
  await fsp.writeFile(r.filePath, typeof data === 'string' ? data : Buffer.from(data));
  return true;
});

// ---------- Claude API key (stored encrypted with the macOS Keychain) ----------
const keyFile = () => path.join(app.getPath('userData'), 'claude-key.bin');
function readKey() {
  try {
    const raw = fs.readFileSync(keyFile());
    if (safeStorage.isEncryptionAvailable()) return safeStorage.decryptString(raw);
    return raw.toString('utf8');
  } catch (e) { return ''; }
}
ipcMain.handle('key:has', () => !!readKey());
ipcMain.handle('key:set', async (_e, k) => {
  k = String(k || '').trim();
  if (!k) { try { await fsp.rm(keyFile(), { force: true }); } catch (e) {} return true; }
  const data = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(k) : Buffer.from(k, 'utf8');
  await fsp.mkdir(path.dirname(keyFile()), { recursive: true });
  await fsp.writeFile(keyFile(), data, { mode: 0o600 });
  return true;
});

// ---------- Claude API call: contact sheet + instructions -> text ----------
ipcMain.handle('ai:ask', async (_e, prompt, imgs) => {
  const key = readKey();
  if (!key) return { code: 'no_key', error: 'Нет ключа Claude' };
  const content = [
    ...(imgs || []).map((u) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: Buffer.from(u).toString('base64') } })),
    { type: 'text', text: String(prompt) },
  ];
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, max_tokens: 4096, messages: [{ role: 'user', content }] }),
      signal: AbortSignal.timeout(180000),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok) {
      const code = r.status === 401 || r.status === 403 ? 'bad_key' : r.status === 429 || r.status === 529 ? 'rate_limited' : 'api_error';
      return { code, error: (j && j.error && j.error.message) || 'HTTP ' + r.status };
    }
    return { text: ((j && j.content) || []).filter((c) => c.type === 'text').map((c) => c.text).join('') };
  } catch (e) {
    return { code: 'api_error', error: 'Нет связи с Claude: ' + e.message };
  }
});

// ---------- updates: check a small latest.json, ask, download, replace, relaunch ----------
// latest.json: {"version":"1.0.2","notes":"...","arm64":"https://.../AppleSilicon.zip","x64":"https://.../Intel.zip"}
const UPDATE_URL = 'https://github.com/mirzaxanyanarsen97-stack/mirzakhanyangallery/releases/latest/download/latest.json';
const newer = (a, b) => {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) > (y[i] || 0)) return true; if ((x[i] || 0) < (y[i] || 0)) return false; }
  return false;
};
let updating = false;
async function checkUpdate(manual) {
  if (updating) return;
  if (!UPDATE_URL || !app.isPackaged || process.platform !== 'darwin') {
    if (manual) msgBox({ message: 'Обновления пока не настроены', detail: 'Эта сборка не знает, где искать новые версии.' });
    return;
  }
  let info;
  try {
    const r = await fetch(UPDATE_URL + (UPDATE_URL.includes('?') ? '&' : '?') + 't=' + Date.now());
    if (r.status === 404) {
      if (manual) msgBox({ type: 'warning', message: 'Обновление ещё не готово', detail: 'На странице загрузок нет файлов новой версии. Попробуйте позже.' });
      return;
    }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    info = await r.json();
  } catch (e) {
    if (manual) msgBox({ type: 'warning', message: 'Не удалось проверить обновления', detail: 'Проверьте интернет и попробуйте ещё раз. ' + e.message });
    return;
  }
  const url = info && info[process.arch === 'arm64' ? 'arm64' : 'x64'];
  if (!info || !url || !newer(info.version, app.getVersion())) {
    if (manual) msgBox({ message: 'У вас последняя версия', detail: 'Версия ' + app.getVersion() });
    return;
  }
  const { response } = await msgBox({
    type: 'info',
    buttons: ['Обновить сейчас', 'Позже'],
    defaultId: 0,
    cancelId: 1,
    message: 'Вышла новая версия ' + info.version,
    detail: (info.notes ? info.notes + '\n\n' : '') + 'У вас версия ' + app.getVersion() + '. Отметки и настройки сохранятся. Программа перезапустится сама.',
  });
  if (response !== 0) return;
  updating = true;
  try {
    const appPath = path.resolve(process.execPath, '../../..');
    if (!appPath.endsWith('.app')) throw new Error('не найдена программа: ' + appPath);
    if (appPath.includes('/AppTranslocation/')) throw new Error('сначала перетащите Mirzakhanyangallery в папку «Программы» и откройте её оттуда');
    await fsp.access(path.dirname(appPath), fs.constants.W_OK);
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'mzg-update-'));
    const zipPath = path.join(tmp, 'update.zip');
    const res = await fetch(url);
    if (!res.ok || !res.body) throw new Error('загрузка: HTTP ' + res.status);
    const total = +res.headers.get('content-length') || 0;
    const out = fs.createWriteStream(zipPath);
    let got = 0;
    for await (const chunk of res.body) {
      got += chunk.length;
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      if (total && win) win.setProgressBar(got / total);
    }
    await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
    if (win) win.setProgressBar(-1);
    const { execFile, spawn } = require('child_process');
    const ex = path.join(tmp, 'x');
    await new Promise((r, j) => execFile('/usr/bin/ditto', ['-x', '-k', zipPath, ex], (e) => (e ? j(e) : r())));
    const fresh = path.join(ex, 'Mirzakhanyangallery.app');
    if (!fs.existsSync(path.join(fresh, 'Contents', 'MacOS'))) throw new Error('в архиве нет программы');
    // after this app quits: keep the old copy aside, put the new one in its place, open it
    const sh = path.join(tmp, 'swap.sh');
    await fsp.writeFile(sh, [
      '#!/bin/sh',
      'while kill -0 "$1" 2>/dev/null; do sleep 0.3; done',
      'rm -rf "$2.old"',
      'if mv "$2" "$2.old" && mv "$3" "$2"; then rm -rf "$2.old"; else rm -rf "$2"; mv "$2.old" "$2"; fi',
      'open "$2"',
      'rm -rf "$4"',
    ].join('\n'), { mode: 0o755 });
    spawn('/bin/sh', [sh, String(process.pid), appPath, fresh, tmp], { detached: true, stdio: 'ignore' }).unref();
    app.quit();
  } catch (e) {
    updating = false;
    if (win) win.setProgressBar(-1);
    msgBox({ type: 'warning', message: 'Обновить не получилось', detail: String(e.message || e) + '\n\nПрограмма продолжит работать в текущей версии.' });
  }
}

app.setName('Mirzakhanyangallery');
// face detection (Shape Detection API, uses the macOS Vision framework)
app.commandLine.appendSwitch('enable-experimental-web-platform-features');
app.whenReady().then(() => {
  if (process.platform === 'darwin') Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: app.name, submenu: [
      { role: 'about' },
      { label: 'Проверить обновления…', click: () => checkUpdate(true) },
      { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
      { type: 'separator' }, { role: 'quit' },
    ] },
    { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
  ]));
  createWindow();
  setTimeout(() => checkUpdate(false), 6000);
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
