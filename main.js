/**
 * YouTube 下载：视频、Shorts、直播回放、播放列表、频道（视频 / Shorts / 直播回放）。
 *
 * 解析和下载都交给组件市场的 yt-dlp；YouTube 的播放器脚本由 QuickJS 运行，合并和转码用 FFmpeg。
 * 登录态可以用插件内登录、导入的 cookies.txt 或保持器里的账号，写成临时 cookies.txt 交给 yt-dlp，用完即删。
 * 会员专享、私享、年龄限制等内容按登录账号本身的权限获取；受 DRM 保护的内容不支持。
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('./kit/main/app');
const util = require('./kit/main/util');
const ytdlp = require('./kit/main/ytdlp');
const yt = require('./lib/youtube');
const { create, sanitizeItem, prefsWithQuality, historyKey, TOOL_NAMES } = require('./lib/download');

const { prefsFrom, createDownloader } = create(ytdlp);

const SETTINGS = {
  codec: 'avc',
  container: 'mp4',
  audioFormat: 'mp3',
  audioLang: '',
  subtitles: false,
  subLangs: 'zh-Hans,zh-Hant,en',
  autoSubs: false,
  saveCover: false,
  nameStyle: 'title',
  channelFolder: false,
  listSubdir: true,
  skipDownloaded: true,
  concurrency: 2,
  maxListItems: 200,
  rateLimit: '',
  proxy: '',
  watchClipboard: true,
  /** 是否逐个视频读取真实可用的分辨率（默认关闭，长列表比较慢） */
  parseQualities: false
};

const MAX_TARGETS = 20;
const PARSE_CONCURRENCY = 3;
const VIDEO_TIMEOUT = 90 * 1000;
const LIST_TIMEOUT = 240 * 1000;
const LOGIN_COOKIE = /(?:^|;\s*)(?:SAPISID|__Secure-3PAPISID|LOGIN_INFO)=/;

const state = {
  downloader: null,
  limiter: null,
  limiterSize: 0,
  heights: new Map(),
  scanGen: 0,
  webWin: null,
  webTimer: null,
  webExtracting: false
};

function getElectron() {
  try {
    return require('electron');
  } catch (e) {
    return null;
  }
}

function stopWebTimer() {
  if (state.webTimer) {
    clearTimeout(state.webTimer);
    state.webTimer = null;
  }
}

async function applyWebProxy(app, partition, elec) {
  if (!partition || !elec || !elec.session || typeof elec.session.fromPartition !== 'function') return;
  const raw = String((app && app.settings && app.settings.get('proxy')) || '').trim();
  const norm = raw ? ytdlp.normalizeProxy(raw) : '';
  const conf = norm
    ? {
        mode: 'fixed_servers',
        proxyRules: norm.replace(/^socks5h:/i, 'socks5:').replace(/^socks4a:/i, 'socks4:'),
        proxyBypassRules: '<local>'
      }
    : { mode: 'system' };
  try {
    await elec.session.fromPartition(partition).setProxy(conf);
  } catch (e) { /* 代理配置失败时不影响浏览窗口打开 */ }
}

async function setWebToolbarStatus(win, text, tone) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return;
  try {
    await win.webContents.executeJavaScript(yt.webToolbarStatusScript(text, tone), false);
  } catch (e) { /* 页面正在跳转 */ }
}

