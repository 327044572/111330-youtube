/**
 * YouTube 下载：FFmpeg 探测、按需自动安装、音视频自动合并与 MP4 音频兼容修复。
 *
 * 目标：
 * 1. 下载前确保本机存在可用的 ffmpeg（若缺失则自动通过组件市场安装，并发去重）。
 * 2. 下载后校验成品是否同时包含画面与音轨，避免任何回退线路或未合并状态静默产出无声视频。
 * 3. MP4 封装遇到 Opus / Vorbis 等非通用音轨时，仅无损保留视频流并将音轨转为 AAC，保证各播放器有声。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const MP4_COMPATIBLE_AUDIO = new Set(['aac', 'mp3', 'ac3', 'eac3', 'alac', 'mp2']);
const MEDIA_EXT = new Set([
  '.mp4', '.mkv', '.webm', '.mov', '.m4v', '.ts', '.flv',
  '.m4a', '.mp3', '.opus', '.ogg', '.aac', '.wav', '.flac'
]);
const PROBE_TIMEOUT_MS = 15 * 1000;

/** path -> { mtimeMs, realPath, ok } */
const verifiedCache = new Map();

function abortError() {
  return Object.assign(new Error('已取消'), { code: 'ABORTED' });
}

function killTree(child) {
  if (!child) return;
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch (e) { /* ignore */ }
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {
        try { child.kill(); } catch (e) { /* ignore */ }
      });
      return;
    } catch (e) { /* ignore */ }
  }
  try {
    child.kill('SIGKILL');
  } catch (e) { /* ignore */ }
}

function isMp4CompatibleAudio(acodec) {
  const c = String(acodec || '').trim().toLowerCase();
  if (!c || c === 'none') return false;
  if (MP4_COMPATIBLE_AUDIO.has(c)) return true;
  return /^(aac|mp4a)\b/.test(c);
}

/**
 * 解析 `ffmpeg -hide_banner -nostdin -i <file>` 的 stderr 输出。
 * 跳过封面图（attached pic），避免把带封面的音频误判成有视频画面。
 */
function parseProbe(stderr) {
  const s = String(stderr || '');
  const info = {
    duration: 0,
    width: 0,
    height: 0,
    vcodec: '',
    acodec: '',
    hasVideo: false,
    hasAudio: false
  };
  const dur = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s);
  if (dur) info.duration = Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]);

  for (const rawLine of s.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('Stream #')) continue;
    const videoMatch = /Stream #\d+:\d+[^:]*?:\s*Video:\s*(.+)$/.exec(line);
    if (videoMatch) {
      const desc = videoMatch[1];
      if (/\(attached pic\)/i.test(desc)) continue;
      if (!info.hasVideo) {
        info.hasVideo = true;
        info.vcodec = ((/^([A-Za-z0-9_.-]+)/.exec(desc) || [])[1] || '').toLowerCase();
        const size = /(?:^|[ ,])(\d{2,5})x(\d{2,5})(?=[ ,[]|$)/.exec(desc);
        if (size) {
          info.width = Number(size[1]);
          info.height = Number(size[2]);
        }
      }
      continue;
    }
    const audioMatch = /Stream #\d+:\d+[^:]*?:\s*Audio:\s*([A-Za-z0-9_.-]+)/.exec(line);
    if (audioMatch && !info.hasAudio) {
      info.hasAudio = true;
      info.acodec = audioMatch[1].toLowerCase();
    }
  }
  return info;
}

