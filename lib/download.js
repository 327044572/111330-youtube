/**
 * YouTube：单个视频的下载任务。yt-dlp 负责解析、下载和合并，这里管参数、进度、登录态和收尾。
 *
 * yt-dlp 只在保存目录下的 .ytdl-temp/<断点键> 里工作（work 放中间文件，out 放成品），完成后由这里把成品和
 * 字幕、封面移到保存目录，重名时加序号。否则 yt-dlp 见到同名文件会当成已下载而直接跳过，同名的不同视频
 * 和「仍然重新下载」都会被惄悄丢掉。取消或成功时清理临时目录；异常失败且存在 .part 等断点文件时保留缓存供重试续传。
 *
 * 底座的 yt-dlp 运行器由 main.js 传进来（create(ytdlp)）：打包后底座在插件自己的 kit 目录里。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const yt = require('./youtube');
const ffmpegHelper = require('./ffmpeg');

const TEMP_DIR = '.ytdl-temp';
const TOOL_NAMES = ['yt-dlp', 'quickjs', 'ffmpeg'];
const SIDE_EXT = new Set(['.srt', '.vtt', '.ass', '.jpg', '.jpeg', '.png', '.webp']);
const RESUMABLE_RE = /(\.(part|ytdl|temp|aria2)(?:$|[-.])|\.f\d+\.(?:mp4|m4a|webm|mkv|ts|aac|opus)$)/i;

/** 同一个视频和同一套格式配置使用稳定目录名，重试时可复用 .part 等断点缓存 */
function resumeKey(item, prefs) {
  const id = String((item && item.id) || 'unknown').replace(/[^\w-]/g, '_');
  const p = prefs || {};
  const sig = [
    p.mode || 'video',
    p.quality || 'best',
    p.codec || 'avc',
    p.container || 'mp4',
    p.audioFormat || 'mp3',
    p.audioLang || ''
  ].join('|');
  const digest = crypto.createHash('sha1').update(sig).digest('hex').slice(0, 8);
  return `resume-${id}-${digest}`;
}

/** 检测临时目录中是否存在非空的断点续传缓存文件 */
function hasResumableFiles(dir, depth = 0) {
  if (!dir || depth > 3) return false;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return false;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (hasResumableFiles(full, depth + 1)) return true;
    } else if (ent.isFile() && RESUMABLE_RE.test(ent.name)) {
      try {
        if (fs.statSync(full).size > 0) return true;
      } catch (e) { /* ignore */ }
    }
  }
  return false;
}

/** 页面传来的画质：空表示跟随设置；只接受最高 / 仅音频 / 标准分辨率 */
function sanitizeQuality(value) {
  const q = String(value || '').trim();
  if (q === 'best' || q === 'audio') return q;
  const n = Number(q);
  return Number.isFinite(n) && yt.HEIGHTS.includes(n) ? String(n) : '';
}

/** 页面传来的条目只保留需要的字段，链接按 id 重新生成 */
function sanitizeItem(raw) {
  const r = raw && typeof raw === 'object' ? raw : null;
  if (!r) return null;
  const id = String(r.id || '');
  if (!yt.VIDEO_ID.test(id)) return null;
  const cover = String(r.cover || '');
  return {
    id,
    url: `https://www.youtube.com/watch?v=${id}`,
    title: String(r.title || id).slice(0, 300),
    owner: String(r.owner || '').slice(0, 120),
    cover: /^https:\/\/[^\s"'<>]+$/i.test(cover) ? cover : '',
    duration: Math.max(0, Number(r.duration) || 0),
    pubdate: /^\d{4}-\d{2}-\d{2}$/.test(String(r.pubdate || '')) ? String(r.pubdate) : '',
    quality: sanitizeQuality(r.quality)
  };
}

/** 单个视频单独选的画质；没选（空）时用设置里的默认画质，其余参数不变 */
function prefsWithQuality(prefs, quality) {
  const q = sanitizeQuality(quality);
  if (!q || q === prefs.quality) return prefs;
  return Object.assign({}, prefs, { quality: q, mode: q === 'audio' ? 'audio' : 'video' });
}

function historyKey(item, mode) {
  return `youtube:${item.id}:${mode === 'audio' ? 'audio' : 'video'}`;
}

/** 成品旁边同名的字幕和封面 */
function sideFiles(main) {
  const dir = path.dirname(main);
  const name = path.basename(main);
  const base = path.basename(main, path.extname(main));
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return [];
  }
  return names
    .filter((n) => n !== name && n.startsWith(`${base}.`) && SIDE_EXT.has(path.extname(n).toLowerCase()))
    .map((n) => path.join(dir, n));
}

