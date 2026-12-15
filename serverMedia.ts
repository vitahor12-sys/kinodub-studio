import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createGunzip, gunzipSync } from 'node:zlib';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const __dirnameCompat = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';
const EXE_EXT = IS_WIN ? '.exe' : '';
const RUNTIME_BIN_DIR = path.join(os.tmpdir(), 'kinodub-bin');
const RUNTIME_FFMPEG_PATH = path.join(RUNTIME_BIN_DIR, `ffmpeg${EXE_EXT}`);

export interface MediaProbeInfo {
  durationSeconds: number;
  width: number;
  height: number;
  hasAudio: boolean;
}

export interface ServerExportSegment {
  id: string;
  startTime: number;
  endTime: number;
  translatedText: string;
  serverAudioId?: string;
  audioBase64?: string;
}

let verifiedFfmpegPath: string | null = null;
let ffmpegInitPromise: Promise<string> | null = null;

function isCandidateFile(filePath: string): boolean {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 100_000) return false;
    if (!IS_WIN) {
      try {
        fs.chmodSync(filePath, 0o755);
      } catch {
        // ignore chmod errors on read-only paths
      }
    }
    return true;
  } catch {
    return false;
  }
}

function collectFfmpegCandidates(): string[] {
  const candidates: string[] = [];

  if (process.env.FFMPEG_PATH) {
    candidates.push(process.env.FFMPEG_PATH);
  }

  candidates.push(RUNTIME_FFMPEG_PATH);

  try {
    const staticBin = require('ffmpeg-static') as string | null;
    if (staticBin) candidates.push(staticBin);
  } catch {
    // ignore if ffmpeg-static unavailable
  }

  try {
    const installer = require('@ffmpeg-installer/ffmpeg') as { path?: string } | null;
    if (installer?.path) candidates.push(installer.path);
  } catch {
    // ignore if @ffmpeg-installer/ffmpeg unavailable
  }

  const platArch = `${process.platform}-${process.arch}`;
  try {
    const archPkg = require(`@ffmpeg-installer/${platArch}`) as { path?: string } | null;
    if (archPkg?.path) candidates.push(archPkg.path);
  } catch {
    // ignore if platform-specific installer package unavailable
  }

  const roots = [process.cwd(), __dirnameCompat, path.resolve(__dirnameCompat, '..')];
  for (const root of roots) {
    candidates.push(
      path.join(root, 'node_modules', 'ffmpeg-static', `ffmpeg${EXE_EXT}`),
      path.join(root, 'node_modules', '@ffmpeg-installer', platArch, `ffmpeg${EXE_EXT}`),
      path.join(root, 'node_modules', '@ffmpeg-installer', 'win32-x64', 'ffmpeg.exe'),
      path.join(root, 'node_modules', '@ffmpeg-installer', 'linux-x64', 'ffmpeg'),
      path.join(root, 'node_modules', '@ffmpeg-installer', 'linux-arm64', 'ffmpeg')
    );
  }

  if (IS_WIN) {
    candidates.push(
      'C:\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
      ...(process.env.LOCALAPPDATA
        ? [path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe')]
        : [])
    );
  } else {
    candidates.push('/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/bin/ffmpeg');
  }

  if (process.env.PATH) {
    for (const dir of process.env.PATH.split(path.delimiter)) {
      if (dir) candidates.push(path.join(dir, `ffmpeg${EXE_EXT}`));
    }
  }

  return [...new Set(candidates)];
}

async function verifyRunnableBinary(binPath: string): Promise<boolean> {
  if (!isCandidateFile(binPath)) return false;
  for (let attempt = 0; attempt < (IS_WIN ? 3 : 1); attempt++) {
    try {
      await execFileAsync(binPath, ['-version'], {
        timeout: 6000,
        maxBuffer: 512 * 1024,
        windowsHide: true,
      });
      return true;
    } catch {
      if (IS_WIN && attempt < 2) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      return false;
    }
  }
  return false;
}

async function moveFileWithRetry(srcPath: string, destPath: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 4) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      throw err;
    }
  }
}

function extractTarFile(tarBuffer: Buffer, targetSuffix: string): Buffer | null {
  let offset = 0;
  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;

    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const rawPrefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const fullName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const sizeOctal = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const fileSize = sizeOctal ? parseInt(sizeOctal, 8) : 0;
    const typeFlag = header[156];

    const dataStart = offset + 512;
    const paddedSize = Math.ceil(fileSize / 512) * 512;

    if ((typeFlag === 0 || typeFlag === 48) && fileSize > 100_000 && fullName.endsWith(targetSuffix)) {
      return tarBuffer.subarray(dataStart, dataStart + fileSize);
    }

    offset = dataStart + paddedSize;
  }
  return null;
}