/** 从已打开的 YouTube 内置浏览窗口提取当前页全部去重 watch?v / shorts 链接并复制到剪贴板（#26） */
async function extractWebLinks(app, payload, deps) {
  const p = payload || {};
  const d = deps || {};
  const mode = p.mode === 'fill' ? 'fill' : 'copy';
  const win = d.win || state.webWin;
  const elec = d.electron || getElectron();
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) {
    return { open: false, count: 0, links: [], items: [], text: '', copied: false, mode };
  }
  if (state.webExtracting) {
    return { open: true, busy: true, count: 0, links: [], items: [], text: '', copied: false, mode };
  }
  state.webExtracting = true;
  try {
    const raw = await win.webContents.executeJavaScript(yt.domLinkCollectorScript(), false);
    const pageUrl = String((raw && raw.pageUrl) || '');
    const pageTitle = String((raw && raw.pageTitle) || '');
    const hrefs = Array.isArray(raw && raw.hrefs) ? raw.hrefs : [];
    const extracted = yt.extractPageLinksFromHrefs(hrefs, pageUrl);
    let copied = false;
    if (extracted.count > 0 && elec && elec.clipboard && typeof elec.clipboard.writeText === 'function') {
      try {
        await elec.clipboard.writeText(extracted.text);
        copied = true;
      } catch (e) { /* ignore clipboard write error */ }
    }
    if (extracted.count > 0) {
      const tip = mode === 'fill'
        ? `✅ 已复制并填入 ${extracted.count} 条链接`
        : `✅ 已复制 ${extracted.count} 条链接到剪贴板`;
      await setWebToolbarStatus(win, tip, 'ok');
    } else {
      await setWebToolbarStatus(win, '当前页未找到视频链接，可先下滑加载再点提取', 'warn');
    }
    const result = {
      open: true,
      mode,
      count: extracted.count,
      links: extracted.links,
      items: extracted.items,
      text: extracted.text,
      copied,
      pageUrl,
      pageTitle
    };
    if (app && typeof app.emit === 'function') app.emit('web-links-extracted', result);
    if (mode === 'fill' && extracted.count > 0 && app && app.win && (!app.win.isDestroyed || !app.win.isDestroyed())) {
      try {
        if (typeof app.win.isMinimized === 'function' && app.win.isMinimized()) app.win.restore();
        if (typeof app.win.show === 'function') app.win.show();
        if (typeof app.win.focus === 'function') app.win.focus();
      } catch (e) { /* ignore */ }
    }
    return result;
  } catch (err) {
    await setWebToolbarStatus(win, '提取失败，请等页面加载完成后重试', 'warn');
    throw util.userError(`提取 YouTube 浏览页视频链接失败：${(err && err.message) || err}`);
  } finally {
    state.webExtracting = false;
  }
}

/** 打开插件内置 YouTube 浏览窗口（共享插件登录态与代理，内置悬浮批量提取链接工具条，#26） */
async function openWeb(app, payload, deps) {
  const elec = (deps && deps.electron) || getElectron();
  if (!elec || typeof elec.BrowserWindow !== 'function') {
    throw util.userError('当前运行环境不支持打开内置浏览器窗口');
  }
  const rawUrl = String((payload && payload.url) || '').trim();
  const url = yt.normalizeBrowseUrl(rawUrl);
  const partition = (app && app.ctx && app.ctx.partition) || undefined;
  await applyWebProxy(app, partition, elec);

  const win0 = state.webWin;
  if (win0 && (!win0.isDestroyed || !win0.isDestroyed())) {
    if (rawUrl) {
      Promise.resolve().then(() => win0.loadURL(url, { userAgent: (app && app.UA && app.UA.desktop) || undefined })).catch(() => {});
    }
    if (typeof win0.show === 'function') win0.show();
    if (typeof win0.focus === 'function') win0.focus();
    return { opened: true, reused: true, url };
  }

  const win = new elec.BrowserWindow({
    width: 1200,
    height: 820,
    title: 'YouTube 内置浏览器（搜索/频道/播放列表页支持一键批量提取视频链接）',
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  state.webWin = win;
  const wc = win.webContents;

  const tick = async () => {
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed()) || state.webWin !== win) return;
    let r = null;
    try {
      r = await wc.executeJavaScript(yt.webToolbarScript(), false);
    } catch (e) { /* 页面正在跳转 */ }
    if (!r || (typeof win.isDestroyed === 'function' && win.isDestroyed()) || state.webWin !== win) return;
    if (r.action && r.action.mode) {
      await extractWebLinks(app, { mode: r.action.mode }, { win, electron: elec }).catch(() => {});
    }
  };
  const loop = async () => {
    state.webTimer = null;
    await tick();
    if (state.webWin === win && (!win.isDestroyed || !win.isDestroyed())) {
      state.webTimer = setTimeout(loop, 450);
    }
  };
  if (wc && typeof wc.on === 'function') {
    for (const ev of ['dom-ready', 'did-navigate-in-page']) {
      wc.on(ev, () => { tick(); });
    }
  }
  if (typeof win.on === 'function') {
    win.on('closed', () => {
      stopWebTimer();
      if (state.webWin === win) state.webWin = null;
      if (app && typeof app.emit === 'function') app.emit('web-closed', {});
    });
  }
  Promise.resolve()
    .then(() => win.loadURL(url, (app && app.UA && app.UA.desktop) ? { userAgent: app.UA.desktop } : undefined))
    .catch(() => {});
  stopWebTimer();
  state.webTimer = setTimeout(loop, 450);
  return { opened: true, reused: false, url };
}