/** 校验候选 ffmpeg 路径存在且可执行，返回规范路径（失效返回空串） */
function verifyExecutable(candidate) {
  const raw = String(candidate || '').trim();
  if (!raw) return '';
  let stat;
  try {
    stat = fs.statSync(raw);
    if (!stat.isFile()) return '';
  } catch (e) {
    return '';
  }
  let realPath = raw;
  try {
    realPath = fs.realpathSync(raw);
  } catch (e) { /* 保留原路径 */ }

  const cached = verifiedCache.get(realPath);
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    return cached.ok ? cached.realPath : '';
  }
  let ok = false;
  try {
    const r = spawnSync(realPath, ['-version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    ok = r && r.status === 0;
  } catch (e) {
    ok = false;
  }
  verifiedCache.set(realPath, { mtimeMs: stat.mtimeMs, realPath, ok });
  return ok ? realPath : '';
}

function resolveFfmpeg(app) {
  if (!app || !app.tools || typeof app.tools.resolve !== 'function') return '';
  let found = '';
  try {
    found = app.tools.resolve('ffmpeg') || '';
  } catch (e) {
    found = '';
  }
  return verifyExecutable(found);
}

function missingFfmpegError(cause) {
  const detail = cause && cause.message ? `（${cause.message}）` : '';
  return Object.assign(
    new Error(`缺少可用的 FFmpeg 组件，无法自动合并高清视频与音频${detail}。请在「设置 → 组件」中安装 FFmpeg 后重试`),
    { code: 'TOOL_MISSING', toolName: 'ffmpeg', detail: (cause && cause.message) || '' }
  );
}

function waitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * 为下载器创建并发去重的 FFmpeg 准备器：
 * 本机已就绪直接返回路径；缺失时自动调用组件市场安装，多任务并发下载只装一次。
 */
function createFfmpegEnsurer(app) {
  let inflight = null;

  async function ensure(job) {
    const existing = resolveFfmpeg(app);
    if (existing) return existing;
    if (!app || typeof app.installTool !== 'function') {
      throw missingFfmpegError();
    }
    if (job && typeof job.throwIfCanceled === 'function') job.throwIfCanceled();
    if (job && typeof job.update === 'function') {
      job.update({ text: '缺少 FFmpeg，正在从组件市场自动安装（用于合并高清视频与音频）…', percent: 0 });
    }
    if (!inflight) {
      inflight = Promise.resolve()
        .then(() => app.installTool('ffmpeg'))
        .finally(() => { inflight = null; });
    }
    try {
      await waitWithSignal(inflight, job && job.signal);
    } catch (err) {
      if (err && err.code === 'ABORTED') throw err;
      throw missingFfmpegError(err);
    }
    if (job && typeof job.throwIfCanceled === 'function') job.throwIfCanceled();
    const installed = resolveFfmpeg(app);
    if (!installed) {
      throw missingFfmpegError(new Error('安装后未检测到可运行的 ffmpeg 可执行文件'));
    }
    return installed;
  }

  return { ensure };
}

/** 去掉 yt-dlp 未合并文件名上的 `.f137` / `.f251-1` 等格式编号后缀 */
function stripFormatSuffix(filePath) {
  const dir = path.dirname(filePath);
  const ext = path.extname(filePath);
  const stem = path.basename(filePath, ext).replace(/\.f[0-9A-Za-z_-]{1,24}$/, '');
  return path.join(dir, stem + ext);
}

/** 为合并后的成品生成规范的目标路径（按目标封装决定 .mp4 / .mkv） */
function mergedOutputPath(videoPath, container) {
  const clean = stripFormatSuffix(videoPath);
  const dir = path.dirname(clean);
  const stem = path.basename(clean, path.extname(clean));
  const ext = container === 'mkv' ? '.mkv' : '.mp4';
  return path.join(dir, stem + ext);
}

/** 构造视频轨 + 音频轨合并参数：视频始终无损 copy，MP4 遇到非兼容音轨自动转 AAC */
function buildMergeArgs(o) {
  const opts = o || {};
  const isMp4 = opts.container !== 'mkv';
  const copyAudio = !isMp4 || isMp4CompatibleAudio(opts.audioCodec);
  const args = [
    '-hide_banner', '-nostdin', '-y', '-loglevel', 'error',
    '-i', String(opts.videoFile),
    '-i', String(opts.audioFile),
    '-map', '0:v:0',
    '-map', '1:a:0',
    '-c:v', 'copy'
  ];
  if (copyAudio) args.push('-c:a', 'copy');
  else args.push('-c:a', 'aac', '-b:a', '192k');
  if (isMp4) args.push('-movflags', '+faststart');
  args.push(String(opts.outputFile));
  return args;
}

/** 构造 MP4 兼容音频修复参数：视频流无损直拷，仅将 Opus/Vorbis 等音轨转为 AAC */
function buildAudioFixArgs(o) {
  const opts = o || {};
  return [
    '-hide_banner', '-nostdin', '-y', '-loglevel', 'error',
    '-i', String(opts.inputFile),
    '-map', '0:v:0',
    '-map', '0:a:0',
    '-c:v', 'copy',
    '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart',
    String(opts.outputFile)
  ];
}

function runFfmpeg(ffmpegBin, args, options) {
  const o = options || {};
  return new Promise((resolve, reject) => {
    if (o.signal && o.signal.aborted) {
      reject(abortError());
      return;
    }
    let child;
    try {
      child = spawn(ffmpegBin, args, {
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (e) {
      reject(Object.assign(new Error(`无法启动 FFmpeg：${e.message}`), { code: 'FFMPEG_FAILED' }));
      return;
    }
    let stderr = '';
    let aborted = false;
    let timedOut = false;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024);
    });
    const onAbort = () => {
      aborted = true;
      killTree(child);
    };
    if (o.signal) o.signal.addEventListener('abort', onAbort, { once: true });
    const timer = o.timeout ? setTimeout(() => { timedOut = true; killTree(child); }, o.timeout) : null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (o.signal) o.signal.removeEventListener('abort', onAbort);
    };
    child.on('error', (err) => {
      cleanup();
      reject(Object.assign(new Error(`FFmpeg 启动失败：${err.message}`), { code: 'FFMPEG_FAILED' }));
    });
    child.on('close', (code) => {
      cleanup();
      if (aborted) reject(abortError());
      else if (timedOut) reject(Object.assign(new Error('FFmpeg 处理超时'), { code: 'FFMPEG_TIMEOUT' }));
      else if (code === 0 || (Array.isArray(o.okCodes) && o.okCodes.includes(code))) resolve({ code, stderr });
      else {
        const tail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' | ').slice(0, 300);
        reject(Object.assign(new Error(`FFmpeg 合并或转码失败${tail ? `：${tail}` : ''}`), { code: 'FFMPEG_FAILED', detail: tail }));
      }
    });
  });
}

