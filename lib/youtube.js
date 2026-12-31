/**
 * YouTube：链接识别、yt-dlp 参数、解析结果整理。纯函数，不依赖 Electron。
 */

'use strict';

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const LIST_ID = /^[A-Za-z0-9_-]{10,80}$/;
const YT_HOST = /(^|\.)(youtube\.com|youtube-nocookie\.com)$/i;
// 链接在空白、引号、尖括号和中文标点处结束
const URL_RE = /(?:https?:\/\/|(?:^|[^\w.])(?=(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\/))[^\s"'<>\u3000-\u303f\uff01-\uff0f\uff1a-\uff20]+/gi;
const HANDLE = /^@[\p{L}\p{N}_.\-\u00b7]{3,30}$/u;

const CHANNEL_TABS = {
  videos: '视频',
  shorts: 'Shorts',
  streams: '直播回放'
};

const HEIGHTS = [4320, 2160, 1440, 1080, 720, 480, 360, 240, 144];

const QUALITY_OPTIONS = [
  ['best', '最高画质'],
  ['4320', '8K（4320p）'],
  ['2160', '4K（2160p）'],
  ['1440', '2K（1440p）'],
  ['1080', '1080p'],
  ['720', '720p'],
  ['480', '480p'],
  ['360', '360p'],
  ['240', '240p'],
  ['144', '144p'],
  ['audio', '仅音频']
];

const LANG_NAMES = {
  zh: '中文',
  'zh-Hans': '简体中文',
  'zh-Hant': '繁体中文',
  'zh-CN': '简体中文',
  'zh-TW': '繁体中文',
  'zh-HK': '繁体中文（香港）',
  en: '英语',
  ja: '日语',
  ko: '韩语',
  es: '西班牙语',
  fr: '法语',
  de: '德语',
  pt: '葡萄牙语',
  ru: '俄语',
  it: '意大利语',
  hi: '印地语',
  ar: '阿拉伯语',
  id: '印尼语',
  vi: '越南语',
  th: '泰语',
  tr: '土耳其语'
};

const NAME_STYLES = {
  title: '%(title).150B',
  'title-id': '%(title).150B [%(id)s]',
  'date-title': '%(upload_date>%Y-%m-%d|未知日期)s %(title).150B',
  'channel-title': '%(channel,uploader|未知频道).60B - %(title).150B'
};

const LIVE_BADGES = {
  is_live: ['直播中', true],
  is_upcoming: ['未开始', true],
  post_live: ['回放处理中', false]
};

const AVAILABILITY_BADGES = {
  private: ['私享', true],
  premium_only: ['Premium 专享', true],
  subscriber_only: ['频道会员', false],
  needs_auth: ['需要登录', false]
};

function langName(code) {
  const c = String(code || '');
  return LANG_NAMES[c] || LANG_NAMES[c.split('-')[0]] || c;
}

// ---------------- 链接识别 ----------------

/** 取开头的 11 位视频 id；链接后面紧跟着文字（分享文案里常见）时也能认出来 */
function idPrefix(value) {
  const m = /^([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/.exec(String(value || ''));
  return m ? m[1] : '';
}

function videoTarget(id, list, variant) {
  const t = { type: 'video', key: `video:${id}`, id, url: `https://www.youtube.com/watch?v=${id}`, variant: variant || '' };
  // RD 开头的是按观看记录生成的合辑（Mix），没有固定内容，不当作播放列表
  if (list && LIST_ID.test(list) && !/^RD/.test(list)) t.list = list;
  return t;
}

function playlistTarget(id) {
  return { type: 'playlist', key: `playlist:${id}`, id, url: `https://www.youtube.com/playlist?list=${id}` };
}

function channelTarget(base, tab) {
  const t = CHANNEL_TABS[tab] ? tab : 'videos';
  return { type: 'channel', key: `channel:${base}/${t}`, base, tab: t, url: `${base}/${t}` };
}

/** 一个链接 → 视频 / 播放列表 / 频道；不是 YouTube 链接返回 null */
function classify(raw) {
  let s = String(raw || '').trim().replace(/[).,;!?\]]+$/, '');
  if (!/^https?:\/\//i.test(s)) s = `https://${s.replace(/^\/+/, '')}`;
  let u;
  try {
    u = new URL(s);
  } catch (e) {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split('/').filter(Boolean);
  const list = u.searchParams.get('list') || '';
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    const id = idPrefix(parts[0]);
    return id ? videoTarget(id, list) : null;
  }
  if (!YT_HOST.test(host)) return null;
  const first = (parts[0] || '').toLowerCase();
  const v = idPrefix(u.searchParams.get('v'));
  if ((first === 'watch' || !first) && v) return videoTarget(v, list);
  const pathId = idPrefix(parts[1]);
  if (['shorts', 'live', 'embed', 'v', 'e'].includes(first) && pathId) {
    return videoTarget(pathId, list, first === 'shorts' ? 'short' : first === 'live' ? 'live' : '');
  }
  if ((first === 'playlist' || first === 'watch') && LIST_ID.test(list) && !/^RD/.test(list)) return playlistTarget(list);
  let base = '';
  let rest = [];
  if (parts[0] && parts[0].startsWith('@')) {
    base = `/${parts[0]}`;
    rest = parts.slice(1);
  } else if (['channel', 'c', 'user'].includes(first) && parts[1]) {
    base = `/${first}/${parts[1]}`;
    rest = parts.slice(2);
  }
  if (base) return channelTarget(`https://www.youtube.com${base}`, String(rest[0] || '').toLowerCase());
  return null;
}

/**
 * 从粘贴的文字里取出所有 YouTube 目标。没有链接的行里，单独的视频 id 和 @用户名 也认。
 * @returns {{ targets: object[], unknown: string[] }} unknown 是其他网站的链接
 */
function parseInput(text) {
  const src = String(text || '');
  const targets = [];
  const unknown = [];
  const seen = new Set();
  const add = (t, input) => {
    if (!t) {
      if (!unknown.includes(input)) unknown.push(input);
      return;
    }
    if (seen.has(t.key)) {
      const prev = targets.find((x) => x.key === t.key);
      if (prev && t.list && !prev.list) prev.list = t.list;
      return;
    }
    seen.add(t.key);
    targets.push(Object.assign(t, { input }));
  };
  for (const line of src.split(/\r?\n/)) {
    const urls = (line.match(URL_RE) || []).map((x) => x.replace(/^[^\w]*(?=(?:https?:|www\.|m\.|music\.|youtube\.com|youtu\.be))/i, ''));
    if (urls.length) {
      for (const raw of urls) add(classify(raw), raw);
      continue;
    }
    const s = line.trim();
    if (VIDEO_ID.test(s) && /[0-9_-]|[A-Z].*[a-z]|[a-z].*[A-Z]/.test(s)) add(videoTarget(s), s);
    else if (HANDLE.test(s)) add(channelTarget(`https://www.youtube.com/${encodeURIComponent(s).replace(/%40/, '@')}`, 'videos'), s);
  }
  return { targets, unknown };
}

// ---------------- 内置浏览器页面链接批量提取（#26） ----------------

const YT_ORIGIN = 'https://www.youtube.com';
const WEB_BAR_ID = 'zc-yt-extract-bar';

/** 校验并规范化内置浏览页要打开的 YouTube 地址（拒绝非 YouTube 或非 http(s) 协议） */
function normalizeBrowseUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return `${YT_ORIGIN}/`;
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s.replace(/^\/+/, '')}`);
  } catch (e) {
    return `${YT_ORIGIN}/`;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `${YT_ORIGIN}/`;
  const host = u.hostname.toLowerCase();
  if (!YT_HOST.test(host) && host !== 'youtu.be' && host !== 'www.youtu.be') return `${YT_ORIGIN}/`;
  return u.href;
}

/**
 * 从 YouTube 内置浏览页的 DOM 链接列表中提取全部去重视频链接（watch?v=... 与 /shorts/...），
 * 保持页面出现顺序，忽略频道主页、纯播放列表链接和非 YouTube 外链。
 */
function extractPageLinksFromHrefs(hrefs, pageUrl) {
  const rawList = [];
  if (pageUrl) rawList.push(pageUrl);
  for (const h of Array.isArray(hrefs) ? hrefs : []) {
    if (h) rawList.push(h);
  }
  const byId = new Map();
  const order = [];

  for (const raw of rawList) {
    const s = String(raw || '').trim();
    if (!s || /^javascript:/i.test(s)) continue;
    let abs = s;
    if (s.startsWith('//')) abs = `https:${s}`;
    else if (s.startsWith('/')) abs = `${YT_ORIGIN}${s}`;
    const t = classify(abs);
    if (!t || t.type !== 'video' || !VIDEO_ID.test(t.id)) continue;
    const canonical = t.variant === 'short'
      ? `${YT_ORIGIN}/shorts/${t.id}`
      : `${YT_ORIGIN}/watch?v=${t.id}`;
    if (!byId.has(t.id)) {
      byId.set(t.id, { id: t.id, variant: t.variant || '', url: canonical });
      order.push(t.id);
    }
  }

  const items = order.map((id) => byId.get(id));
  const links = items.map((x) => x.url);
  return {
    items,
    links,
    count: links.length,
    text: links.join('\n')
  };
}

/** 注入 YouTube 内置浏览器页面，采集当前搜索页 / 频道页 / 播放列表页 / 首页的全部视频链接 */
function domLinkCollectorScript() {
  return `(() => {
    const seen = new Set();
    const hrefs = [];
    const push = (v) => {
      if (!v || typeof v !== 'string') return;
      const s = v.trim();
      if (!s || seen.has(s) || hrefs.length >= 3000) return;
      seen.add(s);
      hrefs.push(s);
    };
    const SEL = 'a[href*="/watch"], a[href*="/shorts/"], a[href*="/live/"], a[href*="youtu.be/"], ytd-rich-item-renderer a#thumbnail, ytd-video-renderer a#video-title, ytd-grid-video-renderer a#video-title, ytd-playlist-video-renderer a#video-title, ytd-playlist-panel-video-renderer a#wc-endpoint, ytd-reel-item-renderer a, ytm-shorts-lockup-view-model a';
    const scan = (root) => {
      if (!root || typeof root.querySelectorAll !== 'function') return;
      for (const a of root.querySelectorAll(SEL)) {
        push(a.getAttribute('href') || '');
        if (a.href) push(a.href);
      }
    };
    scan(document);
    return {
      pageUrl: String(location.href || ''),
      pageTitle: String(document.title || ''),
      hrefs
    };
  })()`;
}

const WEB_BAR_CSS = [
  '.bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;',
  'background:rgba(15,23,42,.95);border:1px solid rgba(148,163,184,.35);border-radius:14px;',
  'box-shadow:0 10px 28px rgba(15,23,42,.38);color:#f8fafc;',
  'font:12px/1.4 "Microsoft YaHei","PingFang SC",system-ui,sans-serif;max-width:calc(100vw - 24px);}',
  '.badge{padding:3px 8px;border-radius:999px;background:rgba(255,255,255,.12);color:#e2e8f0;font-weight:600;white-space:nowrap;}',
  '.btn{all:initial;cursor:pointer;padding:6px 12px;border-radius:999px;font:600 12px/1.2 "Microsoft YaHei","PingFang SC",system-ui,sans-serif;white-space:nowrap;transition:filter .15s;}',
  '.btn:hover{filter:brightness(1.08);}',
  '.btn.primary{background:linear-gradient(135deg,#dc2626,#ef4444);color:#fff;}',
  '.btn.secondary{background:#2563eb;color:#fff;}',
  '.btn.ghost{background:rgba(255,255,255,.1);color:#e2e8f0;border:1px solid rgba(148,163,184,.3);padding:5px 9px;}',
  '.status{color:#94a3b8;max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
  '.status[data-tone="ok"]{color:#4ade80;font-weight:600;}',
  '.status[data-tone="warn"]{color:#fbbf24;font-weight:600;}'
].join('');

/** 注入 YouTube 内置浏览页的悬浮提取工具条（Shadow DOM + CSSOM，零 innerHTML，完全兼容 Trusted Types） */
function webToolbarScript() {
  return `(() => {
    const ID = ${JSON.stringify(WEB_BAR_ID)};
    const root = document.body || document.documentElement;
    if (!root) return { count: 0, action: null };
    if (window.__zcYtBarDock !== 'top' && window.__zcYtBarDock !== 'bottom') window.__zcYtBarDock = 'bottom';

    const ids = new Set();
    const grabId = (href) => {
      const s = String(href || '');
      let m = s.match(/[?&]v=([A-Za-z0-9_-]{11})(?:[^A-Za-z0-9_-]|$)/);
      if (m) { ids.add(m[1]); return; }
      m = s.match(/\\/(?:shorts|live)\\/([A-Za-z0-9_-]{11})(?:[^A-Za-z0-9_-]|$)/);
      if (m) ids.add(m[1]);
    };
    grabId(location.href);
    try {
      const links = document.querySelectorAll('a[href*="/watch"], a[href*="/shorts/"], a[href*="/live/"]');
      for (const a of links) grabId(a.getAttribute('href') || a.href || '');
    } catch (e) {}
    const count = ids.size;

    const applyDock = (host) => {
      const pos = window.__zcYtBarDock === 'top' ? 'top' : 'bottom';
      host.style.top = pos === 'top' ? '12px' : 'auto';
      host.style.bottom = pos === 'bottom' ? '16px' : 'auto';
      const dockBtn = host.shadowRoot && host.shadowRoot.querySelector('.dock');
      if (dockBtn) dockBtn.textContent = pos === 'top' ? '↓ 移到底部' : '↑ 移到顶部';
    };

    let host = document.getElementById(ID);
    if (!host) {
      host = document.createElement('div');
      host.id = ID;
      host.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;';
      const shadow = host.attachShadow({ mode: 'open' });
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(${JSON.stringify(WEB_BAR_CSS)});
      shadow.adoptedStyleSheets = [sheet];

      const bar = document.createElement('div');
      bar.className = 'bar';
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = '本页视频 0 条';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn primary';
      copyBtn.textContent = '批量提取并复制本页视频链接';
      copyBtn.addEventListener('click', () => {
        window.__zcYtBarAction = { mode: 'copy', ts: Date.now() };
      });

      const fillBtn = document.createElement('button');
      fillBtn.type = 'button';
      fillBtn.className = 'btn secondary';
      fillBtn.textContent = '填入批量下载';
      fillBtn.addEventListener('click', () => {
        window.__zcYtBarAction = { mode: 'fill', ts: Date.now() };
      });

      const status = document.createElement('span');
      status.className = 'status';
      status.textContent = '浏览搜索/频道/播放列表后可一键提取';

      const dock = document.createElement('button');
      dock.type = 'button';
      dock.className = 'btn ghost dock';
      dock.addEventListener('click', () => {
        window.__zcYtBarDock = window.__zcYtBarDock === 'top' ? 'bottom' : 'top';
        applyDock(host);
      });

      bar.append(badge, copyBtn, fillBtn, status, dock);
      shadow.append(bar);
      root.appendChild(host);
    }

    const badgeEl = host.shadowRoot && host.shadowRoot.querySelector('.badge');
    if (badgeEl) badgeEl.textContent = '本页视频 ' + count + ' 条';
    applyDock(host);

    const action = window.__zcYtBarAction || null;
    window.__zcYtBarAction = null;
    return { count, action };
  })()`;
}

function webToolbarStatusScript(text, tone) {
  return `(() => {
    const host = document.getElementById(${JSON.stringify(WEB_BAR_ID)});
    const el = host && host.shadowRoot && host.shadowRoot.querySelector('.status');
    if (!el) return false;
    el.textContent = ${JSON.stringify(String(text || ''))};
    el.dataset.tone = ${JSON.stringify(String(tone || ''))};
    return true;
  })()`;
}

// ---------------- yt-dlp 参数 ----------------

function cleanLang(code) {
  const c = String(code || '').trim();
  return /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(c) ? c : '';
}

/** 字幕语言：逗号分隔，允许 yt-dlp 的通配写法（zh.*），最多 10 个 */
function cleanSubLangs(raw) {
  return String(raw || '')
    .split(/[,，;；\s]+/)
    .map((x) => x.trim())
    .filter((x) => /^[A-Za-z0-9_.*+-]{1,20}$/.test(x))
    .slice(0, 10)
    .join(',');
}

function cleanFormatId(raw) {
  const s = String(raw || '').trim();
  return /^[A-Za-z0-9_.-]{1,32}$/.test(s) ? s : '';
}

/** 构造配对音轨选择器：MP4 优先原生 m4a/AAC，避免 Opus 直接进 MP4 导致部分播放器无声 */
function audioSelectors(isMp4, langSel) {
  const list = [];
  if (isMp4) {
    if (langSel) list.push(`ba[ext=m4a]${langSel}`, `ba${langSel}`);
    list.push('ba[ext=m4a]', 'ba');
  } else {
    if (langSel) list.push(`ba${langSel}`);
    list.push('ba');
  }
  return list;
}

/**
 * 画质 / 编码 / 音轨 / 封装 → -f、-S 和合并参数。
 * 高清档位（1080p / 2K / 4K / 8K）在 YouTube 均为独立 DASH 视频流，始终与最佳音轨配对（bv*+ba）并由 FFmpeg 合并；
 * MP4 封装优先原生 m4a/AAC 音轨，保证 Windows / macOS / 剪辑软件均有声音；
 * 兼容模式优先 H.264 + AAC，先按分辨率排再挑编码，避免把最高画质或 4K/2K 降成低分辨率单流。
 */
function formatArgs(prefs) {
  const p = prefs || {};
  const lang = cleanLang(p.audioLang);
  const langSel = lang ? `[language^=${lang}]` : '';
  if (p.quality === 'audio') {
    const m4a = p.audioFormat === 'm4a';
    const sel = m4a
      ? [langSel ? `ba[ext=m4a]${langSel}` : '', langSel ? `ba${langSel}` : '', 'ba[ext=m4a]', 'ba', 'b']
      : [langSel ? `ba${langSel}` : '', 'ba', 'b'];
    const args = ['-f', sel.filter(Boolean).join('/'), '-x', '--audio-format', m4a ? 'm4a' : 'mp3'];
    if (!m4a) args.push('--audio-quality', '192K');
    return args.concat(['--embed-metadata', '--embed-thumbnail']);
  }
  const container = p.container === 'mkv' ? 'mkv' : 'mp4';
  const isMp4 = container === 'mp4';
  const height = HEIGHTS.includes(Number(p.quality)) ? Number(p.quality) : 0;
  const fid = cleanFormatId(p.formatId);
  const audios = audioSelectors(isMp4, langSel);
  const sel = [];
  if (fid) {
    for (const a of audios) sel.push(`${fid}+${a}`);
  }
  for (const a of audios) sel.push(`bv*+${a}`);
  sel.push('b');
  // 先按分辨率排，再挑编码：否则「兼容优先」会把最高画质或 2160 / 1440 降成低分辨率的 H.264/AAC 单流
  const sort = [];
  if (height) sort.push(`res:${height}`);
  else if (p.codec === 'avc') sort.push('res');
  if (p.codec === 'avc') sort.push('vcodec:h264');
  if (p.codec === 'avc' && isMp4) sort.push('acodec:aac', 'aext:m4a');
  const args = ['-f', sel.join('/')];
  if (sort.length) args.push('-S', sort.join(','));
  return args.concat(['--merge-output-format', container]);
}

/**
 * 画质回退参数：默认线路触发 YTDLP_FORMAT（常见于导入 Cookie 后 web 客户端被 YouTube SABR / PO Token
 * 拦截只剩故事板图，或所选编码/音轨组合在备用客户端不存在）时放宽编码与格式约束，尽量保住目标分辨率，
 * 但绝不退回无声纯视频流 bv* 或纯音频流 ba，保证视频下载始终带声音。
 */
function fallbackFormatArgs(prefs, opts) {
  const p = prefs || {};
  const o = opts || {};
  if (p.quality === 'audio') {
    const m4a = p.audioFormat === 'm4a';
    const sel = o.anyFormat ? 'ba/b/best' : (m4a ? 'ba[ext=m4a]/ba/b' : 'ba/b');
    const args = ['-f', sel, '-x', '--audio-format', m4a ? 'm4a' : 'mp3'];
    if (!m4a) args.push('--audio-quality', '192K');
    return args.concat(['--embed-metadata', '--embed-thumbnail']);
  }
  const container = p.container === 'mkv' ? 'mkv' : 'mp4';
  const isMp4 = container === 'mp4';
  const height = HEIGHTS.includes(Number(p.quality)) ? Number(p.quality) : 0;
  const lang = o.anyFormat ? '' : cleanLang(p.audioLang);
  const langSel = lang ? `[language^=${lang}]` : '';
  const audios = audioSelectors(isMp4, langSel);
  const sel = audios.map((a) => `bv*+${a}`).concat(o.anyFormat ? ['b', 'best'] : ['b']);
  const args = ['-f', sel.join('/')];
  if (!o.anyFormat && !o.dropSort && height) args.push('-S', `res:${height}`);
  return args.concat(['--merge-output-format', container]);
}

/** 单独补下最佳音轨的参数（检测到成品无声或跨客户端拆流合并时使用，不经 -x 重编码） */
function audioTrackArgs(prefs) {
  const p = prefs || {};
  const isMp4 = p.container !== 'mkv';
  const lang = cleanLang(p.audioLang);
  const langSel = lang ? `[language^=${lang}]` : '';
  return ['-f', audioSelectors(isMp4, langSel).concat(['ba*']).join('/')];
}

/** 仅在所有单次 bv*+ba/b 线路均失败时，供跨客户端「先下视频轨 + 再下音轨 + FFmpeg 合并」兜底使用 */
function videoOnlyArgs(prefs, opts) {
  const p = prefs || {};
  const o = opts || {};
  const height = HEIGHTS.includes(Number(p.quality)) ? Number(p.quality) : 0;
  const fid = cleanFormatId(p.formatId);
  const args = ['-f', fid ? `${fid}/bv*` : 'bv*'];
  if (!o.dropSort) {
    const sort = [];
    if (height) sort.push(`res:${height}`);
    else if (p.codec === 'avc') sort.push('res');
    if (p.codec === 'avc') sort.push('vcodec:h264');
    if (sort.length) args.push('-S', sort.join(','));
  }
  return args;
}

/** 返回的 -J 元数据里是否包含可下载的音视频格式（过滤掉只有故事板图 sb0..sb3 的退化响应） */
function hasPlayableFormats(info) {
  if (!info || typeof info !== 'object') return false;
  if (info.live_status === 'is_live' || info.live_status === 'is_upcoming') return true;
  const formats = Array.isArray(info.formats) ? info.formats : [];
  return formats.some((f) => f && ((f.vcodec && f.vcodec !== 'none') || (f.acodec && f.acodec !== 'none')));
}

const RELOAD_ERR_RE = /the page needs to be reloaded|reload the page/i;
const CLIENT_FALLBACK_ERR_RE = /po.?token|sabr|nsig|signature|player response|unable to extract|failed to extract/i;
const CLIENT_FALLBACK_CODES = new Set(['YTDLP_FORMAT', 'YTDLP_PARSE', 'YTDLP_FORBIDDEN', 'YTDLP_LOGIN']);
const RELOAD_ERROR_MESSAGE = 'YouTube 返回「The page needs to be reloaded」风控提示（已自动清缓存并切换多条客户端线路重试仍失败）。请尝试切换「匿名」模式、更换代理节点或更新 yt-dlp 组件后再试';

/** 从 yt-dlp 的 warnings / errors / tail 中提取更真实的格式解析失败原因（避免把 nsig/签名解析失败或人机验证误报成 Cookie 失效或无可用画质） */
function extractFormatHint(out) {
  const o = out && typeof out === 'object' ? out : {};
  const lines = []
    .concat(Array.isArray(o.warnings) ? o.warnings : [])
    .concat(Array.isArray(o.errors) ? o.errors : [])
    .concat(Array.isArray(o.tail) ? o.tail : [])
    .map((x) => String(x || '').trim())
    .filter(Boolean);
  const text = lines.join('\n');
  if (!text) return null;
  const pick = (re) => (lines.find((l) => re.test(l)) || '').slice(0, 220);
  const oldYtdlp = /your yt-dlp version .* is older than|strongly recommended to always use the latest version/i.test(text);
  const tagOld = (hint) => (oldYtdlp ? Object.assign({}, hint, { oldYtdlp: true }) : hint);
  if (/nsig extraction failed|signature extraction failed|falling back to generic n function|unable to extract.*player/i.test(text)) {
    return tagOld({ kind: 'signature', outdatedYtdlp: true, detail: pick(/nsig extraction failed|signature extraction failed|falling back to generic n function|unable to extract/i) });
  }
  if (/(?:unknown|invalid|unsupported).{0,24}player.?client/i.test(text)) {
    return tagOld({ kind: 'client', outdatedYtdlp: true, detail: pick(/player.?client/i) });
  }
  if (/precondition check failed/i.test(text)) {
    return tagOld({ kind: 'precondition', outdatedYtdlp: true, detail: pick(/precondition check failed/i) });
  }
  if (/sign in to confirm you['\u2019]re not a bot|not a bot/i.test(text)) {
    return tagOld({ kind: 'bot_wall', outdatedYtdlp: false, detail: pick(/sign in to confirm|not a bot/i) });
  }
  if (/po.?token|sabr/i.test(text)) {
    return tagOld({ kind: 'potoken', outdatedYtdlp: false, detail: pick(/po.?token|sabr/i) });
  }
  if (/only images are available/i.test(text)) {
    return tagOld({ kind: 'storyboard', outdatedYtdlp: false, detail: pick(/only images are available/i) });
  }
  if (oldYtdlp) {
    return { kind: 'outdated_version', outdatedYtdlp: true, oldYtdlp: true, detail: pick(/your yt-dlp version|always use the latest version/i) };
  }
  return null;
}

function formatFailureMessage(opts) {
  const o = opts || {};
  const hint = o.hint || null;
  const hasCookie = !!o.hasCookie;
  const anonBotWall = !!o.anonBotWall;
  const prefix = o.context === 'resolve' ? '解析视频格式失败' : '未能从当前视频获取到可下载画质';
  if (hint && hint.kind === 'outdated_version') {
    return `${prefix}（检测到当前 yt-dlp 组件版本过旧）：请先在客户端组件中心更新 yt-dlp 组件后再试${hasCookie ? '；若仍失败可尝试切换「匿名」模式或更换代理节点' : '；若仍失败可尝试更换代理节点或登录账号'}`;
  }
  if (hint && hint.outdatedYtdlp) {
    return `${prefix}（检测到 yt-dlp 签名/播放器参数解析失败，常见于 yt-dlp 组件版本过旧）：请先在客户端组件中心更新 yt-dlp 组件后再试${hasCookie ? '；若仍失败可尝试切换「匿名」模式或更换代理节点' : '；若仍失败可尝试更换代理节点或登录账号'}`;
  }
  if (hint && hint.kind === 'bot_wall') {
    const upd = hint.oldYtdlp ? '先在客户端组件中心更新 yt-dlp 组件，再' : '';
    if (hasCookie && anonBotWall) {
      return `${prefix}（当前账号/Cookie 未返回可用画质，且匿名回退线路触发了 YouTube 人机验证）：请${upd}更换代理节点、重新导入最新 cookies.txt 后再试`;
    }
    if (hasCookie) {
      return `${prefix}（YouTube 对当前请求触发了人机验证）：请${upd}更换代理节点、切换「匿名」模式或重新导入最新 cookies.txt 后再试`;
    }
    return `${prefix}（YouTube 要求进行人机验证，当前并非 Cookie 失效）：请${upd}更换代理节点，或在插件内登录 YouTube 账号 / 导入 cookies.txt 后再试`;
  }
  if (hint && hint.kind === 'potoken') {
    return `${prefix}（YouTube 当前对该线路启用了 PO Token / SABR 限制）：请先更新 yt-dlp 组件、切换「匿名」或更换代理节点后再试`;
  }
  if (hasCookie && anonBotWall) {
    return `${prefix}（当前账号/Cookie 未返回可用画质，且匿名回退线路触发了 YouTube 人机验证）：请先在组件中心更新 yt-dlp 组件，或更换代理节点、重新导入最新 cookies.txt 后再试`;
  }
  if (hasCookie) {
    return `${prefix}（已自动清缓存并切换多条兼容线路仍无可用画质）：可能是 yt-dlp 组件版本较旧或当前 Cookie 受限，请尝试更新 yt-dlp 组件、切换「匿名」模式或更换代理节点后再试`;
  }
  return `${prefix}（已自动清缓存并切换多条兼容线路仍无可用画质）：请尝试更新 yt-dlp 组件、更换代理节点或登录 YouTube 账号后再试`;
}

function forbiddenError(err, hasCookies) {
  const hint = hasCookies
    ? '当前导入的 Cookie 可能受限或失效，请尝试切换「匿名」模式、重新导入最新 cookies.txt、更换代理节点或更新 yt-dlp 组件后再试'
    : '请尝试更换代理节点、登录 YouTube 账号（或导入 cookies.txt）或更新 yt-dlp 组件后再试';
  return Object.assign(
    new Error(`YouTube 拒绝了下载请求（HTTP 403，已自动清缓存并切换多条客户端线路重试仍失败）：${hint}`),
    { code: 'YTDLP_FORBIDDEN', detail: (err && err.detail) || (err && err.message) || '' }
  );
}

function errorText(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  return `${err.message || ''}\n${err.detail || ''}`;
}

/** YouTube web 客户端返回页面重载风控提示（常见于失效缓存或 web 客户端拦截） */
function isReloadError(err) {
  return RELOAD_ERR_RE.test(errorText(err));
}

/** 是否值得切换其他 YouTube 客户端线路重试（格式缺失、解析/签名异常、403、页面重载风控等） */
function shouldFallbackClient(err) {
  if (!err) return false;
  if (err.code && CLIENT_FALLBACK_CODES.has(err.code)) return true;
  if (isReloadError(err)) return true;
  return CLIENT_FALLBACK_ERR_RE.test(errorText(err));
}

function reloadFailureError(err) {
  return Object.assign(new Error(RELOAD_ERROR_MESSAGE), {
    code: (err && err.code) || 'YTDLP_FAILED',
    detail: (err && err.detail) || (err && err.message) || ''
  });
}

function reloadFallbacks(hasCookies) {
  const list = [];
  if (hasCookies) {
    list.push({
      label: '默认线路（清缓存）',
      extractorArgs: '',
      useCookies: true,
      noCache: true,
      relaxedFormat: true,
      dropSort: false
    });
    list.push({
      label: 'tv_samsung/web_safari 兼容线路',
      extractorArgs: 'youtube:player_client=tv_samsung,tv,web_safari,mweb',
      useCookies: true,
      noCache: true,
      relaxedFormat: true,
      dropSort: false
    });
  }
  list.push({
    label: hasCookies ? '免 Cookie 默认线路' : '默认线路（清缓存）',
    extractorArgs: '',
    useCookies: false,
    noCache: true,
    relaxedFormat: true,
    dropSort: false
  });
  list.push({
    label: 'web_embedded/visionos 兼容线路',
    extractorArgs: 'youtube:player_client=web_embedded,visionos,tv_samsung,web',
    useCookies: false,
    noCache: true,
    relaxedFormat: true,
    dropSort: true
  });
  list.push({
    label: hasCookies ? '免 Cookie android_vr 线路' : 'android_vr/tv_simply 兼容线路',
    extractorArgs: 'youtube:player_client=android_vr,tv_simply,ios,web_safari',
    useCookies: false,
    noCache: true,
    relaxedFormat: true,
    dropSort: true,
    anyFormat: true
  });
  return list;
}

/**
 * 触发客户端受限 / 格式不可用时的多客户端回退梯队：
 * - 页面重载风控（The page needs to be reloaded）：清缓存并禁用缓存目录（noCache），先重试 yt-dlp 内置默认客户端（visionos/tv_samsung），再依次切换免 Cookie 与兼容客户端
 * - 常规格式/解析回退：优先保留 Cookie 切 tv_samsung/tv/web_safari → 免 Cookie 内置默认客户端（visionos/tv_samsung）→ visionos/web_embedded → 最宽松兜底格式
 */
function downloadFallbacks(hasCookies, err) {
  if (isReloadError(err)) return reloadFallbacks(hasCookies);
  const list = [];
  if (hasCookies) {
    list.push({
      label: 'tv_samsung/web_safari 兼容线路',
      extractorArgs: 'youtube:player_client=tv_samsung,tv,web_safari,mweb,web',
      useCookies: true,
      noCache: true,
      relaxedFormat: true,
      dropSort: false
    });
    list.push({
      label: '免 Cookie 默认线路',
      extractorArgs: '',
      useCookies: false,
      noCache: true,
      relaxedFormat: true,
      dropSort: false
    });
  } else {
    list.push({
      label: '默认线路（清缓存宽松格式）',
      extractorArgs: '',
      useCookies: false,
      noCache: true,
      relaxedFormat: true,
      dropSort: false
    });
  }
  list.push({
    label: 'web_embedded/visionos 兼容线路',
    extractorArgs: 'youtube:player_client=web_embedded,visionos,tv_samsung,web',
    useCookies: false,
    noCache: true,
    relaxedFormat: true,
    dropSort: true
  });
  list.push({
    label: '宽松格式兜底线路',
    extractorArgs: 'youtube:player_client=android_vr,tv_simply,web_safari,ios',
    useCookies: false,
    noCache: true,
    relaxedFormat: true,
    dropSort: true,
    anyFormat: true
  });
  return list;
}

/** 单视频解析（-J）用的客户端回退梯队 */
function resolveFallbacks(hasCookies, err) {
  if (isReloadError(err)) return reloadFallbacks(hasCookies);
  return downloadFallbacks(hasCookies, err);
}

function subtitleArgs(prefs) {
  const p = prefs || {};
  if (!p.subtitles || p.quality === 'audio') return [];
  const langs = cleanSubLangs(p.subLangs) || 'zh-Hans,zh-Hant,zh.*,en.*';
  const args = ['--write-subs', '--sub-langs', langs, '--sub-format', 'srt/vtt/best', '--convert-subs', 'srt'];
  if (p.autoSubs) args.push('--write-auto-subs');
  return args;
}

/** 文件名模板（不含扩展名前的部分由 yt-dlp 按 Windows 规则清理） */
function outputTemplate(prefs) {
  const p = prefs || {};
  const name = NAME_STYLES[p.nameStyle] || NAME_STYLES.title;
  const prefix = p.channelFolder ? '%(channel,uploader|未知频道).80B/' : '';
  return `${prefix}${name}.%(ext)s`;
}

// ---------------- 解析结果 ----------------

function ymd(value) {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(String(value || ''));
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

function httpsUrl(value) {
  const s = String(value || '');
  return /^https:\/\/[^\s"'<>]+$/i.test(s) ? s : '';
}

/** 封面：优先 thumbnail，其次列表里不超过 1280 宽的最大一张 */
function coverOf(info) {
  const direct = httpsUrl(info && info.thumbnail);
  if (direct) return direct;
  const list = (Array.isArray(info && info.thumbnails) ? info.thumbnails : [])
    .filter((t) => t && httpsUrl(t.url))
    .sort((a, b) => {
      const wa = Number(a.width) || 0;
      const wb = Number(b.width) || 0;
      return (wb <= 1280 ? wb : -wb) - (wa <= 1280 ? wa : -wa);
    });
  return list.length ? list[0].url : '';
}

function badgeOf(info) {
  const title = String((info && info.title) || '');
  if (/^\[(private|deleted) video\]$/i.test(title)) return { badge: /private/i.test(title) ? '私享' : '已删除', unavailable: true };
  const live = LIVE_BADGES[info && info.live_status];
  if (live) return { badge: live[0], unavailable: live[1] };
  const avail = AVAILABILITY_BADGES[info && info.availability];
  if (avail) return { badge: avail[0], unavailable: avail[1] };
  return { badge: '', unavailable: false };
}

function itemFrom(info, index) {
  const id = String(info.id || '');
  const { badge, unavailable } = badgeOf(info);
  return {
    id,
    index,
    url: `https://www.youtube.com/watch?v=${id}`,
    title: String(info.title || id).slice(0, 300),
    owner: String(info.channel || info.uploader || '').slice(0, 120),
    duration: Math.max(0, Number(info.duration) || 0),
    cover: coverOf(info),
    views: Math.max(0, Number(info.view_count) || 0),
    pubdate: ymd(info.upload_date),
    badge,
    unavailable,
    selected: !unavailable
  };
}