/** 仅供自动化测试：用系统临时目录里的 Node 脚本代替 yt-dlp */
function testRunner() {
  const raw = String(process.env.ZCODE_YOUTUBE_FAKE_YTDLP || '').trim();
  if (!raw || !/\.js$/i.test(raw)) return null;
  const full = path.resolve(raw);
  const tmp = path.resolve(os.tmpdir()) + path.sep;
  if (!full.toLowerCase().startsWith(tmp.toLowerCase()) || !fs.existsSync(full)) return null;
  return { exe: process.execPath, prefix: [full], env: { ELECTRON_RUN_AS_NODE: '1' }, fake: true };
}

function runner(app) {
  return testRunner() || { exe: app.tools.resolve('yt-dlp'), prefix: [], env: {}, fake: false };
}

function clamp(value, min, max, fallback) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function limit(app, fn) {
  const n = clamp(app.settings.get('concurrency'), 1, 5, 2);
  if (!state.limiter || n !== state.limiterSize) {
    state.limiter = util.createLimiter(n);
    state.limiterSize = n;
  }
  return state.limiter(fn);
}

/** 历史 key 用：每个视频按自己选的画质走视频或音频记录 */
function itemMode(item) {
  return item && item.quality === 'audio' ? 'audio' : 'video';
}

/** 历史里已下载、且文件还在的条目：key → 路径 */
function downloadedMap(app) {
  const map = new Map();
  for (const entry of app.history.list({ limit: 1000 })) {
    if (!entry.key || !entry.path || map.has(entry.key)) continue;
    if (fs.existsSync(entry.path)) map.set(entry.key, entry.path);
  }
  return map;
}

function markDownloaded(app, sources) {
  const done = downloadedMap(app);
  for (const source of sources) {
    for (const item of source.items) {
      if (done.has(historyKey(item, itemMode(item)))) item.downloaded = true;
    }
  }
}

/** 解析用的公共参数；代理格式不对时直接报错，不悄悄改成直连 */
function checkedPrefs(app) {
  const settings = app.settings.all();
  const prefs = prefsFrom(settings);
  if (String(settings.proxy || '').trim() && !prefs.proxy) {
    throw util.userError('代理地址格式不对，请在设置里改成类似 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080 的写法');
  }
  if (String(settings.rateLimit || '').trim() && !prefs.rateLimit) {
    throw util.userError('限速格式不对，请在设置里改成类似 800K、2M 的写法，或者留空不限速');
  }
  return { settings, prefs };
}

/** 清理 yt-dlp 缓存目录（避免失效的 visitor_data / 播放器缓存持续触发页面重载风控） */
function clearYtdlpCache(app) {
  if (!app || !app.dataDir) return false;
  const dir = path.join(app.dataDir, 'yt-dlp-cache');
  try {
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    console.info(`[youtube] 已清理 yt-dlp 缓存目录：${dir}`);
    return true;
  } catch (e) {
    console.warn(`[youtube] 清理 yt-dlp 缓存目录失败：${e && e.message}`);
    return false;
  }
}

