import React, { useEffect, useRef, useState } from 'react';
import {
  FileVideo,
  Pause,
  Play,
  RefreshCw,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { NARRATION_DEPTHS, RECAP_TONES, TARGET_LANGUAGES } from '../constants/voices';
import { NarrationDepth, RecapSegment, RecapTone } from '../types/studio';
import { formatTimecode } from '../utils/audioMixer';

interface VideoStageProps {
  videoUrl: string | null;
  videoFileName: string;
  videoDuration: number;
  targetLanguage: string;
  recapTone: RecapTone;
  narrationDepth: NarrationDepth;
  segments: RecapSegment[];
  activeSegmentId: string | null;
  isAnalyzing: boolean;
  isPausing?: boolean;
  canPause?: boolean;
  pausedResumeInfo?: {
    completedParts: number;
    totalParts: number;
    nextPart: number;
    progressPct: number;
    segmentsCount: number;
  } | null;
  analyzeStatus: string;
  analyzeProgress?: number | null;
  analyzeError: string | null;
  hasAnalysis: boolean;
  originalVolume: number;
  voiceoverVolume: number;
  subtitleScale: number;
  dubPreviewEnabled: boolean;
  onSelectFile: (file: File) => void;
  onVideoDurationLoaded: (duration: number) => void;
  onTargetLanguageChange: (lang: string) => void;
  onRecapToneChange: (tone: RecapTone) => void;
  onNarrationDepthChange: (depth: NarrationDepth) => void;
  onAnalyze: () => void;
  onAnalyzeFresh?: () => void;
  onPauseAnalysis?: () => void;
  onReanalyzeGaps?: () => void;
  isReanalyzingGaps?: boolean;
  onRetranslate: () => void;
  isTranslating: boolean;
  onEnrichScript: () => void;
  isEnriching: boolean;
  onOriginalVolumeChange: (vol: number) => void;
  onVoiceoverVolumeChange: (vol: number) => void;
  onSubtitleScaleChange: (scale: number) => void;
  onToggleDubPreview: () => void;
  onTimeUpdate: (time: number) => void;
  seekRequest: { time: number; seq: number } | null;
  onImportScriptFile?: (file: File) => void;
  importError?: string | null;
}

export const VideoStage: React.FC<VideoStageProps> = ({
  videoUrl,
  videoFileName,
  videoDuration,
  targetLanguage,
  recapTone,
  narrationDepth,
  segments,
  activeSegmentId,
  isAnalyzing,
  isPausing = false,
  canPause = false,
  pausedResumeInfo = null,
  analyzeStatus,
  analyzeProgress,
  analyzeError,
  hasAnalysis,
  originalVolume,
  voiceoverVolume,
  subtitleScale,
  dubPreviewEnabled,
  onSelectFile,
  onVideoDurationLoaded,
  onTargetLanguageChange,
  onRecapToneChange,
  onNarrationDepthChange,
  onAnalyze,
  onAnalyzeFresh,
  onPauseAnalysis,
  onReanalyzeGaps,
  isReanalyzingGaps = false,
  onRetranslate,
  isTranslating,
  onEnrichScript,
  isEnriching,
  onOriginalVolumeChange,
  onVoiceoverVolumeChange,
  onSubtitleScaleChange,
  onToggleDubPreview,
  onTimeUpdate,
  seekRequest,
  onImportScriptFile,
  importError,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const importScriptInputRef = useRef<HTMLInputElement | null>(null);
  const voiceAudioRef = useRef<HTMLAudioElement | null>(null);
  const lastTriggeredSegRef = useRef<string | null>(null);
  const playingSegmentRef = useRef<RecapSegment | null>(null);
  const isVoicePlayingRef = useRef<boolean>(false);
  const lastTtsFinishedAtRef = useRef<number | null>(null);
  const completedSegIdsRef = useRef<Set<string>>(new Set());
  const activeVoiceUrlRef = useRef<string | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [playingSegmentId, setPlayingSegmentId] = useState<string | null>(null);
  const [videoResolution, setVideoResolution] = useState<{ width: number; height: number } | null>(
    null
  );

  useEffect(() => {
    setVideoResolution(null);
  }, [videoUrl]);

  const sortedSegments = [...segments].sort((a, b) => a.startTime - b.startTime);
  const activeSegment =
    (playingSegmentId ? sortedSegments.find((s) => s.id === playingSegmentId) : null) ||
    sortedSegments.find((s) => currentTime >= s.startTime && currentTime <= s.endTime) ||
    null;

  const stopVoiceAudio = () => {
    if (voiceAudioRef.current) {
      voiceAudioRef.current.onended = null;
      voiceAudioRef.current.onloadedmetadata = null;
      voiceAudioRef.current.pause();
    }
    isVoicePlayingRef.current = false;
    playingSegmentRef.current = null;
    setPlayingSegmentId(null);
    lastTriggeredSegRef.current = null;
    lastTtsFinishedAtRef.current = null;
    completedSegIdsRef.current.clear();
  };

  // Handle external seek requests (e.g. clicking a script row or timeline marker)
  useEffect(() => {
    if (!seekRequest || !videoRef.current) return;
    videoRef.current.currentTime = seekRequest.time;
    setCurrentTime(seekRequest.time);
    stopVoiceAudio();
    for (const s of sortedSegments) {
      if (s.endTime < seekRequest.time) {
        completedSegIdsRef.current.add(s.id);
      }
    }
  }, [seekRequest]);

  // Keep video volume synced with ducking settings
  useEffect(() => {
    if (!videoRef.current) return;
    if (!dubPreviewEnabled) {
      videoRef.current.volume = 1;
      videoRef.current.muted = false;
      return;
    }
    const isSpeakingNow = Boolean(playingSegmentId || activeSegment?.audioBase64);
    const targetVol = isSpeakingNow ? originalVolume : Math.max(originalVolume, 0.35);
    videoRef.current.volume = Math.max(0, Math.min(1, targetVol));
    videoRef.current.muted = originalVolume === 0 && isSpeakingNow;
  }, [dubPreviewEnabled, originalVolume, activeSegment, playingSegmentId]);

  // Keep voiceover audio element volume synced
  useEffect(() => {
    if (voiceAudioRef.current) {
      voiceAudioRef.current.volume = Math.max(0, Math.min(1, voiceoverVolume));
    }
  }, [voiceoverVolume]);

  // Cleanup object URL on unmount
  useEffect(() => {
    return () => {
      if (activeVoiceUrlRef.current) {
        URL.revokeObjectURL(activeVoiceUrlRef.current);
      }
    };
  }, []);

  const triggerSegmentVoice = (seg: RecapSegment, offsetSeconds: number) => {
    if (!seg.audioBase64 || !dubPreviewEnabled) return;

    if (activeVoiceUrlRef.current) {
      URL.revokeObjectURL(activeVoiceUrlRef.current);
      activeVoiceUrlRef.current = null;
    }

    const byteChars = atob(seg.audioBase64);
    const bytes = new Uint8Array(byteChars.length);
    for (let i = 0; i < byteChars.length; i++) {
      bytes[i] = byteChars.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    activeVoiceUrlRef.current = url;

    if (!voiceAudioRef.current) {
      voiceAudioRef.current = new Audio();
    }
    const audio = voiceAudioRef.current;
    audio.onended = null;
    audio.onloadedmetadata = null;
    audio.pause();
    audio.src = url;
    audio.volume = Math.max(0, Math.min(1, voiceoverVolume));
    audio.preservesPitch = true;

    const segIdx = sortedSegments.findIndex((s) => s.id === seg.id);
    const nextSeg =
      segIdx >= 0 && segIdx + 1 < sortedSegments.length ? sortedSegments[segIdx + 1] : null;
    const totalDur = videoDuration > 0 ? videoDuration : seg.endTime;
    const baseSlotDuration = Math.max(0.35, seg.endTime - seg.startTime);
    const maxComfortEnd = nextSeg
      ? Math.max(seg.endTime, Math.min(totalDur, nextSeg.startTime - 1.0))
      : Math.max(seg.endTime, totalDur);
    const slotDuration = Math.max(baseSlotDuration, maxComfortEnd - seg.startTime);
    const estDuration = seg.audioDuration ?? baseSlotDuration;
    const computeFitRate = (dur: number) =>
      dur > slotDuration
        ? Math.min(3.0, Math.max(1, dur / Math.max(0.3, slotDuration - 0.04)))
        : 1;

    isVoicePlayingRef.current = true;
    playingSegmentRef.current = seg;
    setPlayingSegmentId(seg.id);

    const finishHandler = () => {
      isVoicePlayingRef.current = false;
      playingSegmentRef.current = null;
      setPlayingSegmentId(null);
      completedSegIdsRef.current.add(seg.id);
      lastTtsFinishedAtRef.current = videoRef.current?.currentTime ?? seg.endTime;
    };

    audio.onended = finishHandler;
    audio.onloadedmetadata = () => {
      const actualDur =
        Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : estDuration;
      const fitRate = computeFitRate(actualDur);
      audio.preservesPitch = true;
      audio.playbackRate = fitRate;
      const targetPos = Math.max(0, offsetSeconds * fitRate);
      if (actualDur > 0 && targetPos >= actualDur - 0.04) {
        finishHandler();
        return;
      }
      audio.currentTime = targetPos;
      audio.play().catch(() => {
        finishHandler();
      });
    };

    const initialRate = computeFitRate(estDuration);
    audio.playbackRate = initialRate;
    audio.currentTime = Math.max(0, offsetSeconds * initialRate);
    audio.play().catch(() => {});
  };

  const syncTimelineAtTime = (t: number, playing: boolean) => {
    setCurrentTime(t);
    onTimeUpdate(t);

    if (!playing || !dubPreviewEnabled) return;

    // Wait for current Scene's TTS to finish before moving on
    if (isVoicePlayingRef.current) {
      return;
    }

    // Trigger next scene right on its picture startTime (or after <= 6s max delay)
    const nextReadySeg = sortedSegments.find((s) => {
      if (completedSegIdsRef.current.has(s.id) || s.id === lastTriggeredSegRef.current) {
        return false;
      }
      const reachedScheduledStart = t >= s.startTime && t <= s.endTime + 0.4;
      const delayExceeded =
        lastTtsFinishedAtRef.current !== null &&
        t >= lastTtsFinishedAtRef.current + 6.0 &&
        s.startTime > lastTtsFinishedAtRef.current;
      return reachedScheduledStart || delayExceeded;
    });

    if (nextReadySeg) {
      lastTriggeredSegRef.current = nextReadySeg.id;
      if (nextReadySeg.audioBase64) {
        const offset =
          t > nextReadySeg.startTime && t <= nextReadySeg.endTime ? t - nextReadySeg.startTime : 0;
        triggerSegmentVoice(nextReadySeg, Math.max(0, offset));
      } else {
        completedSegIdsRef.current.add(nextReadySeg.id);
        lastTtsFinishedAtRef.current = nextReadySeg.endTime;
      }
    }
  };

  // Frame-accurate A/V sync loop while video is playing
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    const tick = () => {
      const vid = videoRef.current;
      if (vid && !vid.paused && !vid.ended) {
        syncTimelineAtTime(vid.currentTime, true);
        rafId = requestAnimationFrame(tick);
      }
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  });

  const handleVideoTimeUpdate = () => {
    const vid = videoRef.current;
    if (!vid) return;
    syncTimelineAtTime(vid.currentTime, !vid.paused);
  };

  const handlePlayPause = () => {
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.paused) {
      vid.play().catch(() => {});
      if (isVoicePlayingRef.current && voiceAudioRef.current?.paused) {
        voiceAudioRef.current.play().catch(() => {});
      }
    } else {
      vid.pause();
      if (voiceAudioRef.current) {
        voiceAudioRef.current.pause();
      }
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) onSelectFile(file);
  };

  const effectiveDuration = videoDuration > 0 ? videoDuration : 1;
  const emptyGapHorizon =
    videoDuration > 0
      ? videoDuration
      : sortedSegments.length > 0
        ? sortedSegments[sortedSegments.length - 1].endTime
        : 0;
  const emptyGaps: { from: number; to: number }[] = [];
  if (hasAnalysis && emptyGapHorizon > 0) {
    if (sortedSegments.length === 0) {
      if (emptyGapHorizon >= 4.0) emptyGaps.push({ from: 0, to: emptyGapHorizon });
    } else {
      if (sortedSegments[0].startTime >= 4.0) {
        emptyGaps.push({ from: 0, to: sortedSegments[0].startTime });
      }
      let coveredEnd = sortedSegments[0].endTime;
      for (let i = 1; i < sortedSegments.length; i++) {
        const seg = sortedSegments[i];
        if (seg.startTime - coveredEnd >= 4.0) {
          emptyGaps.push({ from: coveredEnd, to: seg.startTime });
        }
        if (seg.endTime > coveredEnd) {
          coveredEnd = seg.endTime;
        }
      }
      if (emptyGapHorizon - coveredEnd >= 4.0) {
        emptyGaps.push({ from: coveredEnd, to: emptyGapHorizon });
      }
    }
  }
  const isPortraitVideo = Boolean(
    videoResolution && videoResolution.height > videoResolution.width
  );
  const videoAspect =
    videoResolution && videoResolution.height > 0
      ? videoResolution.width / videoResolution.height
      : 16 / 9;
  const renderedWidthPct =
    videoAspect < 16 / 9 ? Math.max(24, Math.min(100, (videoAspect / (16 / 9)) * 100)) : 100;
  const clampedSubScale = Math.max(0.45, Math.min(1.25, subtitleScale));
  const subtitleFontSize = Number(((isPortraitVideo ? 11 : 14) * clampedSubScale).toFixed(1));
  const subtitlePadX = Math.max(6, Math.round((isPortraitVideo ? 10 : 16) * clampedSubScale));
  const subtitlePadY = Math.max(2, Math.round((isPortraitVideo ? 4 : 8) * clampedSubScale));
  const subtitleMaxWidth = isPortraitVideo
    ? `${Math.min(renderedWidthPct * 0.94, Math.max(16, renderedWidthPct * 0.9 * clampedSubScale)).toFixed(1)}%`
    : `min(${Math.round(560 * clampedSubScale)}px, 92%)`;

  return (
    <section className="flex flex-col gap-4">
      <input
        ref={fileInputRef}
        type="file"
        accept="video/mp4,video/webm,video/quicktime,video/x-matroska,video/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onSelectFile(f);
          e.target.value = '';
        }}
      />

      {/* Video Player or Upload Dropzone */}
      {!videoUrl ? (
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
          className={`flex flex-col items-center justify-center rounded-lg border border-dashed px-6 py-16 text-center transition-colors ${
            isDragging
              ? 'border-blue-500 bg-blue-500/10'
              : 'border-slate-700 bg-[#111827] hover:border-slate-600'
          }`}
        >
          <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-lg border border-slate-800 bg-[#0B0F17] text-slate-300">
            <FileVideo className="h-6 w-6" />
          </div>
          <h2 className="font-display text-lg font-semibold text-white">
            Upload Source Video
          </h2>
          <p className="mt-1.5 max-w-md text-sm text-slate-400">
            Drop a foreign-language film clip, trailer, or scene here. Gemini analyzes frames,
            actions, and audio from start to finish.
          </p>
          <p className="mt-2 text-xs text-slate-500">
            MP4, WebM, MOV, MKV · Supports short clips &amp; long movies (2h+)
          </p>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="mt-6 inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 whitespace-nowrap shrink-0"
          >
            <Upload className="h-4 w-4" />
            Choose Video File
          </button>
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-slate-800 bg-[#070A10]">
          <div className="relative aspect-video w-full bg-black">
            <video
              ref={videoRef}
              src={videoUrl}
              playsInline
              onLoadedMetadata={(e) => {
                const dur = e.currentTarget.duration;
                if (Number.isFinite(dur) && dur > 0) {
                  onVideoDurationLoaded(dur);
                }
                const vw = e.currentTarget.videoWidth;
                const vh = e.currentTarget.videoHeight;
                if (vw > 0 && vh > 0) {
                  setVideoResolution({ width: vw, height: vh });
                }
              }}
              onTimeUpdate={handleVideoTimeUpdate}
              onPlay={() => setIsPlaying(true)}
              onPause={() => {
                setIsPlaying(false);
                if (voiceAudioRef.current) voiceAudioRef.current.pause();
              }}
              onEnded={() => {
                setIsPlaying(false);
                lastTriggeredSegRef.current = null;
              }}
              onClick={handlePlayPause}
              className="h-full w-full cursor-pointer object-contain"
            />

            {/* Synchronized Subtitle Overlay */}
            {activeSegment && (
              <div
                className={`pointer-events-none absolute inset-x-2 flex justify-center ${
                  isPortraitVideo ? 'bottom-2.5' : 'bottom-4'
                }`}
              >
                <div
                  style={{
                    maxWidth: subtitleMaxWidth,
                    padding: `${subtitlePadY}px ${subtitlePadX}px`,
                  }}
                  className="rounded-md bg-black/80 text-center backdrop-blur-xs"
                >
                  <p
                    style={{ fontSize: `${subtitleFontSize}px`, lineHeight: 1.28 }}
                    className="font-medium text-white"
                  >
                    {activeSegment.translatedText}
                  </p>
                </div>
              </div>
            )}
          </div>

          {/* Transport & Audio Mix Bar */}
          <div className="flex flex-wrap items-center justify-between gap-4 border-t border-slate-800 bg-[#111827] px-4 py-3">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handlePlayPause}
                className="inline-flex h-9 w-9 items-center justify-center rounded-md bg-blue-600 text-white transition-colors hover:bg-blue-500 shrink-0"
                aria-label={isPlaying ? 'Pause video' : 'Play video'}
              >
                {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              </button>
              <div className="tabular-time text-xs text-slate-300">
                {formatTimecode(currentTime)}{' '}
                <span className="text-slate-500">/ {formatTimecode(videoDuration)}</span>
              </div>
              <span className="hidden text-xs text-slate-500 sm:inline">·</span>
              <span className="hidden max-w-[180px] truncate text-xs text-slate-400 sm:inline">
                {videoFileName}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-4">
              <button
                type="button"
                onClick={onToggleDubPreview}
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  dubPreviewEnabled
                    ? 'border-blue-500/50 bg-blue-500/15 text-blue-300'
                    : 'border-slate-700 bg-[#0B0F17] text-slate-400 hover:text-slate-200'
                }`}
              >
                {dubPreviewEnabled ? (
                  <Volume2 className="h-3.5 w-3.5" />
                ) : (
                  <VolumeX className="h-3.5 w-3.5" />
                )}
                {dubPreviewEnabled ? 'Dubbed Mix On' : 'Original Only'}
              </button>

              <label className="flex items-center gap-2 text-xs text-slate-400">
                <span className="whitespace-nowrap">Source</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={originalVolume}
                  onChange={(e) => onOriginalVolumeChange(Number(e.target.value))}
                  className="h-1.5 w-16 accent-blue-500"
                />
                <span className="tabular-time w-8 text-right text-slate-300">
                  {Math.round(originalVolume * 100)}%
                </span>
              </label>

              <label className="flex items-center gap-2 text-xs text-slate-400">
                <span className="whitespace-nowrap">Voiceover</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={voiceoverVolume}
                  onChange={(e) => onVoiceoverVolumeChange(Number(e.target.value))}
                  className="h-1.5 w-16 accent-blue-500"
                />
                <span className="tabular-time w-8 text-right text-slate-300">
                  {Math.round(voiceoverVolume * 100)}%
                </span>
              </label>

              <label
                className="flex items-center gap-2 text-xs text-slate-400"
                title="Resize subtitle width and height for landscape or portrait video"
              >
                <span className="whitespace-nowrap">Subtitle</span>
                <input
                  type="range"
                  min={0.45}
                  max={1.25}
                  step={0.05}
                  value={subtitleScale}
                  onChange={(e) => onSubtitleScaleChange(Number(e.target.value))}
                  className="h-1.5 w-16 accent-blue-500"
                />
                <span className="tabular-time w-9 text-right text-slate-300">
                  {Math.round(subtitleScale * 100)}%
                </span>
              </label>

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="text-xs font-medium text-slate-400 transition-colors hover:text-white whitespace-nowrap shrink-0"
              >
                Replace Video
              </button>
            </div>
          </div>

          {/* Interactive Timeline Track */}
          <div className="border-t border-slate-800 bg-[#0B0F17] px-4 py-3">
            <div className="mb-1.5 flex items-center justify-between text-xs text-slate-400">
              <span>Timeline Sync</span>
              <span>
                Narrator (Male) · Character Dialogue · Click any block to seek
              </span>
            </div>
            <div
              className="relative h-9 w-full cursor-pointer overflow-hidden rounded border border-slate-800 bg-[#111827]"
              onClick={(e) => {
                if (!videoRef.current) return;
                const rect = e.currentTarget.getBoundingClientRect();
                const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                const seekTo = ratio * effectiveDuration;
                videoRef.current.currentTime = seekTo;
                stopVoiceAudio();
                syncTimelineAtTime(seekTo, !videoRef.current.paused);
              }}
            >
              {emptyGaps.map((gap, idx) => {
                const leftPct = (gap.from / effectiveDuration) * 100;
                const widthPct = Math.max(0.4, ((gap.to - gap.from) / effectiveDuration) * 100);
                return (
                  <div
                    key={`gap-${idx}`}
                    title={`Empty gap (${formatTimecode(gap.from)} – ${formatTimecode(gap.to)}) · No transcript`}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    className="pointer-events-none absolute top-1 bottom-1 rounded-xs border border-dashed border-amber-400/50 bg-amber-500/10"
                  />
                );
              })}

              {sortedSegments.map((seg) => {
                const leftPct = (seg.startTime / effectiveDuration) * 100;
                const widthPct = Math.max(
                  0.25,
                  ((seg.endTime - seg.startTime) / effectiveDuration) * 100
                );
                const isSelected = seg.id === activeSegmentId || seg.id === activeSegment?.id;
                const isDialogue = seg.segmentType === 'dialogue';
                const colorClass = isDialogue
                  ? seg.speakerGender === 'Female'
                    ? 'bg-emerald-600/55 border-emerald-400/70'
                    : 'bg-amber-600/55 border-amber-400/70'
                  : 'bg-blue-600/55 border-blue-400/70';

                return (
                  <button
                    key={seg.id}
                    type="button"
                    title={`${formatTimecode(seg.startTime)} · ${seg.speakerName}: ${seg.translatedText}`}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      if (!videoRef.current) return;
                      videoRef.current.currentTime = seg.startTime;
                      stopVoiceAudio();
                      syncTimelineAtTime(seg.startTime, !videoRef.current.paused);
                    }}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    className={`absolute top-1 bottom-1 rounded-xs border text-left transition-opacity ${colorClass} ${
                      isSelected ? 'ring-1 ring-white opacity-100' : 'opacity-80 hover:opacity-100'
                    }`}
                  />
                );
              })}

              {/* Playhead */}
              <div
                style={{ left: `${Math.min(100, (currentTime / effectiveDuration) * 100)}%` }}
                className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-white"
              />
            </div>
          </div>
        </div>
      )}

      {/* Language, Tone & Processing Controls */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-slate-300">Target Language</span>
            <select
              value={targetLanguage}
              onChange={(e) => onTargetLanguageChange(e.target.value)}
              disabled={isAnalyzing || isReanalyzingGaps || isTranslating || isEnriching}
              className="h-10 rounded-md border border-slate-700 bg-[#0B0F17] px-3 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
            >
              {TARGET_LANGUAGES.map((lang) => (
                <option key={lang} value={lang}>
                  {lang}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-slate-300">Recap Style</span>
            <select
              value={recapTone}
              onChange={(e) => onRecapToneChange(e.target.value as RecapTone)}
              disabled={isAnalyzing || isReanalyzingGaps || isTranslating || isEnriching}
              className="h-10 rounded-md border border-slate-700 bg-[#0B0F17] px-3 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
            >
              {RECAP_TONES.map((tone) => (
                <option key={tone.id} value={tone.id}>
                  {tone.label}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-slate-300">Narration Depth</span>
            <select
              value={narrationDepth}
              onChange={(e) => onNarrationDepthChange(e.target.value as NarrationDepth)}
              disabled={
                isAnalyzing ||
                isReanalyzingGaps ||
                isTranslating ||
                isEnriching ||
                recapTone === 'dialogue-only'
              }
              className="h-10 rounded-md border border-slate-700 bg-[#0B0F17] px-3 text-sm text-slate-100 focus:border-blue-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-45"
            >
              {NARRATION_DEPTHS.map((depth) => (
                <option key={depth.id} value={depth.id}>
                  {depth.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <p className="mt-2.5 text-xs text-slate-400">
          {RECAP_TONES.find((t) => t.id === recapTone)?.summary}{' '}
          {recapTone === 'dialogue-only'
            ? 'Silent scenes without speech stay silent.'
            : NARRATION_DEPTHS.find((d) => d.id === narrationDepth)?.summary}
        </p>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={!videoUrl || isAnalyzing || isReanalyzingGaps || isEnriching}
            onClick={onAnalyze}
            className="inline-flex h-10 items-center gap-2 rounded-md bg-blue-600 px-4 text-sm font-medium text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
          >
            {pausedResumeInfo && !isAnalyzing ? (
              <Play className="h-4 w-4" />
            ) : (
              <RefreshCw className={`h-4 w-4 ${isAnalyzing ? 'animate-spin' : ''}`} />
            )}
            {isAnalyzing
              ? 'Analyzing Video...'
              : pausedResumeInfo
                ? `Continue Analysis (Part ${pausedResumeInfo.nextPart}/${pausedResumeInfo.totalParts} · ${pausedResumeInfo.progressPct}%)`
                : hasAnalysis
                  ? 'Re-analyze Full Video'
                  : recapTone === 'dialogue-only'
                    ? 'Extract & Translate Dialogue'
                    : 'Analyze Video & Generate Script'}
          </button>

          {hasAnalysis && !pausedResumeInfo && onReanalyzeGaps && (
            <button
              type="button"
              disabled={
                !videoUrl ||
                isAnalyzing ||
                isReanalyzingGaps ||
                isTranslating ||
                isEnriching ||
                emptyGaps.length === 0
              }
              onClick={onReanalyzeGaps}
              title={
                emptyGaps.length > 0
                  ? `Re-analyze ONLY the ${emptyGaps.length} empty timeline gap(s) missing transcript`
                  : 'No empty timeline gaps (>= 4s) detected'
              }
              className="inline-flex h-10 items-center gap-2 rounded-md border border-amber-500/45 bg-amber-500/10 px-4 text-sm font-medium text-amber-200 transition-colors hover:border-amber-400 hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isReanalyzingGaps ? 'animate-spin' : ''}`} />
              {isReanalyzingGaps
                ? 'Re-analyzing Empty Gaps...'
                : emptyGaps.length > 0
                  ? `Re-analyze Empty Gaps (${emptyGaps.length})`
                  : 'No Empty Gaps'}
            </button>
          )}

          {(isAnalyzing || isReanalyzingGaps) && canPause && onPauseAnalysis && (
            <button
              type="button"
              disabled={isPausing}
              onClick={onPauseAnalysis}
              className="inline-flex h-10 items-center gap-2 rounded-md border border-amber-500/50 bg-amber-500/10 px-4 text-sm font-medium text-amber-200 transition-colors hover:border-amber-400 hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <Pause className="h-4 w-4" />
              {isPausing ? 'Pausing...' : 'Pause'}
            </button>
          )}

          {!isAnalyzing && !isReanalyzingGaps && pausedResumeInfo && onAnalyzeFresh && (
            <button
              type="button"
              disabled={isTranslating || isEnriching}
              onClick={onAnalyzeFresh}
              className="inline-flex h-10 items-center gap-2 rounded-md border border-slate-700 bg-[#0B0F17] px-3.5 text-sm font-medium text-slate-300 transition-colors hover:border-slate-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
            >
              Start Fresh
            </button>
          )}

          {hasAnalysis && !pausedResumeInfo && (
            <>
              <button
                type="button"
                disabled={isAnalyzing || isReanalyzingGaps || isTranslating || isEnriching}
                onClick={onEnrichScript}
                className="inline-flex h-10 items-center gap-2 rounded-md border border-blue-500/40 bg-blue-500/10 px-4 text-sm font-medium text-blue-200 transition-colors hover:border-blue-400 hover:bg-blue-500/20 disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${isEnriching ? 'animate-spin' : ''}`} />
                {isEnriching
                  ? recapTone === 'dialogue-only'
                    ? 'Refining Dialogue...'
                    : 'Expanding Story...'
                  : recapTone === 'dialogue-only'
                    ? 'Refine Dialogue Translation'
                    : 'Expand & Connect Story'}
              </button>

              <button
                type="button"
                disabled={isAnalyzing || isReanalyzingGaps || isTranslating || isEnriching}
                onClick={onRetranslate}
                className="inline-flex h-10 items-center gap-2 rounded-md border border-slate-700 bg-[#0B0F17] px-4 text-sm font-medium text-slate-200 transition-colors hover:border-slate-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
              >
                {isTranslating ? 'Translating...' : `Adapt to ${targetLanguage}`}
              </button>
            </>
          )}

          {onImportScriptFile && (
            <>
              <input
                ref={importScriptInputRef}
                type="file"
                accept=".srt,.txt,text/plain"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) onImportScriptFile(f);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                disabled={isAnalyzing || isReanalyzingGaps}
                onClick={() => importScriptInputRef.current?.click()}
                className="inline-flex h-10 items-center gap-2 rounded-md border border-slate-700 bg-[#0B0F17] px-3.5 text-sm font-medium text-slate-200 transition-colors hover:border-blue-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
              >
                <Upload className="h-3.5 w-3.5 text-blue-400" />
                Import Script (.srt / .txt)
              </button>
            </>
          )}
        </div>

        {importError && (
          <div className="mt-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {importError}
          </div>
        )}

        {(isAnalyzing || isReanalyzingGaps || isTranslating || isEnriching || Boolean(analyzeStatus)) && analyzeStatus && (
          <div className="mt-3 space-y-1.5">
            <div className="flex items-center justify-between text-xs text-blue-300">
              <span>{analyzeStatus}</span>
              {typeof analyzeProgress === 'number' && (
                <span className="tabular-time">{analyzeProgress}%</span>
              )}
            </div>
            {typeof analyzeProgress === 'number' && (
              <div className="h-1.5 w-full overflow-hidden rounded bg-slate-800">
                <div
                  style={{ width: `${Math.max(2, Math.min(100, analyzeProgress))}%` }}
                  className="h-full bg-blue-500 transition-all duration-300"
                />
              </div>
            )}
          </div>
        )}

        {analyzeError && (
          <div className="mt-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {analyzeError}
          </div>
        )}
      </div>
    </section>
  );
};
