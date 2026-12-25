/**
 * YouTube 下载插件反馈 #298 回归与全链路单元测试（无需 Electron、不联网）
 *
 * 用法：node plugins/com.111330.youtube/test/unit.js
 *
 * 覆盖：
 * 1. 画质与格式选择器构造（最高画质、8K/4K/2K/1080p、纯视频 formatId + 最佳音轨配对、MP4 AAC 优先、回退链禁纯视频、仅音频）
 * 2. FFmpeg 探测解析、合并参数、MP4 音频兼容转 AAC 参数、并发去重自动安装器
 * 3. 下载执行全链路（用本机真实 ffmpeg 生成/探测/合并微体积样本 + 假 yt-dlp）：
 *    - 正常音视频成品直接校验通过
 *    - MP4 含 Opus 音轨自动转 AAC（视频无损直拷）
 *    - yt-dlp 产出未合并双文件（.f313.mp4 + .f140.m4a）自动合并并保留字幕
 *    - yt-dlp 产出无声纯视频自动补下音轨并合并
 *    - 全单次线路均无配对格式时自动走「拆流下载视频 + 音频 + FFmpeg 合并」兜底
 *    - 视频源本身无音轨时保留明确 warning
 *    - 缺少 FFmpeg 时并发去重自动安装并正确传 --ffmpeg-location；安装失败报 TOOL_MISSING 绝不产出无声视频
 *    - 仅音频模式（MP3/M4A）正常工作
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const ytdlp = require(path.join(ROOT, 'plugins', '_kit', 'main', 'ytdlp'));
const kitTools = require(path.join(ROOT, 'plugins', '_kit', 'main', 'tools'));
const yt = require('../lib/youtube');
const ffmpegHelper = require('../lib/ffmpeg');
const download = require('../lib/download');

const dl = Object.assign({}, download, download.create(ytdlp));

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log('  ✓ ' + name);
  } else {
    failed += 1;
    console.log('  ✗ ' + name + (detail !== undefined ? ' — ' + detail : ''));
  }
}

async function rejection(promise) {
  try {
    await promise;
    return null;
  } catch (e) {
    return e;
  }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-yt298-'));
const REAL_FFMPEG = ffmpegHelper.verifyExecutable(kitTools.resolve('ffmpeg') || '');

function testFormatSelectors() {
  console.log('1. 格式选择器与音视频配对（#298）');
  const j = (a) => a.join(' ');

  const bestBestMp4 = j(yt.formatArgs({ quality: 'best', codec: 'best', container: 'mp4' }));
  check('最高画质 + 画质优先 + MP4 优先配对原生 m4a/AAC 音轨并合并',
    bestBestMp4 === '-f bv*+ba[ext=m4a]/bv*+ba/b --merge-output-format mp4', bestBestMp4);

  const bestAvcMp4 = j(yt.formatArgs({ quality: 'best', codec: 'avc', container: 'mp4' }));
  check('最高画质 + 兼容优先 + MP4 先按分辨率排再挑 H.264 与有效 AAC/m4a 音轨',
    bestAvcMp4 === '-f bv*+ba[ext=m4a]/bv*+ba/b -S res,vcodec:h264,acodec:aac,aext:m4a --merge-output-format mp4', bestAvcMp4);

  const bestMkv = j(yt.formatArgs({ quality: 'best', codec: 'best', container: 'mkv' }));
  check('最高画质 + MKV 直接配对 bv*+ba 并封装 mkv',
    bestMkv === '-f bv*+ba/b --merge-output-format mkv', bestMkv);

  const avc1080Zh = j(yt.formatArgs({ quality: '1080', codec: 'avc', audioLang: 'zh', container: 'mp4' }));
  check('1080p + 中文音轨 + MP4 优先中文 m4a 再中文任意音轨再默认 m4a',
    avc1080Zh === '-f bv*+ba[ext=m4a][language^=zh]/bv*+ba[language^=zh]/bv*+ba[ext=m4a]/bv*+ba/b -S res:1080,vcodec:h264,acodec:aac,aext:m4a --merge-output-format mp4',
    avc1080Zh);

  const uhd8k = j(yt.formatArgs({ quality: '4320', codec: 'best', container: 'mp4' }));
  check('支持 8K（4320p）高画质配对最佳音轨并合并',
    uhd8k === '-f bv*+ba[ext=m4a]/bv*+ba/b -S res:4320 --merge-output-format mp4', uhd8k);
  check('sanitizeItem / sanitizeQuality 接受 4320p（8K）并拒绝非法高度',
    dl.sanitizeQuality('4320') === '4320'
    && dl.sanitizeItem({ id: 'jNQXAC9IVRw', quality: '4320' }).quality === '4320'
    && dl.sanitizeQuality('999') === '');

  for (const h of [4320, 2160, 1440, 1080, 720, 480, 360, 240, 144]) {
    const args = yt.formatArgs({ quality: String(h), codec: 'avc', container: 'mp4' });
    const f = args[args.indexOf('-f') + 1] || '';
    const s = args[args.indexOf('-S') + 1] || '';
    check(`${h}p 含 +ba 音轨配对且 -S 以 res:${h} 开头`,
      f.includes('bv*+ba[ext=m4a]/bv*+ba/b') && s.startsWith(`res:${h},`), `${f} | ${s}`);
  }

  const dashId = j(yt.formatArgs({ quality: '2160', formatId: '313', codec: 'best', container: 'mp4' }));
  check('指定纯视频 DASH formatId（如 313/4K）自动配对 +ba[ext=m4a]/+ba 而绝不单独下纯视频',
    dashId.startsWith('-f 313+ba[ext=m4a]/313+ba/bv*+ba[ext=m4a]/bv*+ba/b '), dashId);
  const badId = j(yt.formatArgs({ quality: '1080', formatId: '137; rm -rf', codec: 'best', container: 'mp4' }));
  check('非法 formatId 被过滤掉', !badId.includes('137') && !badId.includes(';'), badId);

  // 回退格式选择器严禁包含纯视频流 bv* 或纯音频流 ba
  const fbNormal = j(yt.fallbackFormatArgs({ quality: '1080', codec: 'avc', container: 'mp4', audioLang: 'en' }));
  const fbDrop = j(yt.fallbackFormatArgs({ quality: '1080', codec: 'avc', container: 'mp4' }, { dropSort: true }));
  const fbAny = j(yt.fallbackFormatArgs({ quality: '1080', codec: 'avc', container: 'mp4' }, { anyFormat: true }));
  const fbMkv = j(yt.fallbackFormatArgs({ quality: '2160', codec: 'best', container: 'mkv' }, { anyFormat: true }));
  const hasBareVideoOrAudio = (fmtArgs) => {
    const sel = fmtArgs[fmtArgs.indexOf('-f') + 1] || '';
    return sel.split('/').some((part) => part === 'bv*' || part === 'bv' || part === 'ba' || part === 'ba*');
  };
  check('fallbackFormatArgs（常规）不含无声纯视频 bv*，保留分辨率与音轨语言',
    !hasBareVideoOrAudio(yt.fallbackFormatArgs({ quality: '1080', audioLang: 'en', container: 'mp4' }))
    && fbNormal === '-f bv*+ba[ext=m4a][language^=en]/bv*+ba[language^=en]/bv*+ba[ext=m4a]/bv*+ba/b -S res:1080 --merge-output-format mp4',
    fbNormal);
  check('fallbackFormatArgs（dropSort）移除 -S 但仍强制音视频合流',
    fbDrop === '-f bv*+ba[ext=m4a]/bv*+ba/b --merge-output-format mp4', fbDrop);
  check('fallbackFormatArgs（anyFormat）严禁退化成纯视频 bv* 或纯音频 ba',
    !hasBareVideoOrAudio(yt.fallbackFormatArgs({ quality: '1080', container: 'mp4' }, { anyFormat: true }))
    && fbAny === '-f bv*+ba[ext=m4a]/bv*+ba/b/best --merge-output-format mp4',
    fbAny);
  check('fallbackFormatArgs（MKV anyFormat）保持 bv*+ba/b/best',
    fbMkv === '-f bv*+ba/b/best --merge-output-format mkv', fbMkv);

  const trackMp4 = j(yt.audioTrackArgs({ container: 'mp4', audioLang: 'ja' }));
  check('audioTrackArgs 优先同语言与 m4a 音轨并兜底 ba*',
    trackMp4 === '-f ba[ext=m4a][language^=ja]/ba[language^=ja]/ba[ext=m4a]/ba/ba*', trackMp4);

  const mp3 = j(yt.formatArgs({ quality: 'audio', audioFormat: 'mp3' }));
  const m4a = j(yt.formatArgs({ quality: 'audio', audioFormat: 'm4a', audioLang: 'zh' }));
  check('仅音频 MP3 保持正常', mp3 === '-f ba/b -x --audio-format mp3 --audio-quality 192K --embed-metadata --embed-thumbnail', mp3);
  check('仅音频 M4A 保持正常', m4a === '-f ba[ext=m4a][language^=zh]/ba[language^=zh]/ba[ext=m4a]/ba/b -x --audio-format m4a --embed-metadata --embed-thumbnail', m4a);
}

async function testFfmpegHelpers() {
  console.log('2. FFmpeg 探测、合并参数与自动安装去重');

  check('isMp4CompatibleAudio 准确区分兼容与非兼容音轨',
    ffmpegHelper.isMp4CompatibleAudio('aac') === true
    && ffmpegHelper.isMp4CompatibleAudio('mp4a.40.2') === true
    && ffmpegHelper.isMp4CompatibleAudio('mp3') === true
    && ffmpegHelper.isMp4CompatibleAudio('opus') === false
    && ffmpegHelper.isMp4CompatibleAudio('vorbis') === false
    && ffmpegHelper.isMp4CompatibleAudio('') === false);

  const probeAv = ffmpegHelper.parseProbe([
    '  Duration: 00:01:23.45, start: 0.000000, bitrate: 4500 kb/s',
    '  Stream #0:0[0x1](und): Video: vp9 (Profile 0) (vp09 / 0x39307076), yuv420p(tv), 3840x2160, 29.97 fps',
    '  Stream #0:1[0x2](eng): Audio: opus (Opus / 0x7375704F), 48000 Hz, stereo, fltp, 128 kb/s'
  ].join('\n'));
  check('parseProbe 识别 4K VP9 + Opus',
    probeAv.hasVideo && probeAv.hasAudio && probeAv.vcodec === 'vp9' && probeAv.acodec === 'opus'
    && probeAv.width === 3840 && probeAv.height === 2160, JSON.stringify(probeAv));

  const probeCoverAudio = ffmpegHelper.parseProbe([
    '  Duration: 00:03:10.00, bitrate: 192 kb/s',
    '  Stream #0:0: Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp',
    '  Stream #0:1: Video: mjpeg (Baseline), yuvj420p, 1280x720 [SAR 1:1 DAR 16:9], 90k tbr (attached pic)'
  ].join('\n'));
  check('parseProbe 跳过 attached pic 封面，不把音频误判成有视频',
    probeCoverAudio.hasAudio === true && probeCoverAudio.hasVideo === false && probeCoverAudio.acodec === 'aac',
    JSON.stringify(probeCoverAudio));

  check('stripFormatSuffix / mergedOutputPath 剥离 .f313 等分段后缀',
    path.basename(ffmpegHelper.mergedOutputPath('D:\\tmp\\测试视频.f313.webm', 'mp4')) === '测试视频.mp4'
    && path.basename(ffmpegHelper.mergedOutputPath('D:\\tmp\\测试视频.f137.mp4', 'mkv')) === '测试视频.mkv');

  const mergeCopy = ffmpegHelper.buildMergeArgs({ videoFile: 'v.mp4', audioFile: 'a.m4a', outputFile: 'out.mp4', container: 'mp4', audioCodec: 'aac' });
  check('MP4 + AAC 合并使用视频与音频全无损 copy + faststart',
    mergeCopy.includes('-c:v') && mergeCopy[mergeCopy.indexOf('-c:v') + 1] === 'copy'
    && mergeCopy[mergeCopy.indexOf('-c:a') + 1] === 'copy' && mergeCopy.includes('+faststart'),
    mergeCopy.join(' '));

  const mergeOpusMp4 = ffmpegHelper.buildMergeArgs({ videoFile: 'v.webm', audioFile: 'a.webm', outputFile: 'out.mp4', container: 'mp4', audioCodec: 'opus' });
  check('MP4 + Opus 合并保持视频无损 copy 并将音频转 AAC 192k',
    mergeOpusMp4[mergeOpusMp4.indexOf('-c:v') + 1] === 'copy'
    && mergeOpusMp4[mergeOpusMp4.indexOf('-c:a') + 1] === 'aac'
    && mergeOpusMp4[mergeOpusMp4.indexOf('-b:a') + 1] === '192k'
    && mergeOpusMp4.includes('+faststart'),
    mergeOpusMp4.join(' '));

  const mergeOpusMkv = ffmpegHelper.buildMergeArgs({ videoFile: 'v.webm', audioFile: 'a.webm', outputFile: 'out.mkv', container: 'mkv', audioCodec: 'opus' });
  check('MKV + Opus 合并直接全无损 copy',
    mergeOpusMkv[mergeOpusMkv.indexOf('-c:a') + 1] === 'copy' && !mergeOpusMkv.includes('+faststart'),
    mergeOpusMkv.join(' '));

  // 自动安装去重测试
  if (REAL_FFMPEG) {
    let installedPath = '';
    let installCalls = 0;
    const mockApp = {
      tools: { resolve: (name) => (name === 'ffmpeg' ? installedPath : '') },
      async installTool(name) {
        installCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        if (name === 'ffmpeg') installedPath = REAL_FFMPEG;
        return { name, version: '8.0.0', path: REAL_FFMPEG };
      }
    };
    const ensurer = ffmpegHelper.createFfmpegEnsurer(mockApp);
    const updates1 = [];
    const updates2 = [];
    const [p1, p2] = await Promise.all([
      ensurer.ensure({ update: (u) => updates1.push(u), throwIfCanceled() {} }),
      ensurer.ensure({ update: (u) => updates2.push(u), throwIfCanceled() {} })
    ]);
    check('并发缺 FFmpeg 时只自动安装一次并给两个任务返回可用路径',
      installCalls === 1 && p1 === REAL_FFMPEG && p2 === REAL_FFMPEG
      && updates1.some((u) => /FFmpeg.*自动安装/.test(u.text || '')),
      JSON.stringify({ installCalls, p1, p2, updates1 }));
  }

  const failEnsurer = ffmpegHelper.createFfmpegEnsurer({
    tools: { resolve: () => '' },
    async installTool() { throw new Error('模拟网络离线'); }
  });
  const installErr = await rejection(failEnsurer.ensure({ update() {}, throwIfCanceled() {} }));
  check('自动安装 FFmpeg 失败时抛出 TOOL_MISSING（toolName=ffmpeg）',
    installErr && installErr.code === 'TOOL_MISSING' && installErr.toolName === 'ffmpeg' && /模拟网络离线/.test(installErr.message),
    installErr && `${installErr.code} ${installErr.toolName} ${installErr.message}`);
}

function makeFixture(args, outPath) {
  const r = spawnSync(REAL_FFMPEG, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', ...args, outPath], {
    encoding: 'utf8', windowsHide: true, timeout: 20000
  });
  if (r.status !== 0) throw new Error(`生成测试媒体失败 ${outPath}: ${r.stderr}`);
  return outPath;
}

async function testRealFfmpegDownloadFlows() {
  if (!REAL_FFMPEG) {
    console.log('3. 跳过真实 FFmpeg 端到端下载合并测试（本机未找到 ffmpeg）');
    return;
  }
  console.log('3. 真实 FFmpeg 下载、合并与无声兜底全链路测试');

  const fixturesDir = path.join(TMP, 'fixtures');
  fs.mkdirSync(fixturesDir, { recursive: true });
  const fxVideoOnly = makeFixture(['-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=1:r=24', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'], path.join(fixturesDir, 'video-only.mp4'));
  const fxAudioAac = makeFixture(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac', '-b:a', '128k'], path.join(fixturesDir, 'audio-aac.m4a'));
  const fxAudioOpus = makeFixture(['-f', 'lavfi', '-i', 'sine=frequency=520:duration=1', '-c:a', 'libopus', '-b:a', '96k'], path.join(fixturesDir, 'audio-opus.webm'));
  const fxMergedAac = makeFixture(['-i', fxVideoOnly, '-i', fxAudioAac, '-c', 'copy'], path.join(fixturesDir, 'merged-aac.mp4'));
  const fxMergedOpusMp4 = makeFixture(['-i', fxVideoOnly, '-i', fxAudioOpus, '-c:v', 'copy', '-c:a', 'copy', '-strict', '-2'], path.join(fixturesDir, 'merged-opus.mp4'));

  // 假 yt-dlp 脚本：根据视频 id 模拟各种现实故障与正常场景
  const FAKE_YTDLP = path.join(TMP, 'fake-ytdlp-298.js');
  const LOG_FILE = path.join(TMP, 'calls-298.log');
  fs.writeFileSync(FAKE_YTDLP, String.raw`'use strict';
const fs = require('fs');
const path = require('path');
const T = { progress: '[zc-progress]', info: '[zc-info]', file: '[zc-file]', stage: '[zc-stage]' };
const FX = ${JSON.stringify({ fxVideoOnly, fxAudioAac, fxAudioOpus, fxMergedAac, fxMergedOpusMp4 })};
const LOG = ${JSON.stringify(LOG_FILE)};
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? String(args[i + 1] || '') : ''; };
const pv = (prefix) => { for (let i = 0; i < args.length - 1; i++) if (args[i] === '-P' && args[i + 1].startsWith(prefix)) return args[i + 1].slice(prefix.length); return ''; };
const home = pv('home:');
const fmt = opt('-f');
const ff = opt('--ffmpeg-location');
const url = args[args.length - 1];
const id = (/v=([\w-]{11})/.exec(url) || [])[1] || '';
fs.appendFileSync(LOG, JSON.stringify({ id, fmt, ff, isAudioExtract: args.includes('-x'), args }) + '\n');
fs.mkdirSync(home, { recursive: true });

if (id === 'okAac000001') {
  const out = path.join(home, '正常4K视频.mp4');
  fs.copyFileSync(FX.fxMergedAac, out);
  console.log(T.file + id + '|' + out);
  process.exit(0);
}
if (id === 'opusMp40001') {
  const out = path.join(home, '4K_Opus封装.mp4');
  fs.copyFileSync(FX.fxMergedOpusMp4, out);
  console.log(T.file + id + '|' + out);
  process.exit(0);
}
if (id === 'unmerged001') {
  const vOut = path.join(home, '未合并4K.f313.mp4');
  const aOut = path.join(home, '未合并4K.f140.m4a');
  fs.copyFileSync(FX.fxVideoOnly, vOut);
  fs.copyFileSync(FX.fxAudioAac, aOut);
  fs.writeFileSync(path.join(home, '未合并4K.zh-Hans.srt'), '1\n00:00:00,000 --> 00:00:01,000\n你好\n');
  console.log(T.file + id + '|' + vOut);
  console.log(T.file + id + '|' + aOut);
  process.exit(0);
}
if (id === 'muteOnly001') {
  if (fmt.startsWith('ba')) {
    const aOut = path.join(home, '补下音轨.webm');
    fs.copyFileSync(FX.fxAudioOpus, aOut);
    console.log(T.file + id + '|' + aOut);
    process.exit(0);
  }
  const vOut = path.join(home, '原本无声1080p.mp4');
  fs.copyFileSync(FX.fxVideoOnly, vOut);
  console.log(T.file + id + '|' + vOut);
  process.exit(0);
}
if (id === 'splitResc01') {
  if (fmt.includes('+')) {
    process.stderr.write('ERROR: [youtube] ' + id + ': Requested format is not available. Use --list-formats for a list of available formats\n');
    process.exit(1);
  }
  if (fmt.startsWith('ba')) {
    const aOut = path.join(home, '拆流音频.m4a');
    fs.copyFileSync(FX.fxAudioAac, aOut);
    console.log(T.file + id + '|' + aOut);
    process.exit(0);
  }
  const vOut = path.join(home, '拆流4K视频.mp4');
  fs.copyFileSync(FX.fxVideoOnly, vOut);
  console.log(T.file + id + '|' + vOut);
  process.exit(0);
}
if (id === 'trueSilent1') {
  if (fmt.startsWith('ba')) {
    process.stderr.write('ERROR: [youtube] ' + id + ': Requested format is not available.\n');
    process.exit(1);
  }
  const vOut = path.join(home, '纯无声素材.mp4');
  fs.copyFileSync(FX.fxVideoOnly, vOut);
  console.log(T.file + id + '|' + vOut);
  process.exit(0);
}
if (id === 'audioOnly01') {
  const out = path.join(home, '纯音频.m4a');
  fs.copyFileSync(FX.fxAudioAac, out);
  console.log(T.file + id + '|' + out);
  process.exit(0);
}
process.stderr.write('ERROR: unknown id ' + id + '\n');
process.exit(1);
`);

  function makeApp(root, extra) {
    return Object.assign({
      dataDir: path.join(root, 'data'),
      settings: { all: () => ({}) },
      tools: { resolve: (name) => (name === 'ffmpeg' ? REAL_FFMPEG : '') },
      requireTools() {},
      downloadDir: () => path.join(root, 'dl'),
      subDir: (name) => path.join(root, 'dl', name),
      async cookieFile() { return null; }
    }, extra || {});
  }
  function makeJob(id) {
    const ctrl = new AbortController();
    return {
      id, updates: [], ctrl, signal: ctrl.signal,
      update(p) { this.updates.push(p); },
      throwIfCanceled() { if (ctrl.signal.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORTED' }); }
    };
  }
  const fakeRunner = () => ({ exe: process.execPath, prefix: [FAKE_YTDLP], env: {}, fake: true });

  // Case 1: 正常 H.264 + AAC 成品
  {
    const d = dl.createDownloader({ app: makeApp(path.join(TMP, 'case1')), runner: fakeRunner });
    const r = await d.runItem(makeJob('j1'), dl.sanitizeItem({ id: 'okAac000001', title: '正常4K视频' }), {
      prefs: dl.prefsFrom({ codec: 'best', container: 'mp4' }), verifyMedia: true
    });
    const info = await ffmpegHelper.probe(REAL_FFMPEG, r.path);
    check('场景 1：正常 MP4（含 AAC）直接校验通过并带声音',
      fs.existsSync(r.path) && info.hasVideo && info.hasAudio && info.acodec === 'aac' && !r.warning,
      JSON.stringify({ r, info }));
  }

  // Case 2: 4K MP4 含 Opus 音轨 → 自动转为 AAC
  {
    const d = dl.createDownloader({ app: makeApp(path.join(TMP, 'case2')), runner: fakeRunner });
    const job = makeJob('j2');
    const r = await d.runItem(job, dl.sanitizeItem({ id: 'opusMp40001', title: '4K_Opus封装' }), {
      prefs: dl.prefsFrom({ codec: 'best', container: 'mp4' }), verifyMedia: true
    });
    const info = await ffmpegHelper.probe(REAL_FFMPEG, r.path);
    check('场景 2：MP4 含 Opus 音轨自动转 AAC（视频无损直拷），保证各播放器有声',
      fs.existsSync(r.path) && info.hasVideo && info.hasAudio && info.acodec === 'aac'
      && job.updates.some((u) => /AAC/.test(String(u.text || ''))),
      JSON.stringify({ info, texts: job.updates.map((u) => u.text) }));
  }

  // Case 3: yt-dlp 输出未合并的 2 个文件（.f313.mp4 + .f140.m4a）+ 字幕
  {
    const d = dl.createDownloader({ app: makeApp(path.join(TMP, 'case3')), runner: fakeRunner });
    const job = makeJob('j3');
    const r = await d.runItem(job, dl.sanitizeItem({ id: 'unmerged001', title: '未合并4K' }), {
      prefs: dl.prefsFrom({ codec: 'best', container: 'mp4', subtitles: true }), verifyMedia: true
    });
    const info = await ffmpegHelper.probe(REAL_FFMPEG, r.path);
    check('场景 3：yt-dlp 输出未合并双文件自动 FFmpeg 合成单个有声 MP4，并保留字幕与干净文件名',
      path.basename(r.path) === '未合并4K.mp4'
      && info.hasVideo && info.hasAudio && info.acodec === 'aac'
      && r.files.some((f) => path.basename(f) === '未合并4K.zh-Hans.srt')
      && fs.existsSync(r.files[1]),
      JSON.stringify({ files: r.files, info }));
  }

  // Case 4: yt-dlp 仅产出无声视频 → 自动补下最佳音轨（Opus）并合并且转 AAC 进 MP4
  {
    const d = dl.createDownloader({ app: makeApp(path.join(TMP, 'case4')), runner: fakeRunner });
    const job = makeJob('j4');
    const r = await d.runItem(job, dl.sanitizeItem({ id: 'muteOnly001', title: '原本无声1080p' }), {
      prefs: dl.prefsFrom({ codec: 'avc', container: 'mp4' }), verifyMedia: true
    });
    const info = await ffmpegHelper.probe(REAL_FFMPEG, r.path);
    check('场景 4：成品无声时自动补下音轨并由 FFmpeg 合并为带 AAC 声音的 MP4',
      fs.existsSync(r.path) && info.hasVideo && info.hasAudio && info.acodec === 'aac'
      && job.updates.some((u) => /缺少音轨/.test(String(u.text || ''))),
      JSON.stringify({ r, info, texts: job.updates.map((u) => u.text) }));
  }

  // Case 5: 所有单次 bv*+ba/b 线路都报格式不可用 → 跨客户端拆流下载视频 + 音频并自动 FFmpeg 合并
  {
    const d = dl.createDownloader({ app: makeApp(path.join(TMP, 'case5')), runner: fakeRunner });
    const job = makeJob('j5');
    const r = await d.runItem(job, dl.sanitizeItem({ id: 'splitResc01', title: '拆流4K视频' }), {
      prefs: dl.prefsFrom({ codec: 'best', container: 'mp4' }), verifyMedia: true
    });
    const info = await ffmpegHelper.probe(REAL_FFMPEG, r.path);
    check('场景 5：单线路无配对格式时自动拆流下载视频与音频并 FFmpeg 合并为有声成品',
      fs.existsSync(r.path) && info.hasVideo && info.hasAudio && info.acodec === 'aac',
      JSON.stringify({ r, info }));
  }

  // Case 6: 视频源本身确实不含音轨 → 交付原视频并附明确 warning
  {
    const d = dl.createDownloader({ app: makeApp(path.join(TMP, 'case6')), runner: fakeRunner });
    const r = await d.runItem(makeJob('j6'), dl.sanitizeItem({ id: 'trueSilent1', title: '纯无声素材' }), {
      prefs: dl.prefsFrom({ codec: 'best', container: 'mp4' }), verifyMedia: true
    });
    check('场景 6：视频源本身不含音轨时交付视频并明确提示原因',
      fs.existsSync(r.path) && /不包含音轨/.test(String(r.warning || '')),
      JSON.stringify(r));
  }

  // Case 7: 真实运行路径（fake: false）缺少 FFmpeg → 自动安装（并发去重）+ 传 --ffmpeg-location + 输出有声视频
  {
    let readyFfmpeg = '';
    let installCount = 0;
    const autoApp = makeApp(path.join(TMP, 'case7'), {
      tools: { resolve: (name) => (name === 'ffmpeg' ? readyFfmpeg : (name === 'yt-dlp' ? process.execPath : '')) },
      requireTools(names) {
        if (names.includes('ffmpeg')) throw new Error('应走自动安装 FFmpeg，不应在 requireTools 提前阻断');
      },
      async installTool(name) {
        installCount += 1;
        await new Promise((r) => setTimeout(r, 30));
        if (name === 'ffmpeg') readyFfmpeg = REAL_FFMPEG;
        return { name, version: '8.0.0', path: REAL_FFMPEG };
      }
    });
    const realLikeRunner = () => ({ exe: process.execPath, prefix: [FAKE_YTDLP], env: {}, fake: false });
    const d = dl.createDownloader({ app: autoApp, runner: realLikeRunner });
    const [rA, rB] = await Promise.all([
      d.runItem(makeJob('j7a'), dl.sanitizeItem({ id: 'okAac000001', title: '并发A' }), { prefs: dl.prefsFrom({}) }),
      d.runItem(makeJob('j7b'), dl.sanitizeItem({ id: 'muteOnly001', title: '并发B' }), { prefs: dl.prefsFrom({}) })
    ]);
    const calls = fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const recent = calls.slice(-3);
    const infoB = await ffmpegHelper.probe(REAL_FFMPEG, rB.path);
    check('场景 7：缺 FFmpeg 时并发去重自动安装并把 --ffmpeg-location 传给 yt-dlp，双任务均输出有声视频',
      installCount === 1
      && fs.existsSync(rA.path) && fs.existsSync(rB.path)
      && infoB.hasVideo && infoB.hasAudio && infoB.acodec === 'aac'
      && recent.every((c) => c.ff === REAL_FFMPEG),
      JSON.stringify({ installCount, infoB, ffs: recent.map((c) => c.ff) }));
  }

  // Case 8: 缺 FFmpeg 且自动安装失败 → 报 TOOL_MISSING，绝不调用 yt-dlp 产出无声视频
  {
    const beforeLines = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').length : 0;
    const failApp = makeApp(path.join(TMP, 'case8'), {
      tools: { resolve: () => '' },
      requireTools() {},
      async installTool() { throw new Error('市场不可达'); }
    });
    const d = dl.createDownloader({ app: failApp, runner: () => ({ exe: process.execPath, prefix: [FAKE_YTDLP], env: {}, fake: false }) });
    const err = await rejection(d.runItem(makeJob('j8'), dl.sanitizeItem({ id: 'muteOnly001', title: '不能静默无声' }), { prefs: dl.prefsFrom({}) }));
    const afterLines = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').length : 0;
    check('场景 8：FFmpeg 自动安装失败时立即抛 TOOL_MISSING 且绝不调用 yt-dlp',
      err && err.code === 'TOOL_MISSING' && err.toolName === 'ffmpeg' && afterLines === beforeLines,
      JSON.stringify({ err: err && `${err.code} ${err.toolName} ${err.message}`, beforeLines, afterLines }));
  }

  // Case 9: 仅音频模式正常工作
  {
    const d = dl.createDownloader({ app: makeApp(path.join(TMP, 'case9')), runner: fakeRunner });
    const r = await d.runItem(makeJob('j9'), dl.sanitizeItem({ id: 'audioOnly01', title: '纯音频' }), {
      prefs: dl.prefsWithQuality(dl.prefsFrom({ audioFormat: 'm4a' }), 'audio'), verifyMedia: true
    });
    const info = await ffmpegHelper.probe(REAL_FFMPEG, r.path);
    check('场景 9：仅音频（M4A）模式正常下载不受视频校验影响',
      fs.existsSync(r.path) && !info.hasVideo && info.hasAudio, JSON.stringify({ r, info }));
  }
}

(async () => {
  try {
    testFormatSelectors();
    await testFfmpegHelpers();
    await testRealFfmpegDownloadFlows();
  } catch (err) {
    failed += 1;
    console.log('  ✗ 未捕获异常: ' + (err && err.stack));
  } finally {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})();
