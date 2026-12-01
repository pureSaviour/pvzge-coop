// PvP 探测器 v3 —— 原生僵尸卡片 / 选卡界面 / 图鉴头像
// 在三个地方各导出一次：① 街机 → 沙盒（有僵尸卡栏的地方）② 图鉴 → 僵尸页 ③ 任意关卡的植物选卡界面。
// 结果直接写入 %APPDATA%\com.pvzge.game\gp-next\mod-data\pvzge.pvp\probe\，不用手动保存。

const VERSION = '0.3.0';
const OUT_DIR = 'gp-next/mod-data/pvzge.pvp/probe';
const CLASSES = ['SandBoxZombieCards', 'CardFeatureZombie', 'CardFeature', 'Cards', 'SeedChooser', 'CardUIUpper', 'CardSelectAlmanac',
  'AlmanacElementForZombie', 'AlmanacZombiePage', 'AlmanacElementForPlant', 'PlantIcon', 'Slot', 'In', 'SandBoxLevelSettingWindow'];
const NODE_PATTERN = /Card|Seed|Slot|Almanac|Icon|SandBox|Chooser|Bank|Packet/;
const MANAGER_FN = /^(get|find|create|load|switch|set)\w*(Zombie|Icon|Enum|Codename|Card|Seed|Portrait)|Codename|ZombieIcon|zombieIcon/;

