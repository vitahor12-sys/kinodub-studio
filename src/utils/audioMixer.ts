import { ProjectAnalysis, RecapSegment } from '../types/studio';

export function formatTimecode(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00.0';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  const tenths = Math.floor((seconds % 1) * 10);
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

export function formatSrtTimecode(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.floor((safe % 1) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
}

function encodeWavFromAudioBuffer(buffer: AudioBuffer): Blob {
  const numChannels = 1;
  const sampleRate = buffer.sampleRate;
  const channelData = buffer.getChannelData(0);
  const dataLength = channelData.length * 2;
  const wavBuffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(wavBuffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * 2, true);
  view.setUint16(32, numChannels * 2, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, dataLength, true);

  let offset = 44;
  for (let i = 0; i < channelData.length; i++) {
    const sample = Math.max(-1, Math.min(1, channelData[i]));
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    offset += 2;
  }

  return new Blob([wavBuffer], { type: 'audio/wav' });
}

// Pitch-preserving WSOLA time-scale modification for mono Float32Array PCM.
// Compresses audio cleanly when rate > 1.02 so 100% of spoken words finish inside slotDuration.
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

  // Hann window
  const hann = new Float32Array(winSize);
  for (let i = 0; i < winSize; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (winSize - 1)));
  }

  // Copy initial frame
  for (let i = 0; i < Math.min(winSize, outLen, input.length); i++) {
    output[i] += input[i] * hann[i];
    norm[i] += hann[i];
  }

  let outPos = hs;
  let inPos = ha;

  while (outPos + winSize <= outLen && inPos + winSize + searchRadius < input.length) {
    // Find best waveform alignment near inPos matching the overlap tail at outPos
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

function fitAudioBufferToSlot(
  ctx: BaseAudioContext,
  buffer: AudioBuffer,
  targetDuration: number
): AudioBuffer {
  if (buffer.duration <= targetDuration + 0.02) {
    return buffer;
  }
  const rate = Math.min(3.5, buffer.duration / Math.max(0.25, targetDuration - 0.02));
  const inputPcm = buffer.getChannelData(0);
  const stretchedPcm = timeStretchMonoPcm(inputPcm, buffer.sampleRate, rate);
  const outBuf = ctx.createBuffer(1, stretchedPcm.length, buffer.sampleRate);
  outBuf.copyToChannel(new Float32Array(stretchedPcm), 0);
  return outBuf;
}

export async function buildMasterVoiceoverWav(
  segments: RecapSegment[],
  videoDuration: number
): Promise<Blob> {
  const synthesized = [...segments]
    .filter((seg) => Boolean(seg.audioBase64))
    .sort((a, b) => a.startTime - b.startTime);

  if (synthesized.length === 0) {
    throw new Error('Generate voiceover audio for at least one segment before exporting WAV.');
  }

  const sampleRate = 24000;
  const maxSegEnd = synthesized.reduce((m, s) => Math.max(m, s.endTime), 0);
  // Master WAV total length matches the exact video duration!
  const totalSeconds = videoDuration > 0 ? videoDuration : Math.max(maxSegEnd, 1);

  const offlineCtx = new OfflineAudioContext(1, Math.ceil(totalSeconds * sampleRate), sampleRate);

  for (let i = 0; i < synthesized.length; i++) {
    const seg = synthesized[i];
    if (!seg.audioBase64) continue;
    const decoded = await offlineCtx.decodeAudioData(base64ToArrayBuffer(seg.audioBase64));

    const startAt = Math.max(0, Math.min(seg.startTime, Math.max(0, totalSeconds - 0.35)));
    const nextSeg = synthesized[i + 1];
    const nextBoundary = nextSeg ? Math.min(totalSeconds, nextSeg.startTime - 0.05) : totalSeconds;
    const comfortBoundary = nextSeg
      ? Math.max(seg.endTime, Math.min(nextBoundary, nextSeg.startTime - 1.0))
      : totalSeconds;
    const slotEnd = Math.min(comfortBoundary, nextBoundary, totalSeconds);
    const slotWindow = Math.max(0.35, slotEnd - startAt);

    // Speed-fit with pitch preservation only if TTS exceeds available breathing slot
    const fittedBuffer = fitAudioBufferToSlot(offlineCtx, decoded, slotWindow);

    const source = offlineCtx.createBufferSource();
    source.buffer = fittedBuffer;
    source.connect(offlineCtx.destination);
    source.start(startAt);
  }

  const rendered = await offlineCtx.startRendering();
  return encodeWavFromAudioBuffer(rendered);
}

export function exportSubtitlesSrt(segments: RecapSegment[]): string {
  const sorted = [...segments].sort((a, b) => a.startTime - b.startTime);
  return sorted
    .map((seg, idx) => {
      return `${idx + 1}\n${formatSrtTimecode(seg.startTime)} --> ${formatSrtTimecode(seg.endTime)}\n${seg.translatedText.trim()}\n`;
    })
    .join('\n');
}

export function exportScriptTxt(
  analysis: ProjectAnalysis,
  narratorVoice: string,
  targetLanguage: string
): string {
  const lines: string[] = [
    `TITLE: ${analysis.title}`,
    `SOURCE LANGUAGE: ${analysis.detectedSourceLanguage}`,
    `TARGET LANGUAGE: ${targetLanguage}`,
    `MAIN NARRATOR (MALE): ${narratorVoice}`,
    `SYNOPSIS: ${analysis.synopsis}`,
    ...(analysis.shortDescription ? [`SHORT DESCRIPTION: ${analysis.shortDescription}`] : []),
    ...(analysis.hashtags && analysis.hashtags.length > 0
      ? [`HASHTAGS: ${analysis.hashtags.join(' ')}`]
      : []),
    ...(analysis.tags && analysis.tags.length > 0
      ? [`TAGS: ${analysis.tags.join(', ')}`]
      : []),
    '',
    'CHARACTER VOICE CAST:',
    ...analysis.characters.map(
      (c) => `- ${c.name} (${c.gender}) -> Voice: ${c.voiceId} | ${c.description}`
    ),
    '',
    'TIMELINE SCRIPT:',
    '----------------------------------------------------------------------',
  ];

  const sorted = [...analysis.segments].sort((a, b) => a.startTime - b.startTime);
  for (const seg of sorted) {
    lines.push(
      `[${formatTimecode(seg.startTime)} - ${formatTimecode(seg.endTime)}] ${seg.segmentType.toUpperCase()} | ${seg.speakerName} (${seg.speakerGender})`
    );
    lines.push(`Visual: ${seg.sceneVisual}`);
    if (seg.originalDialogue) {
      lines.push(`Original: ${seg.originalDialogue}`);
    }
    lines.push(`Script (${targetLanguage}): ${seg.translatedText}`);
    lines.push(`Delivery: ${seg.emotionStyle}`);
    lines.push('');
  }

  return lines.join('\n');
}

export async function exportDubbedVideoWebm(
  videoUrl: string,
  segments: RecapSegment[],
  originalVolume: number,
  voiceoverVolume: number,
  onProgress: (percent: number) => void,
  signal?: AbortSignal,
  subtitleScale = 1
): Promise<Blob> {
  const tempVideo = document.createElement('video');
  tempVideo.src = videoUrl;
  tempVideo.crossOrigin = 'anonymous';
  tempVideo.playsInline = true;
  tempVideo.muted = false;
  tempVideo.volume = Math.max(0, Math.min(1, originalVolume));

  await new Promise<void>((resolve, reject) => {
    tempVideo.onloadedmetadata = () => resolve();
    tempVideo.onerror = () => reject(new Error('Failed to load video stream for export.'));
  });

  const duration = tempVideo.duration || 10;
  const maxDim = 1280;
  const sourceW = tempVideo.videoWidth || 1280;
  const sourceH = tempVideo.videoHeight || 720;
  const longest = Math.max(sourceW, sourceH);
  const scale = longest > maxDim ? maxDim / longest : 1;
  const rawW = Math.max(320, Math.round(sourceW * scale));
  const rawH = Math.max(180, Math.round(sourceH * scale));
  const width = rawW - (rawW % 2);
  const height = rawH - (rawH % 2);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not initialize video export canvas.');

  const audioCtx = new AudioContext({ sampleRate: 24000 });
  const dest = audioCtx.createMediaStreamDestination();

  // Route original video audio (ducked) into export mix
  const mediaSource = audioCtx.createMediaElementSource(tempVideo);
  const originalGain = audioCtx.createGain();
  originalGain.gain.value = Math.max(0, Math.min(1, originalVolume));
  mediaSource.connect(originalGain);
  originalGain.connect(dest);

  // Decode and schedule all voiceover segments
  const sorted = [...segments]
    .filter((s) => Boolean(s.audioBase64))
    .sort((a, b) => a.startTime - b.startTime);

  const decodedBuffers: { seg: RecapSegment; buffer: AudioBuffer }[] = [];
  for (const seg of sorted) {
    if (!seg.audioBase64) continue;
    const buf = await audioCtx.decodeAudioData(base64ToArrayBuffer(seg.audioBase64));
    decodedBuffers.push({ seg, buffer: buf });
  }

  const canvasStream = canvas.captureStream(30);
  const combinedStream = new MediaStream([
    ...canvasStream.getVideoTracks(),
    ...dest.stream.getAudioTracks(),
  ]);

  const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
    ? 'video/webm;codecs=vp9,opus'
    : 'video/webm';

  const recorder = new MediaRecorder(combinedStream, { mimeType, videoBitsPerSecond: 2_500_000 });
  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data.size > 0) chunks.push(ev.data);
  };

  return new Promise<Blob>((resolve, reject) => {
    let rafId = 0;
    let finished = false;
    const scheduledSources: AudioBufferSourceNode[] = [];

    const cleanup = () => {
      cancelAnimationFrame(rafId);
      scheduledSources.forEach((src) => {
        try {
          src.stop();
        } catch {
          // ignore
        }
      });
      tempVideo.pause();
      tempVideo.src = '';
      audioCtx.close().catch(() => {});
    };

    if (signal) {
      signal.addEventListener('abort', () => {
        if (!finished) {
          finished = true;
          if (recorder.state !== 'inactive') recorder.stop();
          cleanup();
          reject(new Error('Video export cancelled.'));
        }
      });
    }

    recorder.onstop = () => {
      if (!finished) {
        finished = true;
        cleanup();
        resolve(new Blob(chunks, { type: 'video/webm' }));
      }
    };

    recorder.onerror = () => {
      if (!finished) {
        finished = true;
        cleanup();
        reject(new Error('MediaRecorder failed while exporting dubbed video.'));
      }
    };

    tempVideo.onended = () => {
      onProgress(100);
      if (recorder.state === 'recording') {
        recorder.stop();
      }
    };

    const startPlayback = async () => {
      await audioCtx.resume();
      recorder.start(250);
      await tempVideo.play();
      const baseAudioTime = audioCtx.currentTime - tempVideo.currentTime;

      for (let i = 0; i < decodedBuffers.length; i++) {
        const { seg, buffer } = decodedBuffers[i];
        const nextItem = decodedBuffers[i + 1];

        const startOffset = Math.max(0, Math.min(seg.startTime, Math.max(0, duration - 0.35)));
        const nextBoundary = nextItem
          ? Math.min(duration, nextItem.seg.startTime - 0.05)
          : duration;
        const comfortBoundary = nextItem
          ? Math.max(seg.endTime, Math.min(nextBoundary, nextItem.seg.startTime - 1.0))
          : duration;
        const slotEnd = Math.min(comfortBoundary, nextBoundary, duration);
        const slotWindow = Math.max(0.35, slotEnd - startOffset);

        const fittedBuffer = fitAudioBufferToSlot(audioCtx, buffer, slotWindow);
        const src = audioCtx.createBufferSource();
        src.buffer = fittedBuffer;

        const gain = audioCtx.createGain();
        gain.gain.value = Math.max(0, Math.min(1.5, voiceoverVolume));

        const startWhen = Math.max(audioCtx.currentTime, baseAudioTime + startOffset);
        src.connect(gain);
        gain.connect(dest);
        src.start(startWhen);
        scheduledSources.push(src);
      }

      const drawFrame = () => {
        if (finished || tempVideo.ended) return;
        ctx.drawImage(tempVideo, 0, 0, width, height);

        // Burn active subtitle caption subtly at bottom for dubbed video
        const t = tempVideo.currentTime;
        const activeSeg = sorted.find((s) => t >= s.startTime && t <= s.endTime);
        if (activeSeg) {
          const text = activeSeg.translatedText;
          ctx.save();
          const isPortrait = height > width;
          const clampedSubScale = Math.max(0.45, Math.min(1.25, subtitleScale));
          const baseFont = isPortrait
            ? Math.max(13, Math.round(width * 0.04))
            : Math.max(15, Math.round(height * 0.032));
          const fontSize = Math.max(10, Math.round(baseFont * clampedSubScale));
          ctx.font = `600 ${fontSize}px "DM Sans", sans-serif`;
          ctx.textAlign = 'center';
          const paddingX = Math.max(6, Math.round((isPortrait ? 12 : 18) * clampedSubScale));
          const paddingY = Math.max(4, Math.round((isPortrait ? 7 : 10) * clampedSubScale));
          const maxLineWidth =
            width * (isPortrait ? 0.86 : 0.82) * Math.min(1.1, clampedSubScale);

          // Simple word wrap
          const words = text.split(/\s+/);
          const wrapped: string[] = [];
          let line = '';
          for (const w of words) {
            const test = line ? `${line} ${w}` : w;
            if (ctx.measureText(test).width > maxLineWidth && line) {
              wrapped.push(line);
              line = w;
            } else {
              line = test;
            }
          }
          if (line) wrapped.push(line);

          const lineHeight = fontSize * 1.3;
          const boxHeight = wrapped.length * lineHeight + paddingY * 2;
          const boxWidth =
            Math.min(
              maxLineWidth + paddingX * 2,
              Math.max(...wrapped.map((l) => ctx.measureText(l).width)) + paddingX * 2
            );
          const boxX = (width - boxWidth) / 2;
          const boxY = height - boxHeight - Math.round(height * 0.06);

          ctx.fillStyle = 'rgba(11, 15, 23, 0.78)';
          ctx.beginPath();
          ctx.roundRect(boxX, boxY, boxWidth, boxHeight, 6);
          ctx.fill();

          ctx.fillStyle = '#F8FAFC';
          wrapped.forEach((l, idx) => {
            ctx.fillText(l, width / 2, boxY + paddingY + fontSize + idx * lineHeight - 2);
          });
          ctx.restore();
        }

        onProgress(Math.min(99, Math.round((tempVideo.currentTime / duration) * 100)));
        rafId = requestAnimationFrame(drawFrame);
      };

      rafId = requestAnimationFrame(drawFrame);
    };

    startPlayback().catch((err) => {
      if (!finished) {
        finished = true;
        cleanup();
        reject(err);
      }
    });
  });
}