function fileSize(p) {
  try {
    return fs.statSync(p).size;
  } catch (e) {
    return 0;
  }
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) { /* 被占用时留给下次 */ }
}

/** 文件已存在时在扩展名前加序号：a.mp4 → a (2).mp4 */
function uniquePath(p) {
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(p);
  const stem = p.slice(0, p.length - ext.length);
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return `${stem} (${Date.now()})${ext}`;
}

function moveFile(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (e) {
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    fs.rmSync(src, { force: true });
  }
}

/**
 * 把暂存目录里的成品和同名的字幕、封面移到保存目录（保留按频道建的子文件夹）。
 * 重名时加序号，不覆盖已有文件；yt-dlp 自己遇到同名文件会当作已下载而跳过，所以先下到空目录。
 * @returns {string[]} 移动后的路径，第一个是成品
 */
function placeFiles(stageDir, homeDir, main) {
  const rel = path.relative(stageDir, main);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`yt-dlp 输出的文件不在临时目录里：${main}`);
  const sides = sideFiles(main);
  const target = uniquePath(path.join(homeDir, rel));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  moveFile(main, target);
  const oldStem = path.basename(main, path.extname(main));
  const newStem = path.basename(target, path.extname(target));
  const moved = [target];
  for (const side of sides) {
    const dest = uniquePath(path.join(path.dirname(target), newStem + path.basename(side).slice(oldStem.length)));
    try {
      moveFile(side, dest);
      moved.push(dest);
    } catch (e) { /* 附属文件移不过去不影响成品 */ }
  }
  return moved;
}

/**
 * @param {object} ytdlp 底座的 yt-dlp 运行器（kit/main/ytdlp）
 */
