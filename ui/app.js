/* YouTube 下载 · 页面 */
(function () {
  'use strict';

  const { h, $, $$, clear, invoke, on, toast, modal, busy, handleError, formatDuration, formatCount } = Kit;

  const AUDIO_LANGS = [
    ['', '默认音轨'], ['zh', '中文'], ['en', '英语'], ['ja', '日语'], ['ko', '韩语'], ['es', '西班牙语'],
    ['fr', '法语'], ['de', '德语'], ['pt', '葡萄牙语'], ['ru', '俄语'], ['hi', '印地语']
  ];
  const CHANNEL_TABS = [['videos', '视频'], ['shorts', 'Shorts'], ['streams', '直播回放']];
  const LINK_HINT = /youtube\.com\/|youtu\.be\//i;
  const LOGIN_CODES = new Set(['YTDLP_LOGIN', 'YTDLP_AGE', 'YTDLP_MEMBERS', 'YTDLP_PRIVATE']);
  /** 和网络 / 代理相关的错误：提示开 TUN 模式或虚拟网卡模式 */
  const NETWORK_HINT = /超时|长时间没有完成|连不上|连接失败|无法连接|网络|timeout|timed out|connection|network|getaddrinfo|ECONN|ETIMEDOUT|ENOTFOUND|远程|remote/i;
  const ITEM_FIELDS = ['id', 'title', 'owner', 'cover', 'duration', 'pubdate', 'quality'];

  const state = {
    sources: [],
    settings: {},
    loggedIn: true,
    lastClip: '',
    ignoredClip: '',
    lastSummary: '',
    lastWebLinks: [],
    lastWebText: '',
    qualityRows: new Set(),
    jobs: null,
    history: null,
    settingsCtl: null,
    showView: null
  };

  // ---------------- 小工具 ----------------

  function fillSelect(select, options) {
    for (const [value, text] of options) select.append(h('option', { value: String(value) }, text));
  }

  function pickItem(item) {
    const out = {};
    for (const key of ITEM_FIELDS) if (item[key] !== undefined) out[key] = item[key];
    return out;
  }

  function selectable(item) {
    return !item.unavailable;
  }

  // ---------------- 画质（每个视频可以单独选） ----------------

  function heightLabel(h) {
    const n = Number(h);
    if (n === 4320) return '4320p（8K）';
    if (n === 2160) return '2160p（4K）';
    if (n === 1440) return '1440p（2K）';
    return `${n}p`;
  }

  function showQualities() {
    return !!state.settings.parseQualities;
  }

  /** 这个视频已知的档位；null 表示还没读过（列表条目在开启「解析视频清晰度」后会后台读取） */
  function knownHeights(source, item) {
    if (item && Array.isArray(item.qualities)) return item.qualities;
    if (source.kind === 'video' && Array.isArray(source.qualities)) return source.qualities;
    return null;
  }

  /** 每个视频的画质下拉：「默认（最高画质·含声音）」+ 解析出来的真实档位 + 仅音频 */
  function qualityOptions(source, item) {
    const heights = knownHeights(source, item);
    const options = [['', '默认（最高画质·含声音）']];
    if (heights && heights.length) {
      // 只列这个视频真的有（解析出来的）档位
      for (const h of heights) options.push([String(h), heightLabel(h)]);
    } else if (!heights) {
      options.push(showQualities()
        ? ['__loading', '读取画质中…']
        : ['__unparsed', '未解析档位（上方可开启「解析视频清晰度」）']);
    }
    options.push(['audio', '仅音频']);
    return options;
  }

  /** 批量设置用的档位：只取已经解析出来的真实档位的并集 */
  function batchHeights(source) {
    const set = new Set();
    for (const it of source.items) {
      const heights = knownHeights(source, it);
      if (!heights) continue;
      for (const h of heights) set.add(h);
    }
    return Array.from(set).sort((a, b) => b - a);
  }

  /** 批量设置用的下拉（多一项「恢复默认」） */
  function batchQualityOptions(source) {
    return [['', '整批画质…'], ['default', '恢复默认']]
      .concat(batchHeights(source).map((h) => [String(h), heightLabel(h)]))
      .concat([['audio', '仅音频']]);
  }

  /** 重建一个画质下拉，保留原来选的值；原来那一档没有了就回到默认 */
  function fillQualitySelect(select, options, value) {
    const keep = options.some(([v]) => v === value) ? value : '';
    clear(select);
    fillSelect(select, options);
    for (const opt of select.querySelectorAll('option[value="__loading"], option[value="__unparsed"]')) opt.disabled = true;
    select.value = keep;
    return keep;
  }

  /** 后台读到一个视频的真实档位后，更新它所在的画质下拉（批量下拉跟着并集变） */
  function applyQualities(id, heights) {
    let dropped = 0;
    for (const entry of state.qualityRows) {
      if (!entry.select.isConnected) continue;
      if (entry.batch) {
        fillQualitySelect(entry.select, batchQualityOptions(entry.source), entry.select.value);
        continue;
      }
      if (!entry.item || entry.item.id !== id) continue;
      entry.item.qualities = Array.isArray(heights) ? heights : [];
      const before = entry.item.quality || '';
      entry.item.quality = fillQualitySelect(entry.select, qualityOptions(entry.source, entry.item), before);
      // 之前选的档位这个视频没有 → 回到「默认（最高档位）」
      if (before && !entry.item.quality) dropped += 1;
      entry.select.disabled = !selectable(entry.item);
    }
    if (dropped) toast(`有 ${dropped} 个视频没有原来选的档位，已改为「默认（最高档位）」`, 'warn');
  }

  /** 打开「解析视频清晰度」后，补齐当前结果里还没读过档位的列表条目 */
  function scanCurrent() {
    const items = [];
    for (const source of state.sources) {
      if (source.kind !== 'list') continue;
      for (const it of source.items) {
        if (!it.unavailable && it.id && !Array.isArray(it.qualities)) items.push({ id: it.id });
      }
    }
    if (!items.length) return;
    invoke('scan', { items }).catch(() => {});
  }

  // ---------------- 登录状态 ----------------

  async function refreshWhoami() {
    const el = $('#whoami');
    let me = null;
    try {
      me = await invoke('whoami');
    } catch (err) {
      el.className = 'kit-badge';
      el.textContent = '登录状态未知';
      el.title = err.message || '';
      showLoginHint(true);
      return;
    }
    el.className = `kit-badge ${me.loggedIn ? 'ok' : ''}`;
    if (me.loggedIn) {
      el.textContent = me.name ? `已登录：${me.name}` : '已登录';
      el.title = '解析和下载时带上这个账号的登录信息';
    } else {
      el.textContent = '未登录（匿名）';
      el.title = me.error
        ? `读取登录状态失败：${me.error}`
        : '公开视频不用登录，但最高画质通常要先登录';
    }
    showLoginHint(!me.loggedIn);
    $('#login-tip').classList.toggle('kit-hidden', !(me.source === 'plugin' && !me.loggedIn));
  }

  /** 未登录时提示：最高画质要先登录 */
  function showLoginHint(show) {
    const was = state.loggedIn;
    state.loggedIn = !show;
    const el = $('#quality-login-hint');
    if (el) el.classList.toggle('kit-hidden', !show);
    if (was !== state.loggedIn && state.sources.length) renderResults();
  }

  // ---------------- 解析 ----------------

  function setStatus(text) {
    $('#parse-status').textContent = text || '';
  }

  async function parse(text) {
    const input = $('#input');
    const value = String(text !== undefined ? text : input.value).trim();
    if (!value) {
      toast('请先粘贴链接', 'warn');
      input.focus();
      return;
    }
    setStatus('解析中…（频道和长播放列表需要十几秒）');
    const result = await busy($('#btn-parse'), () => invoke('parse', { text: value }));
    if (!result) {
      setStatus('');
      return;
    }
    const incoming = result.sources || [];
    state.sources = incoming.concat(state.sources.filter((s) => !incoming.some((x) => x.key === s.key)));
    renderErrors(result.errors || []);
    renderResults();
    const total = incoming.reduce((sum, s) => sum + s.items.length, 0);
    state.lastSummary = incoming.length ? `解析完成：${incoming.length} 个来源，共 ${total} 个视频` : '';
    setStatus(state.lastSummary);
  }

  function renderErrors(errors) {
    const box = clear($('#errors'));
    if (!errors.length) return;
    const needLogin = errors.some((e) => LOGIN_CODES.has(e.code));
    const needNetwork = errors.some((e) => NETWORK_HINT.test(String(e.message || '')));
    box.append(h('div', { class: 'kit-banner danger' },
      h('div', { class: 'kit-grow' },
        h('strong', null, `${errors.length} 条没有解析成功`),
        h('ul', { class: 'error-list' }, errors.slice(0, 10).map((e) => h('li', null,
          e.input ? h('span', { class: 'kit-mono' }, e.input.length > 60 ? `${e.input.slice(0, 60)}…` : e.input) : null,
          e.input ? '：' : '', e.message))),
        needLogin
          ? h('div', { class: 'login-hint' }, '需要登录时：在上方登录状态里选「插件内登录」后点「登录」，或点「导入 cookies.txt」，然后重新解析。')
          : null,
        needNetwork
          ? h('div', { class: 'login-hint network-hint' }, '连不上 YouTube 时：请先开启代理软件的「TUN 模式」或「虚拟网卡模式」，只开系统代理或浏览器代理不会生效；也可以在「设置 → 代理」里填上本地代理地址后再解析。')
          : null),
      h('button', { class: 'kit-btn sm ghost', onClick: () => clear(box) }, '关闭')));
  }

  // ---------------- 结果 ----------------

  function renderResults() {
    const box = clear($('#results'));
    state.qualityRows.clear();
    $('#parse-empty').classList.toggle('kit-hidden', state.sources.length > 0);
    for (const source of state.sources) box.append(sourceCard(source));
  }

  function metaLine(source) {
    const parts = [];
    if (source.owner) parts.push(source.owner);
    if (source.kind === 'list') {
      parts.push(source.truncated
        ? `已读取最新的 ${source.items.length} 个（列表更长，可在设置里调大上限）`
        : `共 ${source.items.length} 个`);
    }
    if (source.duration) parts.push(formatDuration(source.duration));
    if (source.stat && source.stat.view) {
      parts.push(`播放 ${formatCount(source.stat.view)}${source.stat.like ? ` · 点赞 ${formatCount(source.stat.like)}` : ''}`);
    }
    if (source.pubdate) parts.push(source.pubdate);
    return parts.join(' · ');
  }

  function videoExtras(source) {
    if (source.kind !== 'video') return null;
    const chips = [];
    if (source.qualities && source.qualities.length) {
      chips.push(h('span', { class: 'kit-muted' }, '画质'));
      for (const q of source.qualities) chips.push(h('span', { class: 'kit-chip' }, `${q}p`));
      // 未登录时最高画质往往拿不到，直接说明一下
      if (!state.loggedIn && Math.max.apply(null, source.qualities) < 2160) {
        chips.push(h('span', { class: 'kit-chip warn-chip', title: '登录或导入 cookies.txt 后重新解析，通常能多出更高档位' }, '未登录：最高画质要先登录'));
      }
    }
    if (source.audioLangs && source.audioLangs.length > 1) {
      chips.push(h('span', { class: 'kit-muted' }, '音轨'));
      for (const a of source.audioLangs.slice(0, 10)) chips.push(h('span', { class: 'kit-chip', title: a.code }, a.name));
    }
    if (source.subtitles && source.subtitles.length) {
      chips.push(h('span', { class: 'kit-muted' }, '字幕'));
      for (const s of source.subtitles.slice(0, 8)) chips.push(h('span', { class: 'kit-chip', title: s.code }, s.name));
      if (source.subtitles.length > 8) chips.push(h('span', { class: 'kit-muted' }, `等 ${source.subtitles.length} 种`));
    } else if (source.autoSubs) {
      chips.push(h('span', { class: 'kit-muted' }, '只有自动生成的字幕'));
    }
    return chips.length ? h('div', { class: 'kit-row extras' }, chips) : null;
  }

  function listButtons(source) {
    if (source.listType === 'channel' && source.base) {
      return CHANNEL_TABS.map(([tab, name]) => h('button', {
        class: `kit-btn sm ${source.tab === tab ? '' : 'ghost'}`,
        disabled: source.tab === tab,
        title: `解析这个频道的「${name}」`,
        onClick: () => parse(`${source.base}/${tab}`)
      }, name));
    }
    if (source.kind === 'video' && source.list) {
      return [h('button', {
        class: 'kit-btn sm ghost',
        title: '这个视频是从播放列表里打开的，可以整个列表一起解析',
        onClick: () => parse(`https://www.youtube.com/playlist?list=${encodeURIComponent(source.list)}`)
      }, '解析整个播放列表')];
    }
    return [];
  }

  function sourceCard(source) {
    const checks = new Map();
    const qualitySelects = new Map();
    const countEl = h('span', { class: 'count' });
    const dlBtn = h('button', { class: 'kit-btn primary' }, '下载选中 ', countEl);
    const selectedItems = () => source.items.filter((it) => it.selected && selectable(it));
    const updateCount = () => {
      const n = selectedItems().length;
      countEl.textContent = `(${n})`;
      dlBtn.disabled = n === 0;
    };
    const setAll = (fn) => {
      for (const it of source.items) {
        if (!selectable(it)) continue;
        it.selected = !!fn(it);
        const cb = checks.get(it);
        if (cb) cb.checked = it.selected;
      }
      updateCount();
    };
    dlBtn.addEventListener('click', () => startDownload(source, selectedItems(), dlBtn, false));

    const rows = source.items.map((it) => {
      const cb = h('input', { type: 'checkbox', 'aria-label': '选择' });
      cb.checked = !!it.selected && selectable(it);
      cb.disabled = !selectable(it);
      cb.addEventListener('change', () => {
        it.selected = cb.checked;
        updateCount();
      });
      checks.set(it, cb);
      const qSel = h('select', { class: 'kit-select quality-select', title: '这个视频单独的画质（1080p / 2K / 4K / 8K 等高画质会自动下载音轨并合并为带声音的视频）' });
      it.quality = fillQualitySelect(qSel, qualityOptions(source, it), it.quality || '');
      qSel.disabled = !selectable(it);
      qSel.addEventListener('click', (e) => e.stopPropagation());
      qSel.addEventListener('mousedown', (e) => e.stopPropagation());
      qSel.addEventListener('change', () => {
        it.quality = /^__/.test(qSel.value) ? '' : qSel.value;
        updateCount();
      });
      qualitySelects.set(it, qSel);
      state.qualityRows.add({ source, item: it, select: qSel });
      const sub = source.kind === 'list'
        ? [source.listType === 'channel' ? '' : it.owner, it.pubdate, it.views ? `播放 ${formatCount(it.views)}` : ''].filter(Boolean).join(' · ')
        : '';
      const badges = [];
      if (it.badge) badges.push(h('span', { class: `kit-badge ${it.unavailable ? 'danger' : 'warn'}` }, it.badge));
      if (it.downloaded) badges.push(h('span', { class: 'kit-badge ok' }, '已下载'));
      const tr = h('tr', { class: selectable(it) ? '' : 'disabled' },
        h('td', { class: 'col-check' }, cb),
        h('td', { class: 'col-index kit-muted' }, source.kind === 'list' ? String(it.index) : ''),
        h('td', { class: 'col-title' },
          h('div', { class: 'kit-ellipsis item-title', title: it.title }, it.title),
          sub ? h('div', { class: 'kit-muted item-sub kit-ellipsis' }, sub) : null),
        h('td', { class: 'col-quality' }, qSel),
        h('td', { class: 'col-badges' }, badges),
        h('td', { class: 'num kit-muted col-duration' }, it.duration ? formatDuration(it.duration) : ''));
      tr.addEventListener('click', (e) => {
        if (e.target === cb || cb.disabled) return;
        cb.checked = !cb.checked;
        it.selected = cb.checked;
        updateCount();
      });
      return tr;
    });

    /** 把选中的画质应用到勾选的视频；一个都没勾时应用到全部可下载的视频 */
    const batchSel = h('select', { class: 'kit-select quality-select batch-quality', title: '给勾选的视频统一设置画质' });
    fillQualitySelect(batchSel, batchQualityOptions(source), '');
    state.qualityRows.add({ source, item: null, select: batchSel, batch: true });
    batchSel.addEventListener('change', () => {
      const value = batchSel.value;
      if (!value) return;
      const chosen = value === 'default' ? '' : value;
      const picked = source.items.filter((it) => it.selected && selectable(it));
      const targets = picked.length ? picked : source.items.filter(selectable);
      let applied = 0;
      let waiting = 0;
      for (const it of targets) {
        const el = qualitySelects.get(it);
        if (!el) continue;
        // 只给真的有这一档（已经解析出来）的视频设置；还没读出来的先跳过
        const has = !chosen || Array.from(el.options).some((o) => o.value === chosen && !o.disabled);
        if (!has) {
          waiting += 1;
          continue;
        }
        it.quality = chosen;
        el.value = chosen;
        applied += 1;
      }
      batchSel.value = '';
      updateCount();
      const label = chosen ? (batchQualityOptions(source).find(([v]) => v === chosen) || [])[1] : '';
      const text = `已给 ${applied} 个视频设为${label ? `「${label}」` : '「默认（最高档位）」'}`;
      toast(waiting ? `${text}；另有 ${waiting} 个视频的画质还在读取，读完后再设一次` : text, waiting ? 'warn' : 'ok');
    });

    const many = source.items.length > 1;
    const toolbar = h('div', { class: 'kit-row source-tools' },
      many ? h('button', { class: 'kit-btn sm ghost', onClick: () => setAll(() => true) }, '全选') : null,
      many ? h('button', { class: 'kit-btn sm ghost', onClick: () => setAll(() => false) }, '全不选') : null,
      many ? h('button', { class: 'kit-btn sm ghost', onClick: () => setAll((it) => !it.selected) }, '反选') : null,
      many && source.items.some((it) => it.downloaded)
        ? h('button', { class: 'kit-btn sm ghost', onClick: () => setAll((it) => !it.downloaded) }, '只选未下载')
        : null,
      listButtons(source),
      batchSel,
      h('span', { class: 'kit-spacer' }),
      dlBtn);

    const cover = source.cover
      ? h('img', { class: 'source-cover', src: source.cover, referrerpolicy: 'no-referrer', alt: '' })
      : h('div', { class: 'source-cover placeholder' }, '▶');
    const card = h('div', { class: 'kit-card source', dataset: { key: source.key } },
      h('div', { class: 'kit-card-header source-head' },
        cover,
        h('div', { class: 'kit-grow source-meta' },
          h('div', { class: 'source-title', title: source.title },
            h('span', { class: 'kit-badge brand' }, source.typeName || '视频'), ' ', source.title),
          h('div', { class: 'kit-muted source-sub' }, metaLine(source))),
        h('div', { class: 'kit-row nowrap' },
          source.url ? h('button', { class: 'kit-btn sm ghost', onClick: () => busy(null, () => invoke('kit:open.external', { url: source.url })) }, '打开原页') : null,
          h('button', {
            class: 'kit-btn sm ghost', title: '从结果里移除',
            onClick: () => {
              state.sources = state.sources.filter((s) => s !== source);
              renderResults();
            }
          }, '移除'))),
      source.note ? h('div', { class: 'kit-banner warn source-note' }, h('span', { class: 'kit-grow' }, source.note)) : null,
      h('div', { class: 'kit-card-body source-body' }, toolbar, videoExtras(source)),
      h('div', { class: 'kit-card-body flush items-wrap' },
        h('table', { class: 'kit-table items' }, h('tbody', null, rows))));
    updateCount();
    return card;
  }

  async function startDownload(source, items, button, force) {
    if (!items.length) {
      toast('请先勾选要下载的视频', 'warn');
      return;
    }
    const folder = source.kind === 'list' ? (source.folder || source.title || '') : '';
    const r = await busy(button, () => invoke('download', { items: items.map(pickItem), folder, force: !!force }));
    if (!r) return;
    if (r.started) toast(`已加入 ${r.started} 个下载任务`, 'ok');
    if (r.skipped && r.skipped.length) {
      const again = await modal({
        title: `${r.skipped.length} 个已经下载过`,
        body: h('div', null,
          h('p', { style: { marginTop: 0 } }, '这些视频之前已经下载过，文件也还在，所以跳过了：'),
          h('ul', { class: 'skip-list' }, r.skipped.slice(0, 8).map((s) => h('li', { class: 'kit-ellipsis', title: s.path }, s.title))),
          r.skipped.length > 8 ? h('div', { class: 'kit-muted' }, `……另有 ${r.skipped.length - 8} 个`) : null),
        actions: [
          { text: '知道了', value: false },
          { text: '仍然重新下载', kind: 'primary', value: true }
        ]
      });
      if (again) {
        const r2 = await busy(null, () => invoke('download', { items: r.skipped.map((s) => s.item), folder, force: true }));
        if (r2 && r2.started) toast(`已加入 ${r2.started} 个下载任务`, 'ok');
      }
    }
  }

  let marksTimer = null;
  function refreshMarksSoon() {
    clearTimeout(marksTimer);
    marksTimer = setTimeout(() => refreshMarks().catch(() => {}), 400);
  }

  async function refreshMarks() {
    const all = [];
    for (const s of state.sources) for (const it of s.items) all.push(it);
    if (!all.length) return;
    const ids = new Set(await invoke('downloaded', { items: all.map(pickItem) }));
    let changed = false;
    for (const it of all) {
      const next = ids.has(it.id);
      if (!!it.downloaded !== next) {
        it.downloaded = next;
        changed = true;
      }
    }
    if (changed) renderResults();
  }

  // ---------------- 剪贴板 ----------------

  async function checkClipboard() {
    if (!state.settings.watchClipboard) return;
    let text = '';
    try {
      text = String(await invoke('kit:clipboard.read') || '').trim();
    } catch (e) {
      return;
    }
    if (!text || text.length > 5000 || !LINK_HINT.test(text)) return;
    if (text === state.lastClip || text === state.ignoredClip) return;
    if ($('#input').value.includes(text)) return;
    state.lastClip = text;
    $('#clip-text').textContent = `剪贴板里有 YouTube 链接：${text.length > 80 ? `${text.slice(0, 80)}…` : text}`;
    $('#clip-banner').classList.remove('kit-hidden');
  }

  // ---------------- 设置页 ----------------

  let validateTimer = null;
  function validateSoon() {
    clearTimeout(validateTimer);
    validateTimer = setTimeout(() => validate().catch(() => {}), 250);
  }

  async function validate() {
    const r = await invoke('validate', { proxy: $('#opt-proxy').value, rateLimit: $('#opt-rate').value });
    $('#proxy-hint').classList.toggle('bad', !r.proxy);
    $('#rate-hint').classList.toggle('bad', !r.rateLimit);
  }

  function openWeb(url, button) {
    return busy(button || null, () => invoke('web.open', { url: url || '' }));
  }

  function fillExtractedLinks(links, replace) {
    const list = Array.isArray(links) ? links.filter(Boolean) : [];
    if (!list.length) return 0;
    const input = $('#input');
    const prev = replace ? [] : String(input.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const merged = Array.from(new Set(prev.concat(list)));
    input.value = merged.join('\n');
    return list.length;
  }

  function showWebExtractBanner(data) {
    const links = Array.isArray(data && data.links) ? data.links : [];
    state.lastWebLinks = links;
    state.lastWebText = links.join('\n');
    const banner = $('#web-extract-banner');
    if (!links.length) {
      banner.classList.add('kit-hidden');
      return;
    }
    const label = data && data.copied ? '已从 YouTube 浏览页提取并复制' : '已从 YouTube 浏览页提取';
    $('#web-extract-text').textContent = `${label} ${links.length} 条去重视频 / Shorts 链接（可直接粘贴，或点右侧「填入批量下载」）`;
    banner.classList.remove('kit-hidden');
  }

  function pickBrowseStartUrl() {
    const raw = String(($('#input') && $('#input').value) || '').trim();
    const firstLine = raw.split(/\r?\n/).map((s) => s.trim()).find((s) => LINK_HINT.test(s));
    if (!firstLine) return '';
    const m = firstLine.match(/https?:\/\/[^\s"'<>]+/i);
    return m ? m[0] : '';
  }

  async function extractFromWeb(button) {
    const status = await invoke('web.status');
    if (!status || !status.open) {
      await openWeb(pickBrowseStartUrl(), button);
      toast('已打开 YouTube 内置浏览页：打开搜索/频道/播放列表页后，点击右下角「批量提取并复制本页视频链接」或再次点此按钮即可提取', 'ok', 4200);
      return;
    }
    const res = await busy(button || null, () => invoke('web.extract', { mode: 'copy' }));
    if (!res) return;
    if (!res.open) {
      await openWeb(pickBrowseStartUrl(), button);
      return;
    }
    if (!res.count) {
      toast('当前 YouTube 浏览页未检测到视频或 Shorts 链接，请先进入搜索页、频道页或播放列表页后再试', 'warn', 3800);
      return;
    }
    showWebExtractBanner(res);
    toast(`已提取并复制 ${res.count} 条 YouTube 视频链接到剪贴板`, 'ok');
  }

  // ---------------- 启动 ----------------

  async function main() {
    fillSelect($('#opt-audio-lang'), AUDIO_LANGS);
    await Kit.init();
    state.showView = Kit.tabs(document, (view) => {
      if (view === 'history' && state.history) state.history.refresh().catch(() => {});
      if (view === 'settings') validateSoon();
    });

    state.settingsCtl = await Kit.bindSettings(document);
    state.settings = state.settingsCtl.get();
    on('settings', (s) => {
      const prev = state.settings;
      state.settings = s;
      if (prev.accountSource !== s.accountSource) refreshWhoami();
      // 画质下拉里能不能选具体档位，取决于「解析视频清晰度」
      if (!!prev.parseQualities !== !!s.parseQualities) {
        if (s.parseQualities) scanCurrent();
        renderResults();
      }
    });
    on('accounts', () => refreshWhoami());
    on('parse-progress', (p) => {
      if (p && p.total > 1) setStatus(`解析中… 已完成 ${p.loaded} / ${p.total}`);
    });
    on('qualities', (p) => {
      if (!p || !p.id) return;
      applyQualities(p.id, p.heights || []);
    });
    on('qualities-progress', (p) => {
      if (!p || !p.total) return;
      setStatus(p.loaded < p.total
        ? `正在读取各视频的画质档位… ${p.loaded} / ${p.total}`
        : state.lastSummary);
    });
    on('qualities-done', () => setStatus(state.lastSummary));
    on('job', (job) => {
      if (job && job.state === 'done') refreshMarksSoon();
    });
    on('web-links-extracted', (data) => {
      if (!data || !data.count) return;
      showWebExtractBanner(data);
      if (data.mode === 'fill') {
        fillExtractedLinks(data.links, false);
        if (state.showView) state.showView('parse');
        toast(`已复制并填入 ${data.count} 条 YouTube 视频链接到批量框，点击「解析」即可下载`, 'ok', 3600);
      }
    });

    await Kit.mountAccountPicker($('#account'));
    state.jobs = await Kit.mountJobs($('#jobs'), {
      emptyText: '在「解析下载」页勾选视频并点「下载选中」后，进度会显示在这里。',
      onChange: (c) => {
        const el = $('#job-count');
        el.textContent = c.active ? String(c.active) : '';
        el.classList.toggle('kit-hidden', !c.active);
      }
    });
    state.history = await Kit.mountHistory($('#history'), { emptyText: '下载完成的视频会记在这里，也用来判断是否重复下载。' });
    await Kit.mountTools($('#tools'));

    $('#btn-parse').addEventListener('click', () => parse());
    $('#input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) parse();
    });
    $('#btn-paste').addEventListener('click', () => busy($('#btn-paste'), async () => {
      const text = String(await invoke('kit:clipboard.read') || '').trim();
      if (!text) {
        toast('剪贴板是空的', 'warn');
        return;
      }
      $('#input').value = text;
      await parse(text);
    }));
    $('#btn-clear').addEventListener('click', () => {
      state.sources = [];
      renderErrors([]);
      renderResults();
      setStatus('');
    });
    $('#btn-web-open').addEventListener('click', (e) => openWeb(pickBrowseStartUrl(), e.currentTarget));
    $('#btn-web-extract').addEventListener('click', (e) => extractFromWeb(e.currentTarget));
    $('#web-extract-fill').addEventListener('click', () => {
      const n = fillExtractedLinks(state.lastWebLinks, false);
      if (n) toast(`已将 ${n} 条链接填入批量解析框`, 'ok');
    });
    $('#web-extract-parse').addEventListener('click', () => {
      const n = fillExtractedLinks(state.lastWebLinks, true);
      $('#web-extract-banner').classList.add('kit-hidden');
      if (n) parse();
    });
    $('#web-extract-copy').addEventListener('click', async () => {
      if (!state.lastWebText) return;
      try {
        await invoke('kit:clipboard.write', { text: state.lastWebText });
        toast(`已重新复制 ${state.lastWebLinks.length} 条链接`, 'ok');
      } catch (err) {
        handleError(err);
      }
    });
    $('#web-extract-close').addEventListener('click', () => $('#web-extract-banner').classList.add('kit-hidden'));
    $('#btn-clear-jobs').addEventListener('click', () => busy(null, () => state.jobs.clearFinished()));
    $('#btn-reset-dir').addEventListener('click', () => busy(null, () => state.settingsCtl.save({ downloadDir: '' })));
    $('#clip-parse').addEventListener('click', () => {
      $('#clip-banner').classList.add('kit-hidden');
      $('#input').value = state.lastClip;
      parse(state.lastClip);
    });
    $('#clip-ignore').addEventListener('click', () => {
      state.ignoredClip = state.lastClip;
      $('#clip-banner').classList.add('kit-hidden');
    });
    $('#opt-proxy').addEventListener('input', validateSoon);
    $('#opt-rate').addEventListener('input', validateSoon);
    window.addEventListener('focus', () => checkClipboard());

    renderResults();
    await refreshWhoami();
    checkClipboard();
    window.__ytReady = true;
  }

  main().catch((err) => {
    handleError(err);
    window.__ytReady = true;
  });
})();