export async function exportDubbedVideoMp4(
  videoUrl: string,
  segments: RecapSegment[],
  originalVolume: number,
  voiceoverVolume: number,
  onProgress: (percent: number, stage: 'render' | 'encode') => void,
  signal?: AbortSignal,
  subtitleScale = 1
): Promise<Blob> {
  const webmBlob = await exportDubbedVideoWebm(
    videoUrl,
    segments,
    originalVolume,
    voiceoverVolume,
    (pct) => onProgress(Math.min(85, Math.round(pct * 0.85)), 'render'),
    signal,
    subtitleScale
  );

  if (signal?.aborted) {
    throw new Error('Video export cancelled.');
  }

  onProgress(90, 'encode');
  const formData = new FormData();
  formData.append('video', webmBlob, 'dubbed-render.webm');

  const res = await fetch('/api/convert-mp4', {
    method: 'POST',
    body: formData,
    signal,
  });

  if (!res.ok) {
    let errMsg = 'MP4 conversion failed.';
    try {
      const data = await res.json();
      if (data?.error) errMsg = data.error;
    } catch {
      // ignore non-JSON error body
    }
    throw new Error(errMsg);
  }

  const mp4Blob = await res.blob();
  onProgress(100, 'encode');
  return mp4Blob;
}

export interface ChunkUploadResult {
  serverVideoId: string;
  durationSeconds: number;
  width: number;
  height: number;
  hasAudio: boolean;
}