async function resolveTarget(app, r, target, opts) {
  const cookie = await app.cookieFile();
  try {
    const quickjs = app.tools.resolve('quickjs') || '';
    const makeBase = (useCookies, extractorArgs, noCache) => {
      const args = ytdlp.baseArgs({
        jsRuntime: quickjs ? { name: 'quickjs', path: quickjs } : null,
        cookieFile: useCookies && cookie ? cookie.file : '',
        proxy: opts.prefs.proxy,
        cacheDir: noCache ? '' : path.join(app.dataDir, 'yt-dlp-cache')
      });
      return extractorArgs ? args.concat(['--extractor-args', extractorArgs]) : args;
    };
    const run = { exe: r.exe, prefix: r.prefix, env: r.env };
    if (target.type === 'video') {
      const fetchJson = async (useCookies, extractorArgs, noCache) => {
        const { data, out } = await ytdlp.runJson(Object.assign({}, run, {
          args: makeBase(useCookies, extractorArgs, noCache).concat(['-J', '--ignore-no-formats-error', '--no-playlist', '--', target.url]),
          timeout: VIDEO_TIMEOUT
        }));
        if (!yt.hasPlayableFormats(data)) {
          const hint = yt.extractFormatHint(out);
          const errList = (out && Array.isArray(out.errors) && out.errors.length) ? out.errors : [];
          if (errList.length) {
            const classified = ytdlp.classifyError(errList.map((m) => `ERROR: ${m}`).join('\n'));
            if (['YTDLP_AGE', 'YTDLP_MEMBERS', 'YTDLP_PRIVATE', 'YTDLP_LOGIN', 'YTDLP_GEO', 'YTDLP_BLOCKED', 'YTDLP_DRM'].includes(classified.code)) {
              throw Object.assign(new Error(classified.message), { code: classified.code, detail: classified.detail || '', formatHint: hint });
            }
          } else if (out && Array.isArray(out.warnings) && out.warnings.length && !(hint && hint.outdatedYtdlp && hint.kind !== 'outdated_version')) {
            const classified = ytdlp.classifyError(out.warnings.map((m) => `WARNING: ${m}`).join('\n'));
            if (['YTDLP_AGE', 'YTDLP_MEMBERS', 'YTDLP_PRIVATE', 'YTDLP_LOGIN', 'YTDLP_GEO', 'YTDLP_BLOCKED', 'YTDLP_DRM'].includes(classified.code)) {
              throw Object.assign(new Error(classified.message), { code: classified.code, detail: classified.detail || (hint && hint.detail) || '', formatHint: hint });
            }
          }
          const detail = (out && out.errors && out.errors.length ? out.errors.join('\n') : '')
            || (hint && hint.detail)
            || 'No playable video/audio formats in player response';
          throw Object.assign(new Error((hint && hint.detail) ? `没有符合所选画质的格式（${hint.detail}）` : '没有符合所选画质的格式，换个画质再试'), {
            code: 'YTDLP_FORMAT',
            detail,
            formatHint: hint
          });
        }
        return { data, out };
      };
      try {
        const { data } = await fetchJson(true, '', false);
        return yt.videoSource(data, target);
      } catch (err) {
        if (!yt.shouldFallbackClient(err)) throw err;
        let cacheCleared = false;
        if (yt.isReloadError(err) || err.code === 'YTDLP_FORMAT') {
          clearYtdlpCache(app);
          cacheCleared = true;
        }
        let authErr = null;
        let formatHint = (err && err.formatHint) || yt.extractFormatHint({ errors: [err && err.detail] });
        let anonLoginErr = null;
        let cookieLoginErr = (cookie && err && err.code === 'YTDLP_LOGIN') ? err : null;
        let lastErr = err;
        let allReload = yt.isReloadError(err);
        for (const fb of yt.resolveFallbacks(Boolean(cookie), err)) {
          try {
            const { data } = await fetchJson(fb.useCookies, fb.extractorArgs, !!fb.noCache);
            return yt.videoSource(data, target);
          } catch (fbErr) {
            if (!fbErr) continue;
            const fbHint = fbErr.formatHint || yt.extractFormatHint({ errors: [fbErr.detail] });
            if (fbHint) {
              if (!formatHint || (fbHint.outdatedYtdlp && !formatHint.outdatedYtdlp)) {
                formatHint = Object.assign({}, fbHint, (formatHint && formatHint.oldYtdlp) ? { oldYtdlp: true } : {});
              } else if (fbHint.oldYtdlp && !formatHint.oldYtdlp) {
                formatHint = Object.assign({}, formatHint, { oldYtdlp: true });
              }
            }
            if (yt.isReloadError(fbErr)) {
              if (!cacheCleared) {
                clearYtdlpCache(app);
                cacheCleared = true;
              }
              lastErr = fbErr;
              continue;
            }
            allReload = false;
            if (['YTDLP_AGE', 'YTDLP_MEMBERS', 'YTDLP_PRIVATE'].includes(fbErr.code)) {
              authErr = authErr || fbErr;
              continue;
            }
            if (fbErr.code === 'YTDLP_LOGIN') {
              if (fb.useCookies && cookie) cookieLoginErr = cookieLoginErr || fbErr;
              else anonLoginErr = anonLoginErr || fbErr;
              lastErr = fbErr;
              continue;
            }
            if (yt.shouldFallbackClient(fbErr)) {
              lastErr = fbErr;
              continue;
            }
            throw fbErr;
          }
        }
        if (authErr) throw authErr;
        if (allReload || yt.isReloadError(lastErr)) throw yt.reloadFailureError(lastErr);
        if (yt.isReloadError(err)) throw lastErr.code === 'YTDLP_LOGIN' ? lastErr : yt.reloadFailureError(err);
        const detail = (formatHint && formatHint.detail) || lastErr.detail || err.detail || '';
        if (formatHint && formatHint.outdatedYtdlp && (err.code === 'YTDLP_FORMAT' || lastErr.code === 'YTDLP_FORMAT' || lastErr.code === 'YTDLP_LOGIN')) {
          throw Object.assign(
            new Error(yt.formatFailureMessage({ context: 'resolve', hint: formatHint, hasCookie: Boolean(cookie), anonBotWall: Boolean(anonLoginErr) })),
            { code: 'YTDLP_FORMAT', detail }
          );
        }
        if (cookie && anonLoginErr && !cookieLoginErr && err.code === 'YTDLP_FORMAT') {
          throw Object.assign(
            new Error(yt.formatFailureMessage({ context: 'resolve', hint: formatHint, hasCookie: true, anonBotWall: true })),
            { code: 'YTDLP_FORMAT', detail }
          );
        }
        if (lastErr && lastErr.code === 'YTDLP_FORMAT') {
          throw Object.assign(
            new Error(yt.formatFailureMessage({ context: 'resolve', hint: formatHint, hasCookie: Boolean(cookie), anonBotWall: Boolean(anonLoginErr) })),
            { code: 'YTDLP_FORMAT', detail }
          );
        }
        if (lastErr && lastErr.code === 'YTDLP_FORBIDDEN') {
          throw yt.forbiddenError(lastErr, Boolean(cookie));
        }
        if (lastErr && lastErr.code === 'YTDLP_LOGIN' && formatHint && (formatHint.kind === 'bot_wall' || formatHint.oldYtdlp)) {
          throw Object.assign(
            new Error(yt.formatFailureMessage({ context: 'resolve', hint: formatHint, hasCookie: Boolean(cookie), anonBotWall: Boolean(anonLoginErr) })),
            { code: 'YTDLP_LOGIN', detail: detail || lastErr.detail || '' }
          );
        }
        throw lastErr;
      }
    }
    const fetchList = (useCookies, extractorArgs, noCache) => ytdlp.runJson(Object.assign({}, run, {
      args: makeBase(useCookies, extractorArgs, noCache).concat(['-J', '--flat-playlist', '--playlist-end', String(opts.maxItems + 1), '--', target.url]),
      timeout: LIST_TIMEOUT
    }));
    try {
      const { data } = await fetchList(true, '', false);
      return yt.listSource(data, target, opts.maxItems);
    } catch (err) {
      if (!yt.isReloadError(err) && !yt.shouldFallbackClient(err)) throw err;
      clearYtdlpCache(app);
      const listFallbacks = cookie
        ? [
            { useCookies: true, extractorArgs: '', noCache: true },
            { useCookies: false, extractorArgs: '', noCache: true },
            { useCookies: true, extractorArgs: 'youtube:player_client=web_embedded,tv,web_safari', noCache: true },
            { useCookies: false, extractorArgs: 'youtube:player_client=web_embedded,tv,web_safari', noCache: true }
          ]
        : [
            { useCookies: false, extractorArgs: '', noCache: true },
            { useCookies: false, extractorArgs: 'youtube:player_client=web_embedded,tv,web_safari', noCache: true }
          ];
      let lastErr = err;
      for (const fb of listFallbacks) {
        try {
          const { data } = await fetchList(fb.useCookies, fb.extractorArgs, fb.noCache);
          return yt.listSource(data, target, opts.maxItems);
        } catch (fbErr) {
          if (!fbErr) continue;
          if (yt.isReloadError(fbErr) || fbErr.code === 'YTDLP_LOGIN' || yt.shouldFallbackClient(fbErr)) {
            lastErr = fbErr;
            continue;
          }
          throw fbErr;
        }
      }
      if (yt.isReloadError(lastErr)) throw yt.reloadFailureError(lastErr);
      if (lastErr && lastErr.code === 'YTDLP_FORBIDDEN') throw yt.forbiddenError(lastErr, Boolean(cookie));
      if (yt.isReloadError(err)) throw lastErr.code === 'YTDLP_LOGIN' ? lastErr : yt.reloadFailureError(err);
      throw lastErr;
    }
  } finally {
    if (cookie) cookie.remove();
  }
}