/**
 * 一个视频实际有的分辨率（去重、从高到低）。竖屏按短边算，和 yt-dlp 的 res 排序一致。
 * 列表用 --flat-playlist 读到的条目没有格式信息，要单独解析一次才知道。
 */
function videoHeights(info) {
  const heights = new Set();
  for (const f of (Array.isArray(info && info.formats) ? info.formats : [])) {
    if (!f || !f.vcodec || f.vcodec === 'none' || !f.height) continue;
    heights.add(Math.min(Number(f.height) || 0, Number(f.width) || Number(f.height) || 0));
  }
  return Array.from(heights).filter((h) => h > 0).sort((a, b) => b - a);
}

/** 单个视频（yt-dlp -J --no-playlist） */
function videoSource(info, target) {
  const t = target || {};
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const langs = new Set();
  for (const f of formats) {
    if (!f) continue;
    const audio = f.acodec && f.acodec !== 'none';
    if (audio && !(f.vcodec && f.vcodec !== 'none') && f.language) langs.add(String(f.language));
  }
  const item = itemFrom(info, 1);
  const live = info.live_status === 'is_live' || info.live_status === 'post_live' || t.variant === 'live';
  let note = '';
  if (info.live_status === 'is_live') note = '正在直播：直播结束、回放生成后再下载。';
  else if (info.live_status === 'is_upcoming') note = '直播或首映还没开始，开始并结束后再下载。';
  else if (info.live_status === 'post_live') note = '直播刚结束，回放还在处理，现在下载可能不完整。';
  return {
    key: `video:${item.id}`,
    kind: 'video',
    typeName: t.variant === 'short' ? 'Shorts' : live ? '直播' : '视频',
    id: item.id,
    title: item.title,
    owner: item.owner,
    channelUrl: httpsUrl(info.channel_url || info.uploader_url),
    cover: item.cover,
    url: httpsUrl(info.webpage_url) || item.url,
    duration: item.duration,
    pubdate: item.pubdate,
    stat: { view: Number(info.view_count) || 0, like: Number(info.like_count) || 0 },
    qualities: videoHeights(info),
    audioLangs: Array.from(langs).sort().map((code) => ({ code, name: langName(code) })),
    subtitles: Object.keys(info.subtitles || {}).filter((k) => k !== 'live_chat').map((code) => ({ code, name: langName(code) })),
    autoSubs: Object.keys(info.automatic_captions || {}).length > 0,
    list: t.list || '',
    note,
    items: [item]
  };
}