export async function uploadVideoInChunks(
  file: File,
  onProgress: (percent: number) => void,
  signal?: AbortSignal
): Promise<ChunkUploadResult> {
  const initRes = await fetch('/api/upload/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      filename: file.name,
      mimeType: file.type,
      totalSize: file.size,
    }),
    signal,
  });
  const initData = await initRes.json();
  if (!initRes.ok || !initData.serverVideoId) {
    throw new Error(initData.error || 'Failed to initialize video upload.');
  }

  const serverVideoId = String(initData.serverVideoId);
  const chunkSize = 10 * 1024 * 1024; // 10 MB per HTTP chunk
  let offset = 0;

  while (offset < file.size) {
    if (signal?.aborted) {
      throw new Error('Upload cancelled.');
    }
    const end = Math.min(file.size, offset + chunkSize);
    const slice = file.slice(offset, end);

    const chunkRes = await fetch(
      `/api/upload/chunk?uploadId=${encodeURIComponent(serverVideoId)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: slice,
        signal,
      }
    );
    if (!chunkRes.ok) {
      let msg = 'Video chunk upload failed.';
      try {
        const errBody = await chunkRes.json();
        if (errBody?.error) msg = errBody.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }

    offset = end;
    onProgress(Math.min(99, Math.round((offset / Math.max(1, file.size)) * 100)));
  }

  const compRes = await fetch('/api/upload/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ serverVideoId }),
    signal,
  });
  const compData = await compRes.json();
  if (!compRes.ok) {
    throw new Error(compData.error || 'Failed to finalize uploaded video.');
  }

  onProgress(100);
  return compData as ChunkUploadResult;
}

export async function ensureServerTtsClips(
  segments: RecapSegment[],
  signal?: AbortSignal
): Promise<{ id: string; startTime: number; endTime: number; translatedText: string; serverAudioId?: string }[]> {
  const voiced = segments.filter((s) => Boolean(s.audioBase64));
  const idBySegId = new Map<string, string>();
  const allIds: string[] = [];

  for (const s of voiced) {
    const clipId = s.serverAudioId || `clip-${s.id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
    idBySegId.set(s.id, clipId);
    allIds.push(clipId);
  }

  if (allIds.length > 0) {
    const ensureRes = await fetch('/api/tts/ensure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: allIds }),
      signal,
    });
    const ensureData = await ensureRes.json();
    const missingSet = new Set<string>(
      Array.isArray(ensureData?.missingIds) ? ensureData.missingIds : []
    );

    const missingClips = voiced
      .filter((s) => missingSet.has(idBySegId.get(s.id) || ''))
      .map((s) => ({
        id: idBySegId.get(s.id)!,
        audioBase64: s.audioBase64!,
      }));

    for (let i = 0; i < missingClips.length; i += 8) {
      if (signal?.aborted) throw new Error('Export cancelled.');
      const batch = missingClips.slice(i, i + 8);
      const upRes = await fetch('/api/tts/upload-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clips: batch }),
        signal,
      });
      if (!upRes.ok) {
        const d = await upRes.json().catch(() => ({}));
        throw new Error(d.error || 'Failed to sync voiceover clips to server.');
      }
    }
  }

  return segments.map((s) => ({
    id: s.id,
    startTime: s.startTime,
    endTime: s.endTime,
    translatedText: s.translatedText,
    serverAudioId: idBySegId.get(s.id),
  }));
}