/** 把已经读到过的档位补到列表条目上，重新解析同一个列表时不用再读一遍 */
function attachHeights(sources) {
  for (const source of sources) {
    if (source.kind !== 'list') continue;
    for (const item of source.items) {
      const heights = state.heights.get(item.id);
      if (heights) item.qualities = heights;
    }
  }
}

/**
 * 列表用 --flat-playlist 只能拿到标题、时长这类信息，没有分辨率。
 * 开启「解析视频清晰度」后，逐个视频读一次格式，读完一个就推给页面，画质下拉里实时补上真实档位。
 */
function scanHeights(app, ids) {
  if (!Array.isArray(ids) || !ids.length) return;
  const r = runner(app);
  if (!r.fake) {
    try {
      app.requireTools(['yt-dlp', 'quickjs']);
    } catch (err) {
      return;
    }
  }
  const gen = ++state.scanGen;
  const { prefs } = checkedPrefs(app);
  let done = 0;
  let cacheCleared = false;
  const pool = util.createLimiter(PARSE_CONCURRENCY);
  console.info(`[youtube] 读取 ${ids.length} 个视频的分辨率`);
  return Promise.all(ids.map((id) => pool(async () => {
    if (gen !== state.scanGen) return;
    let cookie = null;
    try {
      cookie = await app.cookieFile();
      const quickjs = app.tools.resolve('quickjs') || '';
      const fetchScan = async (useCookies, extractorArgs, noCache) => {
        const base = ytdlp.baseArgs({
          jsRuntime: quickjs ? { name: 'quickjs', path: quickjs } : null,
          cookieFile: useCookies && cookie ? cookie.file : '',
          proxy: prefs.proxy,
          cacheDir: noCache ? '' : path.join(app.dataDir, 'yt-dlp-cache')
        });
        const extra = extractorArgs ? ['--extractor-args', extractorArgs] : [];
        const { data } = await ytdlp.runJson(Object.assign({ exe: r.exe, prefix: r.prefix, env: r.env }, {
          args: base.concat(extra, ['-J', '--ignore-no-formats-error', '--no-playlist', '--', `https://www.youtube.com/watch?v=${id}`]),
          timeout: VIDEO_TIMEOUT
        }));
        if (!yt.hasPlayableFormats(data)) {
          throw Object.assign(new Error('no playable formats'), { code: 'YTDLP_FORMAT' });
        }
        return { data };
      };
      let data;
      try {
        ({ data } = await fetchScan(true, '', false));
      } catch (err) {
        if (!yt.shouldFallbackClient(err)) throw err;
        if (yt.isReloadError(err) && !cacheCleared) {
          clearYtdlpCache(app);
          cacheCleared = true;
        }
        let recovered = null;
        for (const fb of yt.resolveFallbacks(Boolean(cookie), err)) {
          if (gen !== state.scanGen) break;
          try {
            ({ data: recovered } = await fetchScan(fb.useCookies, fb.extractorArgs, !!fb.noCache));
            break;
          } catch (fbErr) {
            if (!fbErr || (!yt.shouldFallbackClient(fbErr) && fbErr.code !== 'YTDLP_LOGIN')) throw fbErr;
            if (yt.isReloadError(fbErr) && !cacheCleared) {
              clearYtdlpCache(app);
              cacheCleared = true;
            }
          }
        }
        if (!recovered) throw err;
        data = recovered;
      }
      if (gen === state.scanGen) state.heights.set(id, yt.videoHeights(data));
    } catch (err) {
      // 读不到就记成空，不反复重试；下载时 yt-dlp 还会自己解析一次
      if (gen === state.scanGen) state.heights.set(id, []);
    } finally {
      if (cookie) cookie.remove();
      done += 1;
      if (gen === state.scanGen) app.emit('qualities', { id, heights: state.heights.get(id) || [] });
      app.emit('qualities-progress', { loaded: done, total: ids.length });
    }
  }))).catch((err) => {
    console.warn(`[youtube] 读取分辨率失败：${err && err.message}`);
  }).then(() => {
    if (gen === state.scanGen) app.emit('qualities-done', { total: ids.length });
  });
}