async function probe(ffmpegBin, filePath, signal) {
  const r = await runFfmpeg(ffmpegBin, ['-hide_banner', '-nostdin', '-i', String(filePath)], {
    signal,
    timeout: PROBE_TIMEOUT_MS,
    okCodes: [0, 1]
  });
  return parseProbe(r.stderr);
}

/** 合并独立视频与音频文件，并校验成品同时具备视频轨与音轨 */
async function mergeVideoAudio(ffmpegBin, o) {
  const opts = o || {};
  let audioCodec = opts.audioCodec || '';
  if (!audioCodec) {
    try {
      const aInfo = await probe(ffmpegBin, opts.audioFile, opts.signal);
      audioCodec = aInfo.acodec;
    } catch (e) { /* 按不兼容处理，必要时转 AAC */ }
  }
  const args = buildMergeArgs({
    videoFile: opts.videoFile,
    audioFile: opts.audioFile,
    outputFile: opts.outputFile,
    container: opts.container,
    audioCodec
  });
  await runFfmpeg(ffmpegBin, args, { signal: opts.signal });
  const outInfo = await probe(ffmpegBin, opts.outputFile, opts.signal);
  if (!outInfo.hasVideo || !outInfo.hasAudio) {
    try { fs.rmSync(opts.outputFile, { force: true }); } catch (e) { /* ignore */ }
    throw Object.assign(new Error('FFmpeg 合并后的视频缺少画面或音轨'), { code: 'FFMPEG_MERGE_INVALID' });
  }
  return outInfo;
}

/** 将 MP4 中的非通用音频（如 Opus/Vorbis）转为 AAC，视频流无损直拷并原地替换 */
async function ensureMp4CompatibleAudio(ffmpegBin, o) {
  const opts = o || {};
  const inputFile = String(opts.inputFile);
  const dir = path.dirname(inputFile);
  const base = path.basename(inputFile, path.extname(inputFile));
  const tmpOut = path.join(dir, `.${base}.aacfix.mp4`);
  try {
    await runFfmpeg(ffmpegBin, buildAudioFixArgs({ inputFile, outputFile: tmpOut }), { signal: opts.signal });
    const outInfo = await probe(ffmpegBin, tmpOut, opts.signal);
    if (!outInfo.hasVideo || !outInfo.hasAudio) {
      throw Object.assign(new Error('转换 MP4 兼容音频后输出无效'), { code: 'FFMPEG_MERGE_INVALID' });
    }
    try {
      fs.renameSync(tmpOut, inputFile);
    } catch (e) {
      fs.copyFileSync(tmpOut, inputFile);
      fs.rmSync(tmpOut, { force: true });
    }
    return outInfo;
  } catch (err) {
    try { fs.rmSync(tmpOut, { force: true }); } catch (e) { /* ignore */ }
    throw err;
  }
}

/** 扫描目录内可作为媒体流的普通文件 */
function listMediaFiles(dir) {
  const out = [];
  const walk = (cur) => {
    let entries = [];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && MEDIA_EXT.has(path.extname(ent.name).toLowerCase())) out.push(full);
    }
  };
  walk(dir);
  return out;
}

function clearVerifyCache() {
  verifiedCache.clear();
}

module.exports = {
  MP4_COMPATIBLE_AUDIO,
  MEDIA_EXT,
  isMp4CompatibleAudio,
  parseProbe,
  verifyExecutable,
  resolveFfmpeg,
  missingFfmpegError,
  createFfmpegEnsurer,
  stripFormatSuffix,
  mergedOutputPath,
  buildMergeArgs,
  buildAudioFixArgs,
  runFfmpeg,
  probe,
  mergeVideoAudio,
  ensureMp4CompatibleAudio,
  listMediaFiles,
  clearVerifyCache
};