async function downloadRuntimeFfmpeg(): Promise<string> {
  fs.mkdirSync(RUNTIME_BIN_DIR, { recursive: true });
  const tmpOut = path.join(RUNTIME_BIN_DIR, `ffmpeg.${process.pid}.tmp${EXE_EXT}`);
  const plat = process.platform;
  const arch = process.arch;

  const errors: string[] = [];

  // Source 1: ffmpeg-static GitHub release (.gz)
  const githubUrl = `https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-${plat}-${arch}.gz`;
  try {
    const res = await fetch(githubUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status}`);
    }
    await pipeline(
      Readable.fromWeb(res.body as unknown as Parameters<typeof Readable.fromWeb>[0]),
      createGunzip(),
      fs.createWriteStream(tmpOut)
    );
    if (!IS_WIN) fs.chmodSync(tmpOut, 0o755);
    if (await verifyRunnableBinary(tmpOut)) {
      await moveFileWithRetry(tmpOut, RUNTIME_FFMPEG_PATH);
      if (await verifyRunnableBinary(RUNTIME_FFMPEG_PATH)) {
        return RUNTIME_FFMPEG_PATH;
      }
    }
    throw new Error('Downloaded binary failed -version check');
  } catch (err) {
    try {
      fs.unlinkSync(tmpOut);
    } catch {
      // ignore cleanup error
    }
    errors.push(`GitHub (${err instanceof Error ? err.message : String(err)})`);
  }

  // Source 2: npm registry tarball (@ffmpeg-installer/win32-x64, linux-x64, etc.)
  const pkgSuffix = `${plat}-${arch}`;
  const npmUrl = `https://registry.npmjs.org/@ffmpeg-installer/${pkgSuffix}/-/${pkgSuffix}-4.1.0.tgz`;
  try {
    const res = await fetch(npmUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const tgzBuf = Buffer.from(await res.arrayBuffer());
    const tarBuf = gunzipSync(tgzBuf);
    const binBuf = extractTarFile(tarBuf, `/ffmpeg${EXE_EXT}`);
    if (!binBuf) {
      throw new Error(`FFmpeg binary entry (/ffmpeg${EXE_EXT}) missing in npm tarball`);
    }
    fs.writeFileSync(tmpOut, binBuf);
    if (!IS_WIN) fs.chmodSync(tmpOut, 0o755);
    if (await verifyRunnableBinary(tmpOut)) {
      await moveFileWithRetry(tmpOut, RUNTIME_FFMPEG_PATH);
      if (await verifyRunnableBinary(RUNTIME_FFMPEG_PATH)) {
        return RUNTIME_FFMPEG_PATH;
      }
    }
    throw new Error('Extracted npm binary failed -version check');
  } catch (err) {
    try {
      fs.unlinkSync(tmpOut);
    } catch {
      // ignore cleanup error
    }
    errors.push(`npm (${err instanceof Error ? err.message : String(err)})`);
  }

  throw new Error(`Unable to provision FFmpeg binary on server (${errors.join('; ')}).`);
}

export async function ensureFfmpegBinary(): Promise<string> {
  if (verifiedFfmpegPath && isCandidateFile(verifiedFfmpegPath)) {
    return verifiedFfmpegPath;
  }
  verifiedFfmpegPath = null;

  if (!ffmpegInitPromise) {
    ffmpegInitPromise = (async () => {
      for (const candidate of collectFfmpegCandidates()) {
        if (await verifyRunnableBinary(candidate)) {
          verifiedFfmpegPath = candidate;
          return candidate;
        }
      }

      const downloaded = await downloadRuntimeFfmpeg();
      verifiedFfmpegPath = downloaded;
      return downloaded;
    })().finally(() => {
      ffmpegInitPromise = null;
    });
  }

  return ffmpegInitPromise;
}

export function resolveFfmpegBinary(): string {
  for (const binPath of collectFfmpegCandidates()) {
    if (isCandidateFile(binPath)) {
      return binPath;
    }
  }
  return RUNTIME_FFMPEG_PATH;
}

export async function probeMediaFile(
  ffmpegBin: string,
  filePath: string
): Promise<MediaProbeInfo> {
  let stderrText = '';
  try {
    const res = await execFileAsync(ffmpegBin, ['-hide_banner', '-i', filePath], {
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    stderrText = `${res.stdout || ''}\n${res.stderr || ''}`;
  } catch (err: unknown) {
    const execErr = err as { stderr?: string; stdout?: string; code?: string };
    if (execErr.code === 'ENOENT') {
      verifiedFfmpegPath = null;
      throw err;
    }
    stderrText = `${execErr.stdout || ''}\n${execErr.stderr || ''}`;
  }

  let durationSeconds = 0;
  const durMatch = stderrText.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (durMatch) {
    const hrs = Number(durMatch[1] || 0);
    const mins = Number(durMatch[2] || 0);
    const secs = Number(durMatch[3] || 0);
    durationSeconds = hrs * 3600 + mins * 60 + secs;
  }

  let width = 1280;
  let height = 720;
  const videoMatch = stderrText.match(/Stream #[^\n]*Video:[^\n]*?,\s*(\d{2,5})x(\d{2,5})\b/);
  if (videoMatch) {
    width = Number(videoMatch[1] || 1280);
    height = Number(videoMatch[2] || 720);
  }

  const hasAudio = /Stream #[^\n]*Audio:/i.test(stderrText);

  return {
    durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
    width,
    height,
    hasAudio,
  };
}

export async function extractAnalysisChunk(
  ffmpegBin: string,
  srcPath: string,
  startSec: number,
  durationSec: number,
  hasAudio: boolean,
  outPath: string,
  fps = 2
): Promise<void> {
  const safeFps = Math.max(1, Math.min(4, Math.round(fps)));
  const args = [
    '-y',
    '-ss',
    startSec.toFixed(3),
    '-t',
    durationSec.toFixed(3),
    '-i',
    srcPath,
    '-vf',
    `scale='min(640,iw)':-2,fps=${safeFps}`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '30',
    '-pix_fmt',
    'yuv420p',
    ...(hasAudio ? ['-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '44100'] : ['-an']),
    '-movflags',
    '+faststart',
    outPath,
  ];

  await execFileAsync(ffmpegBin, args, {
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
}

export async function extractGapRecoveryClip(
  ffmpegBin: string,
  srcPath: string,
  startSec: number,
  durationSec: number,
  hasAudio: boolean,
  outPath: string
): Promise<void> {
  const args = [
    '-y',
    '-ss',
    startSec.toFixed(3),
    '-t',
    durationSec.toFixed(3),
    '-i',
    srcPath,
    '-vf',
    `scale='min(480,iw)':-2,fps=2`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '29',
    '-pix_fmt',
    'yuv420p',
    ...(hasAudio
      ? [
          '-af',
          'highpass=f=80,dynaudnorm=f=150:g=15',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-ac',
          '2',
          '-ar',
          '44100',
        ]
      : ['-an']),
    '-movflags',
    '+faststart',
    outPath,
  ];

  await execFileAsync(ffmpegBin, args, {
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
}

function timeStretchMonoPcm(input: Float32Array, sampleRate: number, rate: number): Float32Array {
  if (rate <= 1.02 || input.length < 2048) {
    return input;
  }

  const winSize = Math.min(1024, Math.max(256, Math.round(sampleRate * 0.042)));
  const hs = Math.floor(winSize / 4);
  const ha = Math.max(1, Math.round(hs * rate));
  const searchRadius = Math.floor(hs / 2);

  const outLen = Math.max(winSize, Math.round(input.length / rate));
  const output = new Float32Array(outLen);
  const norm = new Float32Array(outLen);

  const hann = new Float32Array(winSize);
  for (let i = 0; i < winSize; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (winSize - 1)));
  }

  for (let i = 0; i < Math.min(winSize, outLen, input.length); i++) {
    output[i] += input[i] * hann[i];
    norm[i] += hann[i];
  }

  let outPos = hs;
  let inPos = ha;

  while (outPos + winSize <= outLen && inPos + winSize + searchRadius < input.length) {
    let bestOffset = 0;
    let bestCorr = -Infinity;
    const compareLen = Math.min(hs, winSize);

    for (let delta = -searchRadius; delta <= searchRadius; delta += 4) {
      const candStart = inPos + delta;
      if (candStart < 0 || candStart + winSize >= input.length) continue;

      let corr = 0;
      for (let j = 0; j < compareLen; j += 2) {
        corr += output[outPos + j] * input[candStart + j];
      }
      if (corr > bestCorr) {
        bestCorr = corr;
        bestOffset = delta;
      }
    }

    const chosenIn = Math.max(0, Math.min(input.length - winSize, inPos + bestOffset));
    for (let i = 0; i < winSize; i++) {
      output[outPos + i] += input[chosenIn + i] * hann[i];
      norm[outPos + i] += hann[i];
    }

    outPos += hs;
    inPos += ha;
  }

  for (let i = 0; i < outLen; i++) {
    if (norm[i] > 1e-4) {
      output[i] /= norm[i];
    }
  }

  return output;
}

function parseWavPcm16Mono(wavBuffer: Buffer): { sampleRate: number; pcm: Float32Array } | null {
  if (wavBuffer.length < 44) return null;
  if (wavBuffer.toString('ascii', 0, 4) !== 'RIFF' || wavBuffer.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }

  let offset = 12;
  let sampleRate = 24000;
  let numChannels = 1;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.toString('ascii', offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;

    if (chunkId === 'fmt ' && bodyStart + 16 <= wavBuffer.length) {
      numChannels = wavBuffer.readUInt16LE(bodyStart + 2);
      sampleRate = wavBuffer.readUInt32LE(bodyStart + 4);
      bitsPerSample = wavBuffer.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataStart = bodyStart;
      dataSize = Math.min(chunkSize, Math.max(0, wavBuffer.length - bodyStart));
      break;
    }

    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataStart < 0 || dataSize <= 0 || bitsPerSample !== 16) {
    return null;
  }

  const frameBytes = Math.max(1, numChannels) * 2;
  const frameCount = Math.floor(dataSize / frameBytes);
  const pcm = new Float32Array(frameCount);

  for (let i = 0; i < frameCount; i++) {
    const sampleOffset = dataStart + i * frameBytes;
    const raw = wavBuffer.readInt16LE(sampleOffset);
    pcm[i] = raw / 32768;
  }

  return { sampleRate, pcm };
}

function resampleMonoLinear(input: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (srcRate === dstRate || input.length < 2) return input;
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[Math.min(input.length - 1, idx)];
    const s1 = input[Math.min(input.length - 1, idx + 1)];
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

export async function buildServerMasterWavFile(
  outWavPath: string,
  totalDurationSeconds: number,
  segments: ServerExportSegment[],
  ttsCacheDir: string,
  onProgress?: (pct: number) => void
): Promise<void> {
  const sampleRate = 24000;
  const sorted = [...segments]
    .filter((s) => Boolean(s.serverAudioId || s.audioBase64))
    .sort((a, b) => a.startTime - b.startTime);

  const maxSegEnd = sorted.reduce((m, s) => Math.max(m, s.endTime), 0);
  const totalSeconds = totalDurationSeconds > 0 ? totalDurationSeconds : Math.max(maxSegEnd, 1);
  const totalSamples = Math.max(sampleRate, Math.ceil(totalSeconds * sampleRate));
  const dataLength = totalSamples * 2;

  const fd = fs.openSync(outWavPath, 'w+');
  try {
    // Write 44-byte RIFF header
    const header = Buffer.alloc(44);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(Math.min(0xffffffff, 36 + dataLength), 4);
    header.write('WAVE', 8, 'ascii');
    header.write('fmt ', 12, 'ascii');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(1, 22); // Mono
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(Math.min(0xffffffff, dataLength), 40);
    fs.writeSync(fd, header, 0, 44, 0);

    // Zero-fill PCM payload in 1 MB chunks (~1 MB RAM regardless of 2h-4h duration)
    const zeroChunk = Buffer.alloc(1024 * 1024);
    let written = 0;
    while (written < dataLength) {
      const toWrite = Math.min(zeroChunk.length, dataLength - written);
      fs.writeSync(fd, zeroChunk, 0, toWrite, 44 + written);
      written += toWrite;
    }

    for (let i = 0; i < sorted.length; i++) {
      const seg = sorted[i];
      let wavBuf: Buffer | null = null;
      if (seg.serverAudioId) {
        const cachedPath = path.join(ttsCacheDir, `${seg.serverAudioId}.wav`);
        if (fs.existsSync(cachedPath)) {
          wavBuf = fs.readFileSync(cachedPath);
        }
      }
      if (!wavBuf && seg.audioBase64) {
        wavBuf = Buffer.from(seg.audioBase64, 'base64');
      }
      if (!wavBuf) continue;

      const parsed = parseWavPcm16Mono(wavBuf);
      if (!parsed || parsed.pcm.length === 0) continue;

      const clipPcm =
        parsed.sampleRate === sampleRate
          ? parsed.pcm
          : resampleMonoLinear(parsed.pcm, parsed.sampleRate, sampleRate);
      const clipDuration = clipPcm.length / sampleRate;

      const startAt = Math.max(0, Math.min(seg.startTime, Math.max(0, totalSeconds - 0.35)));
      const nextSeg = sorted[i + 1];
      const nextBoundary = nextSeg ? Math.min(totalSeconds, nextSeg.startTime - 0.05) : totalSeconds;
      const comfortBoundary = nextSeg
        ? Math.max(seg.endTime, Math.min(nextBoundary, nextSeg.startTime - 1.0))
        : totalSeconds;
      const slotEnd = Math.min(comfortBoundary, nextBoundary, totalSeconds);
      const slotWindow = Math.max(0.35, slotEnd - startAt);

      let finalPcm = clipPcm;
      if (clipDuration > slotWindow + 0.02) {
        const rate = Math.min(3.5, clipDuration / Math.max(0.25, slotWindow - 0.02));
        finalPcm = timeStretchMonoPcm(clipPcm, sampleRate, rate);
      }

      const startSample = Math.max(0, Math.min(totalSamples - 1, Math.round(startAt * sampleRate)));
      const writeSamples = Math.min(finalPcm.length, totalSamples - startSample);
      if (writeSamples <= 0) continue;

      const byteOffset = 44 + startSample * 2;
      const byteCount = writeSamples * 2;
      const existingBuf = Buffer.alloc(byteCount);
      fs.readSync(fd, existingBuf, 0, byteCount, byteOffset);

      for (let s = 0; s < writeSamples; s++) {
        const prev = existingBuf.readInt16LE(s * 2);
        const add = Math.round(Math.max(-1, Math.min(1, finalPcm[s])) * 32767);
        const mixed = Math.max(-32768, Math.min(32767, prev + add));
        existingBuf.writeInt16LE(mixed, s * 2);
      }

      fs.writeSync(fd, existingBuf, 0, byteCount, byteOffset);

      if (onProgress && i % 10 === 0) {
        onProgress(Math.round(((i + 1) / sorted.length) * 100));
      }
    }

    if (onProgress) onProgress(100);
  } finally {
    fs.closeSync(fd);
  }
}

function formatAssTimestamp(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const cs = Math.floor((safe % 1) * 100);
  return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function wrapSubtitleTextForAss(text: string, maxUnitsPerLine: number): string {
  const clean = text.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return '';

  // Use Intl.Segmenter when available so Khmer/Thai/CJK lines wrap cleanly at word boundaries
  let tokens: string[] = [];
  const SegmenterCtor = (Intl as unknown as {
    Segmenter?: new (
      locale?: string,
      options?: { granularity: 'word' | 'grapheme' }
    ) => { segment: (input: string) => Iterable<{ segment: string }> };
  }).Segmenter;

  if (typeof SegmenterCtor === 'function') {
    const seg = new SegmenterCtor(undefined, { granularity: 'word' });
    for (const part of seg.segment(clean)) {
      tokens.push(part.segment);
    }
  } else {
    tokens = clean.split(/(\s+)/);
  }

  const lines: string[] = [];
  let current = '';
  for (const token of tokens) {
    const candidate = current + token;
    if (candidate.trim().length > maxUnitsPerLine && current.trim().length > 0) {
      lines.push(current.trim());
      current = token.trimStart();
    } else {
      current = candidate;
    }
  }
  if (current.trim().length > 0) {
    lines.push(current.trim());
  }

  return lines.join('\\N').replace(/\{/g, '(').replace(/\}/g, ')');
}

export function generateAssSubtitleFile(
  assPath: string,
  srcWidth: number,
  srcHeight: number,
  segments: ServerExportSegment[],
  subtitleScale = 1
): { exportWidth: number; exportHeight: number } {
  const maxDim = 1280;
  const longest = Math.max(srcWidth || 1280, srcHeight || 720);
  const scale = longest > maxDim ? maxDim / longest : 1;
  const rawW = Math.max(320, Math.round((srcWidth || 1280) * scale));
  const rawH = Math.max(180, Math.round((srcHeight || 720) * scale));
  const exportWidth = rawW - (rawW % 2);
  const exportHeight = rawH - (rawH % 2);

  const isPortrait = exportHeight > exportWidth;
  const clampedScale = Math.max(0.45, Math.min(1.25, subtitleScale));
  const baseFont = isPortrait
    ? Math.max(18, Math.round(exportWidth * 0.044))
    : Math.max(20, Math.round(exportHeight * 0.042));
  const fontSize = Math.max(12, Math.round(baseFont * clampedScale));
  const marginV = Math.max(16, Math.round(exportHeight * 0.055));
  const marginH = Math.max(20, Math.round(exportWidth * (isPortrait ? 0.07 : 0.09)));

  const usableWidthPx = exportWidth - marginH * 2;
  const approxCharWidth = Math.max(8, fontSize * 0.52);
  const maxUnitsPerLine = Math.max(18, Math.floor(usableWidthPx / approxCharWidth));

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${exportWidth}`,
    `PlayResY: ${exportHeight}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,Noto Sans,${fontSize},&H00F8FAFC,&H000000FF,&H660B0F17,&H880B0F17,1,0,0,0,100,100,0,0,3,${Math.max(4, Math.round(fontSize * 0.25))},0,2,${marginH},${marginH},${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const sorted = [...segments]
    .filter((s) => Boolean(s.translatedText && s.translatedText.trim()))
    .sort((a, b) => a.startTime - b.startTime);

  const events: string[] = [];
  for (const seg of sorted) {
    const startStr = formatAssTimestamp(seg.startTime);
    const endStr = formatAssTimestamp(Math.max(seg.startTime + 0.2, seg.endTime));
    const wrapped = wrapSubtitleTextForAss(seg.translatedText, maxUnitsPerLine);
    if (!wrapped) continue;
    events.push(`Dialogue: 0,${startStr},${endStr},Default,,0,0,0,,${wrapped}`);
  }

  fs.writeFileSync(assPath, `${header.join('\n')}\n${events.join('\n')}\n`, 'utf8');
  return { exportWidth, exportHeight };
}

export async function runServerMp4Export(options: {
  ffmpegBin: string;
  sourceVideoPath: string;
  masterVoiceWavPath: string;
  assSubtitlePath: string;
  outputMp4Path: string;
  exportWidth: number;
  exportHeight: number;
  totalDurationSeconds: number;
  hasSourceAudio: boolean;
  originalVolume: number;
  voiceoverVolume: number;
  onProgress: (pct: number) => void;
}): Promise<void> {
  const {
    ffmpegBin,
    sourceVideoPath,
    masterVoiceWavPath,
    assSubtitlePath,
    outputMp4Path,
    exportWidth,
    exportHeight,
    totalDurationSeconds,
    hasSourceAudio,
    originalVolume,
    voiceoverVolume,
    onProgress,
  } = options;

  const escapedAss = assSubtitlePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
  const origVol = Math.max(0, Math.min(1, originalVolume));
  const dubVol = Math.max(0, Math.min(1.5, voiceoverVolume));

  const videoFilter = `scale=${exportWidth}:${exportHeight},ass='${escapedAss}'`;
  const useOrigAudio = hasSourceAudio && origVol > 0.001;

  const filterComplex = useOrigAudio
    ? `[0:v]${videoFilter}[vout];[0:a]volume=${origVol.toFixed(3)}[orig];[1:a]volume=${dubVol.toFixed(3)}[dub];[orig][dub]amix=inputs=2:duration=first:dropout_transition=0,volume=2.0[aout]`
    : `[0:v]${videoFilter}[vout];[1:a]volume=${dubVol.toFixed(3)}[aout]`;

  const args = [
    '-y',
    '-i',
    sourceVideoPath,
    '-i',
    masterVoiceWavPath,
    '-filter_complex',
    filterComplex,
    '-map',
    '[vout]',
    '-map',
    '[aout]',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '22',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-movflags',
    '+faststart',
    '-shortest',
    '-progress',
    'pipe:1',
    '-nostats',
    outputMp4Path,
  ];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderrTail = '';

    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      const match = text.match(/out_time_us=(\d+)/) || text.match(/out_time_ms=(\d+)/);
      if (match && totalDurationSeconds > 0) {
        const currentSec = Number(match[1]) / 1_000_000;
        const pct = Math.max(1, Math.min(99, Math.round((currentSec / totalDurationSeconds) * 100)));
        onProgress(pct);
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2500);
    });

    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (code === 0) {
        onProgress(100);
        resolve();
      } else {
        reject(new Error(`FFmpeg exited with code ${code}: ${stderrTail.trim()}`));
      }
    });
  });
}