/** 列表条目里还没读过档位的视频 id（去重） */
function pendingHeights(items) {
  const ids = [];
  const seen = new Set();
  for (const it of items) {
    if (!it || it.unavailable || !it.id || seen.has(it.id) || state.heights.has(it.id)) continue;
    if (!yt.VIDEO_ID.test(it.id)) continue;
    seen.add(it.id);
    ids.push(it.id);
  }
  return ids;
}

function listItems(sources) {
  const out = [];
  for (const source of sources) {
    if (source.kind !== 'list') continue;
    for (const item of source.items) out.push(item);
  }
  return out;
}

/** 开启「解析视频清晰度」后，给页面上已有的结果补读档位 */
function scanItems(app, items) {
  scanHeights(app, pendingHeights(Array.isArray(items) ? items : []));
}

async function parse(app, payload) {
  const input = String((payload && payload.text) || '').slice(0, 20000);
  const { targets, unknown } = yt.parseInput(input);
  if (!targets.length) {
    throw util.userError(unknown.length
      ? '没有识别到 YouTube 链接。支持视频、Shorts、直播回放、播放列表和频道链接，也可以直接粘贴视频 id 或 @频道名。'
      : '请先粘贴 YouTube 链接、视频 id 或 @频道名');
  }
  const r = runner(app);
  if (!r.fake) app.requireTools(['yt-dlp', 'quickjs']);
  const { prefs } = checkedPrefs(app);
  const maxItems = clamp(app.settings.get('maxListItems'), 20, 2000, 200);
  const picked = targets.slice(0, MAX_TARGETS);
  const results = new Array(picked.length);
  const pool = util.createLimiter(PARSE_CONCURRENCY);
  let finished = 0;
  await Promise.all(picked.map((target, i) => pool(async () => {
    try {
      results[i] = { source: await resolveTarget(app, r, target, { prefs, maxItems }) };
    } catch (err) {
      if (err && err.code !== 'INVALID') {
        const detail = String((err && err.detail) || '').replace(/\s+/g, ' ').trim().slice(0, 240);
        console.warn(`[youtube] 解析失败 ${target.input}：${err && err.message}${detail ? ` | ${detail}` : ''}`);
      }
      results[i] = { error: { input: target.input, message: (err && err.message) || String(err), code: (err && err.code) || '' } };
    }
    finished += 1;
    app.emit('parse-progress', { loaded: finished, total: picked.length });
  })));
  const sources = results.filter((x) => x.source).map((x) => x.source);
  const errors = unknown.slice(0, 20).map((u) => ({ input: u, message: '不是 YouTube 链接' }))
    .concat(results.filter((x) => x.error).map((x) => x.error));
  if (targets.length > MAX_TARGETS) {
    errors.push({ input: '', message: `一次最多解析 ${MAX_TARGETS} 个链接，其余 ${targets.length - MAX_TARGETS} 个请分批粘贴` });
  }
  markDownloaded(app, sources);
  attachHeights(sources);
  if (app.settings.get('parseQualities')) scanItems(app, listItems(sources));
  return { sources, errors };
}