export function setup(ctx) {
  let cc = null;
  const errors = [];
  const note = (where, e) => errors.push(where + ': ' + String(e?.message || e));

  async function engine() {
    if (cc) return cc;
    try { let v = ctx.unsafe?.engine?.getCc?.(); if (v?.then) v = await v; if (v?.director) cc = v; } catch (e) { note('getCc', e); }
    if (!cc && window.System?.import) { try { cc = await System.import('cc'); } catch (e) { note('System.import', e); } }
    return cc;
  }
  const cls = name => { try { return cc.js.getClassByName(name); } catch { return null; } };
  const className = c => { try { return cc.js.getClassName(c) || c?.constructor?.name || '?'; } catch { return '?'; } };
  const src = fn => { try { return Function.prototype.toString.call(fn).slice(0, 6000); } catch (e) { return '!' + e.message; } };
  const brief = v => {
    if (v === null || v === undefined) return v;
    const t = typeof v;
    if (t === 'number' || t === 'boolean') return v;
    if (t === 'string') return v.slice(0, 120);
    if (t === 'function') return 'ƒ ' + (v.name || '') + '(' + v.length + ')';
    if (Array.isArray(v)) return '[array ' + v.length + ']';
    try { return '[' + className(v) + ']'; } catch { return '[object]'; }
  };

  // ---------- 1. class sources ----------
  function classSources() {
    const out = {};
    for (const name of CLASSES) {
      const C = cls(name);
      if (!C) { out[name] = null; continue; }
      const entry = { super: className(Object.getPrototypeOf(C.prototype)?.constructor), proto: {}, statics: {} };
      for (const key of Object.getOwnPropertyNames(C.prototype)) {
        if (key === 'constructor') continue;
        const d = Object.getOwnPropertyDescriptor(C.prototype, key);
        if (typeof d?.value === 'function') entry.proto[key] = src(d.value);
        else if (d?.get || d?.set) entry.proto[key] = { get: d.get ? src(d.get) : null, set: d.set ? src(d.set) : null };
      }
      for (const key of Object.getOwnPropertyNames(C)) {
        if (['prototype', 'length', 'name'].includes(key) || key.startsWith('__')) continue;
        let v; try { v = C[key]; } catch { continue; }
        entry.statics[key] = typeof v === 'function' ? src(v) : brief(v);
      }
      // serialized @property fields with their defaults (prefabs, sprite frames …)
      try { entry.props = (C.__props__ || []).map(p => [p, brief(C.prototype[p])]); } catch {}
      out[name] = entry;
    }
    return out;
  }

  // ---------- 2. managers: who can map a zombie codename to an id / icon ----------
  function managers() {
    const owners = [];
    const table = cc.js._registeredClassNames || {};
    for (const [name, C] of Object.entries(table)) if (!name.startsWith('cc.') && !name.startsWith('sp.')) owners.push([`class ${name}`, C]);
    if (typeof System?.entries === 'function') {
      for (const [id, ns] of System.entries()) {
        if (!ns) continue;
        let entries = []; try { entries = Object.entries(ns); } catch { continue; }
        for (const [key, v] of entries) if (v && (typeof v === 'object' || typeof v === 'function')) owners.push([`module ${String(id).slice(-60)} → ${key}`, v]);
      }
    }
    const hits = [];
    const sources = {};
    for (const [label, owner] of owners) {
      let keys = []; try { keys = Object.getOwnPropertyNames(owner); } catch { continue; }
      const fns = keys.filter(k => { try { return typeof owner[k] === 'function' && MANAGER_FN.test(k); } catch { return false; } });
      if (!fns.length) continue;
      hits.push({ owner: label, fns: fns.slice(0, 60) });
      for (const k of fns) if (/zombie|Zombie/.test(k) && Object.keys(sources).length < 60) sources[label + '.' + k] = src(owner[k]);
    }
    return { hits: hits.slice(0, 80), sources };
  }

  // ---------- 3. card nodes in the current scene ----------
  function sceneCards() {
    const out = [];
    const walk = (node, path, depth) => {
      if (!node || out.length >= 60 || depth > 14) return;
      const comps = (node.components || []).map(className);
      const p = path ? path + '/' + node.name : node.name;
      if (comps.some(c => NODE_PATTERN.test(c))) { out.push(describeNode(node, p, comps, 3)); return; }
      for (const child of node.children || []) walk(child, p, depth + 1);
    };
    walk(cc.director.getScene(), '', 0);
    return out;
  }
  function describeNode(node, path, comps, depth) {
    const item = { path, name: node.name, active: node.active, comps: comps || (node.components || []).map(className) };
    try { const ui = node.getComponent(cc.UITransform); if (ui) item.size = [Math.round(ui.width), Math.round(ui.height)]; } catch {}
    try { item.pos = [Math.round(node.position.x), Math.round(node.position.y)]; } catch {}
    try { const s = node.getComponent(cc.Sprite); if (s) item.sprite = s.spriteFrame?.name || null; } catch {}
    try { const l = node.getComponent(cc.Label); if (l) item.label = String(l.string).slice(0, 30); } catch {}
    // public fields of the custom component(s)
    for (const c of node.components || []) {
      const name = className(c);
      if (!NODE_PATTERN.test(name)) continue;
      const fields = {};
      for (const k of Object.keys(c).slice(0, 80)) { if (!k.startsWith('_') || /ID|Type|type|id/.test(k)) { try { fields[k] = brief(c[k]); } catch {} } }
      (item.fields ||= {})[name] = fields;
    }
    if (depth > 0 && node.children?.length) item.children = node.children.slice(0, 12).map(ch => describeNode(ch, path + '/' + ch.name, null, depth - 1));
    return item;
  }

  // ---------- 4. resource paths ----------
  function bundles() {
    const out = {};
    try {
      cc.assetManager.bundles.forEach((b, name) => {
        let paths = [];
        try { paths = (b.getDirWithPath('', null) || []).map(i => i.path); } catch {}
        out[name] = { total: paths.length, matches: paths.filter(p => /zombie|card|seed|packet|almanac|icon|portrait/i.test(p)).slice(0, 200) };
      });
    } catch (e) { note('bundles', e); }
    return out;
  }

  // ---------- 5. icon extraction ----------
  function frameToDataUrl(frame) {
    const tex = frame?.texture;
    const img = tex?.image?.data || tex?._image?.data || tex?.image?._nativeAsset;
    if (!img) return { error: 'no image data on texture (' + className(tex) + ')' };
    const r = frame.rect;
    const c = document.createElement('canvas');
    const rotated = !!frame.rotated;
    c.width = rotated ? r.height : r.width;
    c.height = rotated ? r.width : r.height;
    const g = c.getContext('2d');
    if (rotated) { g.translate(0, c.height); g.rotate(-Math.PI / 2); }
    g.drawImage(img, r.x, r.y, rotated ? r.height : r.width, rotated ? r.width : r.height, 0, 0, rotated ? r.height : r.width, rotated ? r.width : r.height);
    try { return { url: c.toDataURL('image/png'), w: c.width, h: c.height, rotated }; } catch (e) { return { error: 'canvas tainted: ' + e.message }; }
  }
  function iconTest() {
    const results = [];
    const scene = cc.director.getScene();
    const owners = ['AlmanacElementForZombie', 'CardFeatureZombie', 'CardSelectAlmanac', 'CardFeature'].map(cls).filter(Boolean);
    const seen = new Set();
    for (const C of owners) {
      let comps = []; try { comps = scene.getComponentsInChildren(C); } catch {}
      for (const comp of comps.slice(0, 8)) {
        let sprites = []; try { sprites = comp.node.getComponentsInChildren(cc.Sprite); } catch {}
        for (const s of sprites) {
          const f = s.spriteFrame;
          if (!f || seen.has(f)) continue;
          seen.add(f);
          const r = frameToDataUrl(f);
          results.push({ owner: className(comp), node: s.node.name, frame: f.name, ...r, url: undefined, preview: r.url ? r.url.slice(0, 64) + '…' : null });
          if (r.url) previews.push({ label: className(comp) + ' / ' + f.name, url: r.url });
          if (results.length >= 40) return results;
        }
      }
    }
    return results;
  }
  let previews = [];
  function showPreviews() {
    document.getElementById('pvp-probe3-preview')?.remove();
    if (!previews.length) return;
    const box = document.createElement('div');
    box.id = 'pvp-probe3-preview';
    box.style.cssText = 'position:fixed;left:2%;right:2%;bottom:2%;max-height:45%;overflow:auto;z-index:2147483647;background:rgba(20,20,20,.92);border:2px solid #8bc34a;border-radius:8px;padding:6px;display:flex;flex-wrap:wrap;gap:6px;font:11px sans-serif;color:#ddd';
    const close = document.createElement('button');
    close.textContent = '关闭预览';
    close.onclick = () => box.remove();
    box.appendChild(close);
    for (const p of previews.slice(0, 40)) {
      const cell = document.createElement('div');
      cell.style.cssText = 'display:flex;flex-direction:column;align-items:center;width:96px';
      const img = new Image();
      img.src = p.url;
      img.style.cssText = 'max-width:92px;max-height:92px;background:#345';
      const cap = document.createElement('span');
      cap.textContent = p.label.slice(0, 36);
      cell.append(img, cap);
      box.appendChild(cell);
    }
    document.body.appendChild(box);
  }

  // ---------- export ----------
  async function save(kind) {
    await engine();
    previews = [];
    errors.length = 0;
    const dump = { kind, probeVersion: VERSION, at: new Date().toISOString() };
    try { dump.scene = cc.director.getScene().name; } catch {}
    try { dump.platform = ctx.compat.getPlatformVersion(); } catch {}
    try { dump.classes = classSources(); } catch (e) { note('classes', e); }
    try { dump.managers = managers(); } catch (e) { note('managers', e); }
    try { dump.sceneCards = sceneCards(); } catch (e) { note('sceneCards', e); }
    try { dump.bundles = bundles(); } catch (e) { note('bundles', e); }
    try { dump.icons = iconTest(); } catch (e) { note('icons', e); }
    dump.errors = errors.slice();
    const text = JSON.stringify(dump, null, 1);
    const fs = window.__TAURI__?.fs;
    let where = null;
    if (fs?.writeTextFile) {
      const opts = { baseDir: fs.BaseDirectory.AppData };
      const file = `${OUT_DIR}/${kind}-${Date.now()}.json`;
      try { await fs.mkdir(OUT_DIR, { ...opts, recursive: true }); await fs.writeTextFile(file, text, opts); where = file; }
      catch (e) { note('write', e); }
    }
    if (!where) { try { await navigator.clipboard.writeText(text); where = '剪贴板'; } catch {} }
    showPreviews();
    ctx.ui.toast(`已导出「${kind}」（${(text.length / 1024).toFixed(0)} KB）→ ${where || '失败'}；头像预览 ${previews.length} 张`, where ? 'success' : 'error');
  }

  ctx.controls.definePanel({
    title: 'PvP 探测器 v3',
    description: '分别在三个界面点对应按钮：沙盒（街机 → 沙盒，能看到僵尸卡栏时）、图鉴僵尸页、关卡里的植物选卡界面。',
    groups: [{
      title: '导出（自动保存到 gp-next/mod-data/pvzge.pvp/probe）',
      items: [
        { type: 'action', key: 'sandbox', label: '① 在沙盒（僵尸卡栏）导出', onClick: () => save('sandbox') },
        { type: 'action', key: 'almanac', label: '② 在图鉴僵尸页导出', onClick: () => save('almanac') },
        { type: 'action', key: 'chooser', label: '③ 在植物选卡界面导出', onClick: () => save('chooser') },
      ],
    }],
  });
  ctx.runtime.onDispose(() => document.getElementById('pvp-probe3-preview')?.remove(), 'probe3');
  ctx.log.info('PvP 探测器 v3 已加载');
}

export default { setup };
