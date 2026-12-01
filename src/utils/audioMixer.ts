import { ProjectAnalysis, RecapSegment } from '../types/studio';

export function formatTimecode(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00.0';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  const tenths = Math.floor((seconds % 1) * 10);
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
  const maxSegmentEnd = synthesized.reduce((max, seg) => {
    const estEnd = seg.startTime + (seg.audioDuration ?? seg.endTime - seg.startTime);
    return Math.max(max, estEnd, seg.endTime);
  }, 0);
  const totalSeconds = Math.max(videoDuration || 0, maxSegmentEnd, 1);

  const offlineCtx = new OfflineAudioContext(1, Math.ceil(totalSeconds * sampleRate), sampleRate);

  for (let i = 0; i < synthesized.length; i++) {
    const seg = synthesized[i];
    if (!seg.audioBase64) continue;
    const decoded = await offlineCtx.decodeAudioData(base64ToArrayBuffer(seg.audioBase64));
    const source = offlineCtx.createBufferSource();
    source.buffer = decoded;

    const gainNode = offlineCtx.createGain();
    const startAt = Math.max(0, seg.startTime);
    const nextSeg = synthesized[i + 1];
    const slotWindow = Math.max(0.4, seg.endTime - startAt);
    const hardCeiling = nextSeg
      ? Math.max(0.4, nextSeg.startTime - startAt - 0.04)
      : Math.max(slotWindow, decoded.duration);
    const targetWindow = Math.min(slotWindow, hardCeiling);
    const playbackRate =
      decoded.duration > targetWindow
        ? Math.min(1.32, decoded.duration / Math.max(0.35, targetWindow))
        : 1;

    source.playbackRate.value = playbackRate;
    const outputDuration = decoded.duration / playbackRate;
    const clampedOutput = Math.min(outputDuration, hardCeiling);

    if (outputDuration > hardCeiling && clampedOutput > 0.15) {
      gainNode.gain.setValueAtTime(1, startAt + Math.max(0, clampedOutput - 0.12));
      gainNode.gain.linearRampToValueAtTime(0, startAt + clampedOutput);
    }

    source.connect(gainNode);
    gainNode.connect(offlineCtx.destination);
    source.start(startAt);
    if (outputDuration > hardCeiling) {
      source.stop(startAt + clampedOutput);
    }
  }

  const rendered = await offlineCtx.startRendering();
  return encodeWavFromAudioBuffer(rendered);
}

export function exportSubtitlesSrt(segments: RecapSegment[]): string {
  const sorted = [...segments].sort((a, b) => a.startTime - b.startTime);
  return sorted
    .map((seg, idx) => {
      const prefix = seg.segmentType === 'dialogue' ? `[${seg.speakerName}] ` : '';
      return `${idx + 1}\n${formatSrtTimecode(seg.startTime)} --> ${formatSrtTimecode(seg.endTime)}\n${prefix}${seg.translatedText.trim()}\n`;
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
  signal?: AbortSignal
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
  const maxWidth = 1280;
  const scale = tempVideo.videoWidth > maxWidth ? maxWidth / tempVideo.videoWidth : 1;
  const width = Math.max(320, Math.round((tempVideo.videoWidth || 1280) * scale));
  const height = Math.max(180, Math.round((tempVideo.videoHeight || 720) * scale));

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
        const src = audioCtx.createBufferSource();
        src.buffer = buffer;

        const gain = audioCtx.createGain();
        gain.gain.value = Math.max(0, Math.min(1.5, voiceoverVolume));

        const startOffset = Math.max(0, seg.startTime);
        const slotWindow = Math.max(0.4, seg.endTime - startOffset);
        const hardCeiling = nextItem
          ? Math.max(0.4, nextItem.seg.startTime - startOffset - 0.04)
          : Math.max(slotWindow, buffer.duration);
        const targetWindow = Math.min(slotWindow, hardCeiling);
        const playbackRate =
          buffer.duration > targetWindow
            ? Math.min(1.32, buffer.duration / Math.max(0.35, targetWindow))
            : 1;

        src.playbackRate.value = playbackRate;
        const outputDuration = buffer.duration / playbackRate;
        const clampedOutput = Math.min(outputDuration, hardCeiling);
        const startWhen = Math.max(audioCtx.currentTime, baseAudioTime + startOffset);

        if (outputDuration > hardCeiling && clampedOutput > 0.15) {
          gain.gain.setValueAtTime(
            Math.max(0, Math.min(1.5, voiceoverVolume)),
            startWhen + Math.max(0, clampedOutput - 0.12)
          );
          gain.gain.linearRampToValueAtTime(0, startWhen + clampedOutput);
        }

        src.connect(gain);
        gain.connect(dest);
        src.start(startWhen);
        if (outputDuration > hardCeiling) {
          src.stop(startWhen + clampedOutput);
        }
        scheduledSources.push(src);
      }

      const drawFrame = () => {
        if (finished || tempVideo.ended) return;
        ctx.drawImage(tempVideo, 0, 0, width, height);

        // Burn active subtitle caption subtly at bottom for dubbed video
        const t = tempVideo.currentTime;
        const activeSeg = sorted.find((s) => t >= s.startTime && t <= s.endTime);
        if (activeSeg) {
          const text =
            activeSeg.segmentType === 'dialogue'
              ? `${activeSeg.speakerName}: ${activeSeg.translatedText}`
              : activeSeg.translatedText;
          ctx.save();
          const fontSize = Math.max(16, Math.round(height * 0.032));
          ctx.font = `600 ${fontSize}px "DM Sans", sans-serif`;
          ctx.textAlign = 'center';
          const paddingX = 18;
          const paddingY = 10;
          const maxLineWidth = width * 0.84;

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