function startDownloads(app, payload) {
  const p = payload || {};
  const raw = Array.isArray(p.items) ? p.items.slice(0, 2000) : [];
  const items = raw.map(sanitizeItem).filter(Boolean);
  if (!items.length) throw util.userError('请先勾选要下载的视频');
  if (!runner(app).fake) {
    if (typeof app.installTool === 'function') app.requireTools(['yt-dlp', 'quickjs']);
    else app.requireTools(TOOL_NAMES);
  }
  const { settings, prefs } = checkedPrefs(app);
  const requested = typeof p.folder === 'string' ? p.folder.slice(0, 120) : '';
  const folder = settings.listSubdir ? requested : '';
  const force = p.force === true;
  const done = force || !settings.skipDownloaded ? new Map() : downloadedMap(app);
  const skipped = [];
  let started = 0;
  for (const item of items) {
    // 每个视频可以单独选画质；没选时用最高档位（由 yt-dlp 自己挑最好的）
    const itemPrefs = prefsWithQuality(prefs, item.quality || 'best');
    const key = historyKey(item, itemPrefs.mode);
    if (done.has(key)) {
      skipped.push({ item, title: item.title, path: done.get(key) });
      continue;
    }
    app.jobs.start({
      title: item.title,
      kind: itemPrefs.mode,
      source: 'youtube',
      cover: item.cover,
      meta: { key, url: item.url },
      retry: { name: 'download', payload: { items: [item], folder: requested, force: true } }
    }, (job) => limit(app, () => state.downloader.runItem(job, item, { prefs: itemPrefs, folder })));
    started++;
  }
  return { started, skipped };
}