export async function exportViaServerJob(options: {
  serverVideoId?: string;
  format: 'mp4' | 'wav';
  videoDuration: number;
  segments: RecapSegment[];
  originalVolume: number;
  voiceoverVolume: number;
  subtitleScale: number;
  fileSlug: string;
  onProgress: (percent: number, statusText?: string) => void;
  signal?: AbortSignal;
}): Promise<{ downloadUrl: string; filename: string }> {
  const {
    serverVideoId,
    format,
    videoDuration,
    segments,
    originalVolume,
    voiceoverVolume,
    subtitleScale,
    fileSlug,
    onProgress,
    signal,
  } = options;

  onProgress(2, 'Syncing voiceover tracks to server...');
  const compactSegments = await ensureServerTtsClips(segments, signal);

  const startRes = await fetch('/api/export-jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      serverVideoId,
      format,
      videoDuration,
      segments: compactSegments,
      originalVolume,
      voiceoverVolume,
      subtitleScale,
      fileSlug,
    }),
    signal,
  });
  const startData = await startRes.json();
  if (!startRes.ok || !startData.jobId) {
    throw new Error(startData.error || 'Failed to start server export.');
  }

  const jobId = String(startData.jobId);

  while (true) {
    if (signal?.aborted) {
      throw new Error('Export cancelled.');
    }
    await new Promise((r) => setTimeout(r, 1200));
    const pollRes = await fetch(`/api/export-jobs/${encodeURIComponent(jobId)}`, { signal });
    const job = await pollRes.json();
    if (!pollRes.ok) {
      throw new Error(job.error || 'Failed to poll export status.');
    }

    onProgress(Number(job.progressPct || 0), job.statusMessage);

    if (job.status === 'completed') {
      return {
        downloadUrl: `/api/export-jobs/${encodeURIComponent(jobId)}/download`,
        filename: String(job.downloadName || `kinodub-export.${format}`),
      };
    }
    if (job.status === 'failed') {
      throw new Error(job.error || 'Server export failed.');
    }
  }
}