function create(ytdlp) {
  function prefsFrom(settings) {
    const s = settings || {};
    // 「默认画质」设置已经去掉：默认最高档位；仅音频由每个视频单独选
    const quality = 'best';
    return {
      quality,
      mode: quality === 'audio' ? 'audio' : 'video',
      codec: s.codec === 'best' ? 'best' : 'avc',
      container: s.container === 'mkv' ? 'mkv' : 'mp4',
      audioFormat: s.audioFormat === 'm4a' ? 'm4a' : 'mp3',
      audioLang: yt.cleanLang(s.audioLang),
      subtitles: !!s.subtitles,
      subLangs: yt.cleanSubLangs(s.subLangs),
      autoSubs: !!s.autoSubs,
      saveCover: !!s.saveCover,
      nameStyle: yt.NAME_STYLES[s.nameStyle] ? s.nameStyle : 'title',
      channelFolder: !!s.channelFolder,
      rateLimit: ytdlp.normalizeRate(s.rateLimit) || '',
      proxy: ytdlp.normalizeProxy(s.proxy) || ''
    };
  }

  /**
   * 下载一个视频的完整参数。
   * @param {{ prefs, url, homeDir, tempDir, quickjs, ffmpeg, cookieFile, cacheDir, noCache?, extractorArgs?, relaxedFormat?, dropSort?, anyFormat?, formatArgs?, skipExtras? }} o
   */
  function buildArgs(o) {
    const prefs = o.prefs;
    const format = Array.isArray(o.formatArgs)
      ? o.formatArgs
      : (o.relaxedFormat
        ? yt.fallbackFormatArgs(prefs, { dropSort: !!o.dropSort, anyFormat: !!o.anyFormat })
        : yt.formatArgs(prefs));
    const extractor = Array.isArray(o.extractorArgs)
      ? o.extractorArgs.reduce((acc, v) => (v ? acc.concat(['--extractor-args', String(v)]) : acc), [])
      : (o.extractorArgs ? ['--extractor-args', String(o.extractorArgs)] : []);
    return ytdlp.baseArgs({
      jsRuntime: o.quickjs ? { name: 'quickjs', path: o.quickjs } : null,
      ffmpeg: o.ffmpeg,
      cookieFile: o.cookieFile,
      proxy: prefs.proxy,
      cacheDir: o.noCache ? '' : o.cacheDir
    })
      .concat(extractor)
      .concat(ytdlp.progressArgs())
      .concat(format)
      .concat(o.skipExtras ? [] : yt.subtitleArgs(prefs))
      .concat(!o.skipExtras && prefs.saveCover && prefs.mode !== 'audio' ? ['--write-thumbnail', '--convert-thumbnails', 'jpg'] : [])
      .concat(prefs.rateLimit ? ['--limit-rate', prefs.rateLimit] : [])
      .concat(['--continue', '--part', '--retries', '10', '--fragment-retries', '10', '--file-access-retries', '5'])
      .concat(['--no-playlist', '--no-mtime', '-P', `home:${o.homeDir}`, '-P', `temp:${o.tempDir}`, '-o', yt.outputTemplate(prefs)])
      .concat(['--', o.url]);
  }

  /**
   * @param {{ app, runner: () => { exe, prefix, env, fake } }} deps runner 给出 yt-dlp 的启动方式
   */
  function createDownloader(deps) {
    const { app, runner } = deps;
    const ffmpegEnsurer = ffmpegHelper.createFfmpegEnsurer(app);
    const activeTempDirs = new Set();

    /**
     * @param {Job} job
     * @param {object} item sanitizeItem 的结果
     * @param {{ prefs?, folder?, verifyMedia? }} options folder：列表下载时的子文件夹名
     */
    async function runItem(job, item, options) {
      const o = options || {};
      const prefs = o.prefs || prefsFrom(app.settings.all());
      const r = runner();
      const shouldVerifyMedia = !r.fake || o.verifyMedia === true;
      let ffmpegBin = '';
      if (!r.fake) {
        if (typeof app.installTool === 'function') {
          app.requireTools(['yt-dlp', 'quickjs']);
          ffmpegBin = await ffmpegEnsurer.ensure(job);
        } else {
          app.requireTools(TOOL_NAMES);
          ffmpegBin = ffmpegHelper.resolveFfmpeg(app) || (app.tools.resolve('ffmpeg') || '');
        }
      } else {
        const rawFfmpeg = app && app.tools && typeof app.tools.resolve === 'function' ? (app.tools.resolve('ffmpeg') || '') : '';
        ffmpegBin = o.verifyMedia ? (ffmpegHelper.verifyExecutable(rawFfmpeg) || rawFfmpeg) : rawFfmpeg;
      }
      const homeDir = o.folder ? app.subDir(o.folder) : app.downloadDir();
      const tempRoot = path.join(homeDir, TEMP_DIR);
      const baseTempDir = path.join(tempRoot, resumeKey(item, prefs));
      const tempDir = activeTempDirs.has(baseTempDir) ? path.join(tempRoot, job.id) : baseTempDir;
      activeTempDirs.add(tempDir);
      const stageDir = path.join(tempDir, 'out');
      const workDir = path.join(tempDir, 'work');
      fs.mkdirSync(stageDir, { recursive: true });
      fs.mkdirSync(workDir, { recursive: true });
      const hadResumeCache = hasResumableFiles(tempDir);
      let cookie = null;
      const cacheDir = app && app.dataDir ? path.join(app.dataDir, 'yt-dlp-cache') : '';
      const clearCache = () => {
        if (cacheDir) removeDir(cacheDir);
      };
      const runAttempt = async (attemptOpts) => {
        const a = attemptOpts || {};
        const tracker = new ytdlp.ProgressTracker();
        return ytdlp.run({
          exe: r.exe,
          prefix: r.prefix,
          env: r.env,
          args: buildArgs({
            prefs,
            url: item.url,
            homeDir: a.homeDir || stageDir,
            tempDir: a.tempDir || workDir,
            quickjs: app.tools.resolve('quickjs') || '',
            ffmpeg: ffmpegBin,
            cookieFile: a.useCookies && cookie ? cookie.file : '',
            cacheDir,
            noCache: !!a.noCache,
            extractorArgs: a.extractorArgs || '',
            relaxedFormat: !!a.relaxedFormat,
            dropSort: !!a.dropSort,
            anyFormat: !!a.anyFormat,
            formatArgs: a.formatArgs,
            skipExtras: !!a.skipExtras
          }),
          signal: job.signal,
          onEvent: (ev) => {
            if (a.silentProgress) return;
            const p = tracker.apply(ev);
            if (p) job.update(p);
          }
        });
      };

      const dedupeAttempts = (candidates) => {
        const out = [];
        const seen = new Set();
        for (const c of candidates) {
          if (!c) continue;
          const k = `${c.useCookies ? 1 : 0}|${c.extractorArgs || ''}|${c.noCache ? 1 : 0}`;
          if (seen.has(k)) continue;
          seen.add(k);
          out.push(c);
        }
        return out;
      };

      /** 单独下载最佳音轨，供视频无声兜底合并或跨客户端拆流合并使用 */
      const fetchCompanionAudio = async (preferredAttempt) => {
        const audioStage = path.join(tempDir, 'audio-out');
        const audioWork = path.join(tempDir, 'audio-work');
        const attempts = dedupeAttempts([
          preferredAttempt,
          { useCookies: Boolean(cookie), extractorArgs: '', noCache: false },
          ...yt.downloadFallbacks(Boolean(cookie), null)
        ]);
        let lastErr = null;
        for (const attempt of attempts) {
          job.throwIfCanceled();
          removeDir(audioStage);
          removeDir(audioWork);
          fs.mkdirSync(audioStage, { recursive: true });
          const aOut = await runAttempt({
            useCookies: !!attempt.useCookies,
            extractorArgs: attempt.extractorArgs || '',
            noCache: !!attempt.noCache,
            homeDir: audioStage,
            tempDir: audioWork,
            formatArgs: yt.audioTrackArgs(prefs),
            skipExtras: true,
            silentProgress: true
          });
          const aFiles = aOut.files
            .map((f) => f.path)
            .filter((p) => p && fs.existsSync(p) && !SIDE_EXT.has(path.extname(p).toLowerCase()));
          const candidates = aFiles.length ? aFiles : ffmpegHelper.listMediaFiles(audioStage);
          for (const cand of candidates) {
            try {
              const info = await ffmpegHelper.probe(ffmpegBin, cand, job.signal);
              if (info.hasAudio) return { path: cand, info, error: null };
            } catch (e) { /* 探测失败继续看下一个 */ }
          }
          lastErr = ytdlp.failure(aOut);
        }
        return { path: '', info: null, error: lastErr };
      };

      /** 把视频轨和音频轨安全合并到目标路径（绝不原地覆盖输入文件），并清理中间文件 */
      const mergeIntoTarget = async (videoPath, audioPath, audioCodec, removeAudio) => {
        const targetPath = ffmpegHelper.mergedOutputPath(videoPath, prefs.container);
        const dir = path.dirname(targetPath);
        const ext = path.extname(targetPath);
        const stem = path.basename(targetPath, ext);
        const tmpOut = path.join(dir, `.${stem}.merged${ext}`);
        try {
          await ffmpegHelper.mergeVideoAudio(ffmpegBin, {
            videoFile: videoPath,
            audioFile: audioPath,
            outputFile: tmpOut,
            container: prefs.container,
            audioCodec,
            signal: job.signal
          });
          if (videoPath !== tmpOut) {
            try { fs.rmSync(videoPath, { force: true }); } catch (e) { /* ignore */ }
          }
          if (removeAudio && audioPath && audioPath !== videoPath && audioPath !== tmpOut) {
            try { fs.rmSync(audioPath, { force: true }); } catch (e) { /* ignore */ }
          }
          try {
            fs.renameSync(tmpOut, targetPath);
          } catch (e) {
            fs.copyFileSync(tmpOut, targetPath);
            fs.rmSync(tmpOut, { force: true });
          }
          return targetPath;
        } catch (err) {
          try { fs.rmSync(tmpOut, { force: true }); } catch (e) { /* ignore */ }
          throw err;
        }
      };

      /** 校验视频成品必须带声音，自动处理未合并双文件、缺音轨补下合并、MP4 非兼容音轨转 AAC */
      const ensureVideoWithAudio = async (rawFiles, usedAttempt) => {
        const mediaFiles = rawFiles.filter((p) => !SIDE_EXT.has(path.extname(p).toLowerCase()));
        let mainFile = mediaFiles[0] || rawFiles[0];
        if (!shouldVerifyMedia || !ffmpegBin || prefs.mode !== 'video') {
          return { mainFile, warning: '' };
        }

        // 1) yt-dlp 输出了未合并的多个媒体文件（例如 .f137.mp4 + .f140.m4a）：自动合并
        if (mediaFiles.length >= 2) {
          const probed = [];
          for (const f of mediaFiles) {
            try {
              probed.push({ path: f, info: await ffmpegHelper.probe(ffmpegBin, f, job.signal) });
            } catch (e) { /* ignore unreadable */ }
          }
          const videoEntry = probed.find((x) => x.info.hasVideo && !x.info.hasAudio) || probed.find((x) => x.info.hasVideo);
          const audioEntry = probed.find((x) => x.info.hasAudio && !x.info.hasVideo && (!videoEntry || x.path !== videoEntry.path))
            || probed.find((x) => x.info.hasAudio && (!videoEntry || x.path !== videoEntry.path));
          if (videoEntry && audioEntry) {
            job.update({ text: '正在合并高清视频与音频…', percent: 99 });
            mainFile = await mergeIntoTarget(videoEntry.path, audioEntry.path, audioEntry.info.acodec, true);
            return { mainFile, warning: '' };
          }
          if (videoEntry) mainFile = videoEntry.path;
        }

        // 2) 探测主成品是否同时包含画面与音轨
        const info = await ffmpegHelper.probe(ffmpegBin, mainFile, job.signal);
        if (info.hasVideo && info.hasAudio) {
          if (prefs.container !== 'mkv'
            && path.extname(mainFile).toLowerCase() === '.mp4'
            && !ffmpegHelper.isMp4CompatibleAudio(info.acodec)) {
            job.update({ text: '正在转换兼容音频（AAC），确保各播放器有声…', percent: 99 });
            await ffmpegHelper.ensureMp4CompatibleAudio(ffmpegBin, { inputFile: mainFile, signal: job.signal });
          }
          return { mainFile, warning: '' };
        }

        // 3) 仅拿到音频文件但用户请求的是视频：明确报错，避免错当视频交付
        if (!info.hasVideo && info.hasAudio) {
          throw Object.assign(
            new Error('未能获取到视频画面（仅获取到音频流），请更换画质或线路后重试'),
            { code: 'YTDLP_FORMAT' }
          );
        }

        // 4) 视频不含音轨（DASH 纯视频流未合并）：先查临时目录是否有现成音轨，没有就自动补下音轨并合并
        if (info.hasVideo && !info.hasAudio) {
          let companion = null;
          const extras = ffmpegHelper.listMediaFiles(stageDir)
            .concat(ffmpegHelper.listMediaFiles(workDir))
            .filter((p) => path.resolve(p) !== path.resolve(mainFile));
          for (const f of extras) {
            try {
              const fInfo = await ffmpegHelper.probe(ffmpegBin, f, job.signal);
              if (fInfo.hasAudio && !fInfo.hasVideo) {
                companion = { path: f, info: fInfo, remove: true };
                break;
              }
            } catch (e) { /* ignore */ }
          }
          let audioErr = null;
          if (!companion) {
            job.update({ text: '检测到视频缺少音轨，正在自动下载最佳音频并合并…', percent: 95 });
            const fetched = await fetchCompanionAudio(usedAttempt);
            if (fetched.path && fetched.info) {
              companion = { path: fetched.path, info: fetched.info, remove: true };
            } else {
              audioErr = fetched.error;
            }
          }
          if (companion) {
            job.update({ text: '正在合并高清视频与音频…', percent: 99 });
            mainFile = await mergeIntoTarget(mainFile, companion.path, companion.info.acodec, companion.remove);
            return { mainFile, warning: '' };
          }
          if (audioErr && audioErr.code === 'YTDLP_FORMAT') {
            return { mainFile, warning: '该视频源本身不包含音轨，已保存无声视频' };
          }
          throw Object.assign(
            new Error(`高清视频缺少音轨，且自动下载或合并音频失败${audioErr && audioErr.message ? `：${audioErr.message}` : ''}`),
            { code: (audioErr && audioErr.code) || 'FFMPEG_MERGE_FAILED', detail: (audioErr && audioErr.detail) || '' }
          );
        }

        return { mainFile, warning: '' };
      };

      /** 跨客户端拆流兜底：所有单次 bv*+ba/b 均报格式缺失时，尝试分别下载高清视频轨与最佳音轨后自动合并 */
      const trySplitVideoRescue = async (firstErr) => {
        const attempts = dedupeAttempts([
          { useCookies: Boolean(cookie), extractorArgs: '', noCache: true },
          ...yt.downloadFallbacks(Boolean(cookie), firstErr)
        ]);
        job.update({ text: '单线路未配齐音视频，尝试分别下载高清视频与音频并自动合并…', percent: 0 });
        for (const attempt of attempts) {
          job.throwIfCanceled();
          fs.mkdirSync(stageDir, { recursive: true });
          fs.mkdirSync(workDir, { recursive: true });
          const vOut = await runAttempt({
            useCookies: !!attempt.useCookies,
            extractorArgs: attempt.extractorArgs || '',
            noCache: !!attempt.noCache,
            formatArgs: yt.videoOnlyArgs(prefs, { dropSort: !!attempt.dropSort })
          });
          const vFiles = vOut.files.map((f) => f.path).filter((p) => p && fs.existsSync(p));
          if (vFiles.length) return { out: vOut, files: vFiles, usedAttempt: attempt };
        }
        return null;
      };

      let succeeded = false;
      let canceled = false;
      try {
        job.update({ text: hadResumeCache ? '检测到断点缓存，尝试续传…' : '读取视频信息', percent: 0 });
        cookie = await app.cookieFile();
        job.throwIfCanceled();
        let usedAttempt = { useCookies: true, extractorArgs: '', noCache: false };
        let out = await runAttempt(usedAttempt);
        let files = out.files.map((f) => f.path).filter((p) => p && fs.existsSync(p));
        if (!files.length) {
          let firstErr = ytdlp.failure(out);
          let formatHint = yt.extractFormatHint(out);
          if (formatHint && firstErr.code === 'YTDLP_FAILED') {
            firstErr = Object.assign(new Error('没有符合所选画质的格式，换个画质再试'), {
              code: 'YTDLP_FORMAT',
              detail: formatHint.detail || firstErr.detail || ''
            });
          }
          if (!yt.shouldFallbackClient(firstErr)) throw firstErr;
          let cacheCleared = false;
          if (yt.isReloadError(firstErr) || firstErr.code === 'YTDLP_FORMAT') {
            clearCache();
            cacheCleared = true;
          }
          let hardAuthErr = null;
          let cookieLoginErr = (cookie && firstErr.code === 'YTDLP_LOGIN') ? firstErr : null;
          let anonLoginErr = null;
          let lastErr = firstErr;
          let allReload = yt.isReloadError(firstErr);
          const absorbHint = (h) => {
            if (!h) return;
            if (!formatHint || (h.outdatedYtdlp && !formatHint.outdatedYtdlp)) formatHint = h;
          };
          for (const fb of yt.downloadFallbacks(Boolean(cookie), firstErr)) {
            job.throwIfCanceled();
            fs.mkdirSync(stageDir, { recursive: true });
            fs.mkdirSync(workDir, { recursive: true });
            const statusText = (fb.noCache || cacheCleared)
              ? `当前线路受限，清缓存并切换${fb.label}重试…`
              : (firstErr.code === 'YTDLP_FORMAT'
                ? `当前线路无可用格式，切换${fb.label}重试…`
                : `当前线路受限，切换${fb.label}重试…`);
            job.update({ text: statusText, percent: 0 });
            const nextOut = await runAttempt(fb);
            const nextFiles = nextOut.files.map((f) => f.path).filter((p) => p && fs.existsSync(p));
            if (nextFiles.length) {
              out = nextOut;
              files = nextFiles;
              usedAttempt = fb;
              break;
            }
            const nextHint = yt.extractFormatHint(nextOut);
            absorbHint(nextHint);
            let nextErr = ytdlp.failure(nextOut);
            if (nextHint && nextErr.code === 'YTDLP_FAILED') {
              nextErr = Object.assign(new Error('没有符合所选画质的格式，换个画质再试'), {
                code: 'YTDLP_FORMAT',
                detail: nextHint.detail || nextErr.detail || ''
              });
            }
            if (yt.isReloadError(nextErr)) {
              if (!cacheCleared) {
                clearCache();
                cacheCleared = true;
              }
              lastErr = nextErr;
              continue;
            }
            allReload = false;
            if (['YTDLP_AGE', 'YTDLP_MEMBERS', 'YTDLP_PRIVATE'].includes(nextErr.code)) {
              hardAuthErr = hardAuthErr || nextErr;
            } else if (nextErr.code === 'YTDLP_LOGIN') {
              // 仅在带 Cookie 的线路被拒绝时记为 Cookie 失效；匿名回退触发机器人验证不得误报成 Cookie 被封
              if (fb.useCookies && cookie) cookieLoginErr = cookieLoginErr || nextErr;
              else anonLoginErr = anonLoginErr || nextErr;
            } else if (yt.shouldFallbackClient(nextErr)) {
              lastErr = nextErr;
            }
          }
          if (!files.length && !hardAuthErr && !(cookieLoginErr && firstErr.code === 'YTDLP_LOGIN')
            && (lastErr.code === 'YTDLP_FORMAT' || firstErr.code === 'YTDLP_FORMAT')
            && prefs.mode === 'video' && shouldVerifyMedia && ffmpegBin) {
            const rescued = await trySplitVideoRescue(firstErr);
            if (rescued) {
              out = rescued.out;
              files = rescued.files;
              usedAttempt = rescued.usedAttempt;
            }
          }
          if (!files.length) {
            if (hardAuthErr) throw hardAuthErr;
            if (allReload || yt.isReloadError(lastErr) || (yt.isReloadError(firstErr) && lastErr.code !== 'YTDLP_LOGIN')) {
              throw yt.reloadFailureError(lastErr);
            }
            const detail = (formatHint && formatHint.detail) || lastErr.detail || firstErr.detail || '';
            if (formatHint && formatHint.outdatedYtdlp && (firstErr.code === 'YTDLP_FORMAT' || lastErr.code === 'YTDLP_FORMAT' || anonLoginErr || cookieLoginErr)) {
              throw Object.assign(
                new Error(yt.formatFailureMessage({ context: 'download', hint: formatHint, hasCookie: Boolean(cookie), anonBotWall: Boolean(anonLoginErr) })),
                { code: 'YTDLP_FORMAT', detail }
              );
            }
            if (cookie && cookieLoginErr && !anonLoginErr) {
              throw Object.assign(
                new Error('当前导入的登录 Cookie 已被 YouTube 限制或失效，未能获取到可下载格式；请重新导入最新 cookies.txt、切换「匿名」或更新 yt-dlp 组件后再试'),
                { code: firstErr.code === 'YTDLP_FORMAT' ? 'YTDLP_FORMAT' : cookieLoginErr.code, detail: cookieLoginErr.detail || detail }
              );
            }
            if (cookie && anonLoginErr && !cookieLoginErr && firstErr.code === 'YTDLP_FORMAT') {
              throw Object.assign(
                new Error(yt.formatFailureMessage({ context: 'download', hint: formatHint, hasCookie: true, anonBotWall: true })),
                { code: 'YTDLP_FORMAT', detail }
              );
            }
            if (cookie && cookieLoginErr && anonLoginErr) {
              throw Object.assign(
                new Error('登录 Cookie 与匿名回退线路均被 YouTube 限制（可能触发人机验证、代理节点受限或 yt-dlp 组件过旧）；请先更新 yt-dlp 组件、更换代理节点或重新导入 cookies.txt 后再试'),
                { code: 'YTDLP_LOGIN', detail: cookieLoginErr.detail || anonLoginErr.detail || detail }
              );
            }
            if (lastErr.code === 'YTDLP_FORMAT' || firstErr.code === 'YTDLP_FORMAT') {
              throw Object.assign(
                new Error(yt.formatFailureMessage({ context: 'download', hint: formatHint, hasCookie: Boolean(cookie), anonBotWall: Boolean(anonLoginErr) })),
                { code: 'YTDLP_FORMAT', detail }
              );
            }
            if (lastErr && lastErr.code === 'YTDLP_FORBIDDEN') {
              throw yt.forbiddenError(lastErr, Boolean(cookie));
            }
            throw lastErr;
          }
        }
        const verified = await ensureVideoWithAudio(files, usedAttempt);
        const placed = placeFiles(stageDir, homeDir, verified.mainFile);
        const main = placed[0];
        const result = { path: main, files: placed, size: fileSize(main) };
        // 视频已经下好、只是字幕这类附属文件失败或视频源本身无音轨时算成功，把原因带上
        const warnings = [];
        if (verified.warning) warnings.push(verified.warning);
        if (out.errors.length) warnings.push(ytdlp.failure(out).message);
        if (warnings.length) result.warning = warnings.join('；');
        succeeded = true;
        return result;
      } catch (err) {
        canceled = !!(err && err.code === 'ABORTED') || !!(job.signal && job.signal.aborted);
        if (!canceled && hasResumableFiles(tempDir) && err && typeof err.message === 'string' && !/已保留断点缓存/.test(err.message)) {
          err.message = `${err.message}（已保留断点缓存，点「重试」可继续下载）`;
        }
        throw err;
      } finally {
        if (cookie) cookie.remove();
        activeTempDirs.delete(tempDir);
        if (succeeded || canceled || !hasResumableFiles(tempDir)) {
          removeDir(tempDir);
        }
        try {
          fs.rmdirSync(tempRoot);
        } catch (e) { /* 还有别的任务在用或保留了断点缓存 */ }
      }
    }

    return { runItem, sanitizeItem };
  }

  return { prefsFrom, buildArgs, createDownloader };
}

module.exports = { TEMP_DIR, TOOL_NAMES, sanitizeItem, sanitizeQuality, prefsWithQuality, historyKey, resumeKey, hasResumableFiles, sideFiles, uniquePath, placeFiles, create };
