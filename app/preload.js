// Gives the page (index.html) the same "desktop" interface it uses inside Claude,
// backed by this app's own file access, plus the Claude API with the person's key.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const fsCall = async (op, a, b, c) => {
  const r = await ipcRenderer.invoke('fs', op, a, b, c);
  if (r && r.err) throw new Error(r.err);
  return r ? r.ok : undefined;
};

const desktop = {
  standalone: true,
  fs: {
    readdir: (p) => fsCall('readdir', p),
    stat: (p) => fsCall('stat', p),
    exists: (p) => fsCall('exists', p),
    readFile: (p, enc) => fsCall('readFile', p, enc),
    writeFile: (p, d) => fsCall('writeFile', p, d),
    rename: (a, b) => fsCall('rename', a, b),
    mkdir: (p) => fsCall('mkdir', p),
    copyFile: (a, b) => fsCall('copyFile', a, b),
  },
  shell: {
    trashItem: (p) => ipcRenderer.invoke('trash', p),
    showItemInFolder: (p) => ipcRenderer.invoke('reveal', p),
  },
  permissions: { state: async () => 'granted' },
  app: { dock: { setIcon: async () => {} } },
  window: { setOptions: async () => {} },
  childProcess: { exec: async () => ({ code: 1, stdout: '', stderr: '', signal: null, truncated: false }) },
  os: { tmpdir: () => ipcRenderer.invoke('tmpdir') },
  pathForFile: (f) => { try { return webUtils.getPathForFile(f); } catch (e) { return ''; } },
  onFlush: (cb) => ipcRenderer.on('flush', async () => { try { await cb(); } catch (e) {} ipcRenderer.send('flushed'); }),
  pickFolder: (prompt) => ipcRenderer.invoke('pickFolder', prompt),
  readdirStat: async (p) => { const r = await ipcRenderer.invoke('readdirStat', p); if (r && r.err) throw new Error(r.err); return r.ok; },
  preview: async (p) => { const r = await ipcRenderer.invoke('preview', p); if (r && r.err) throw new Error(r.err); return r.ok; },
};

const downloads = {
  save: async ({ filename, data }) => {
    let bytes = data;
    if (data && typeof data.arrayBuffer === 'function') bytes = new Uint8Array(await data.arrayBuffer());
    const ok = await ipcRenderer.invoke('saveFile', filename, bytes);
    if (!ok) { const e = new Error('declined'); e.code = 'declined'; throw e; }
  },
};

contextBridge.exposeInMainWorld('claude', {
  use: async (name) => (name === 'desktop' ? desktop : name === 'downloads' ? downloads : null),
});
contextBridge.exposeInMainWorld('mzgApp', {
  ai: {
    hasKey: () => ipcRenderer.invoke('key:has'),
    setKey: (k) => ipcRenderer.invoke('key:set', k),
    ask: (prompt, imgs) => ipcRenderer.invoke('ai:ask', prompt, imgs),
  },
});