async function whoami(app) {
  const source = String(app.settings.get('accountSource') || 'none');
  if (source === 'none') return { source, loggedIn: false, name: '' };
  if (source === 'plugin') return Object.assign({ source }, await app.pluginLoginState());
  let header = '';
  try {
    header = await app.accounts.accountCookieHeader(source);
  } catch (e) {
    header = '';
  }
  return { source, loggedIn: LOGIN_COOKIE.test(header || ''), name: '' };
}

const exported = createApp({
  title: 'YouTube 下载',
  hosts: ['youtube.com'],
  tools: TOOL_NAMES,
  historyMax: 1000,
  settings: SETTINGS,
  login: {
    url: 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F',
    cookieUrl: 'https://www.youtube.com/',
    doneMatch: '^https://www\\.youtube\\.com/?(\\?[^#]*)?(#.*)?$',
    // Google 会拦截含 Electron 标识或 Chromium Sec-CH-UA 客户端提示的嵌入式登录窗（「此浏览器或应用可能不安全」）；
    // 改用标准 Firefox 桌面 UA 并清除 Sec-CH-UA 头，可正常通过 Google 网页登录流程（反馈 #277）
    userAgent: process.platform === 'darwin'
      ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:136.0) Gecko/20100101 Firefox/136.0'
      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0',
    stripClientHints: true,
    importCookies: true,
    width: 1000,
    height: 760,
    check(app, cookie) {
      return { loggedIn: LOGIN_COOKIE.test(cookie), name: '' };
    }
  },
  setup(app) {
    state.downloader = createDownloader({ app, runner: () => runner(app) });

    app.handle('whoami', () => whoami(app));
    app.handle('parse', (p) => parse(app, p));
    app.handle('scan', (p) => {
      if (!app.settings.get('parseQualities')) return { scanned: 0 };
      const ids = pendingHeights(Array.isArray(p && p.items) ? p.items : []);
      scanHeights(app, ids);
      return { scanned: ids.length };
    });
    app.handle('download', (p) => startDownloads(app, p));
    app.handle('downloaded', (p) => {
      const list = Array.isArray(p && p.items) ? p.items.slice(0, 2000) : [];
      const done = downloadedMap(app);
      return list
        .map(sanitizeItem)
        // 每个视频按自己选的画质判断：选了仅音频的看音频记录，其余看视频记录
        .filter((it) => it && done.has(historyKey(it, itemMode(it))))
        .map((it) => it.id);
    });
    app.handle('validate', (p) => {
      const o = p || {};
      return {
        proxy: !String(o.proxy || '').trim() || ytdlp.normalizeProxy(o.proxy) !== null,
        rateLimit: !String(o.rateLimit || '').trim() || !!ytdlp.normalizeRate(o.rateLimit)
      };
    });
    app.handle('web.open', (p) => openWeb(app, p));
    app.handle('web.status', () => ({ open: !!(state.webWin && (!state.webWin.isDestroyed || !state.webWin.isDestroyed())) }));
    app.handle('web.extract', (p) => extractWebLinks(app, p));
  },
  teardown() {
    stopWebTimer();
    if (state.webWin) {
      try {
        if (!state.webWin.isDestroyed()) state.webWin.destroy();
      } catch (e) { /* ignore */ }
      state.webWin = null;
    }
    state.scanGen += 1;
    state.heights.clear();
    state.downloader = null;
    state.limiter = null;
    state.limiterSize = 0;
  }
});

exported._test = { clearYtdlpCache, resolveTarget, scanHeights, openWeb, extractWebLinks, state };
module.exports = exported;