/** 播放列表 / 频道某一栏（yt-dlp -J --flat-playlist）。多取一条用来判断是否截断 */
function listSource(data, target, maxItems) {
  const t = target || {};
  const entries = (Array.isArray(data.entries) ? data.entries : []).filter((e) => e && VIDEO_ID.test(String(e.id || '')));
  const max = Math.max(1, Number(maxItems) || 200);
  const items = entries.slice(0, max).map((e, i) => itemFrom(e, i + 1));
  const isChannel = t.type === 'channel';
  const rawTitle = String(data.title || '');
  const channelName = String(data.channel || data.uploader || rawTitle.replace(/\s+-\s+(Videos|Shorts|Live|Streams)$/i, '') || t.base || '');
  const title = isChannel ? channelName : (rawTitle || t.id || '播放列表');
  return {
    key: t.key,
    kind: 'list',
    listType: isChannel ? 'channel' : 'playlist',
    typeName: isChannel ? `频道 · ${CHANNEL_TABS[t.tab] || '视频'}` : '播放列表',
    title: title.slice(0, 300),
    owner: isChannel ? '' : String(data.channel || data.uploader || '').slice(0, 120),
    folder: title.slice(0, 120),
    cover: coverOf(data),
    url: httpsUrl(data.webpage_url) || t.url || '',
    base: t.base || '',
    tab: t.tab || '',
    total: Math.max(Number(data.playlist_count) || 0, entries.length),
    truncated: entries.length > max,
    items
  };
}

module.exports = {
  VIDEO_ID,
  CHANNEL_TABS,
  HEIGHTS,
  QUALITY_OPTIONS,
  NAME_STYLES,
  langName,
  classify,
  parseInput,
  normalizeBrowseUrl,
  extractPageLinksFromHrefs,
  domLinkCollectorScript,
  webToolbarScript,
  webToolbarStatusScript,
  WEB_BAR_ID,
  videoTarget,
  playlistTarget,
  channelTarget,
  cleanLang,
  cleanSubLangs,
  cleanFormatId,
  audioSelectors,
  formatArgs,
  fallbackFormatArgs,
  audioTrackArgs,
  videoOnlyArgs,
  hasPlayableFormats,
  extractFormatHint,
  formatFailureMessage,
  RELOAD_ERROR_MESSAGE,
  isReloadError,
  shouldFallbackClient,
  reloadFailureError,
  forbiddenError,
  resolveFallbacks,
  downloadFallbacks,
  subtitleArgs,
  outputTemplate,
  ymd,
  coverOf,
  itemFrom,
  videoHeights,
  videoSource,
  listSource
};
