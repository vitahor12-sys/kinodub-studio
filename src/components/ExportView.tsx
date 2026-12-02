import React, { useRef, useState } from 'react';
import { Download, FileAudio, FileText, Film, X } from 'lucide-react';
import { ProjectAnalysis } from '../types/studio';
import {
  buildMasterVoiceoverWav,
  exportDubbedVideoMp4,
  exportDubbedVideoWebm,
  exportScriptTxt,
  exportSubtitlesSrt,
} from '../utils/audioMixer';

interface ExportViewProps {
  analysis: ProjectAnalysis | null;
  videoUrl: string | null;
  videoDuration: number;
  narratorVoice: string;
  targetLanguage: string;
  originalVolume: number;
  voiceoverVolume: number;
  subtitleScale: number;
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export const ExportView: React.FC<ExportViewProps> = ({
  analysis,
  videoUrl,
  videoDuration,
  narratorVoice,
  targetLanguage,
  originalVolume,
  voiceoverVolume,
  subtitleScale,
}) => {
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [videoProgress, setVideoProgress] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  if (!analysis) {
    return (
      <section className="rounded-lg border border-slate-800 bg-[#111827] px-6 py-16 text-center">
        <h2 className="font-display text-base font-semibold text-white">Export Studio</h2>
        <p className="mt-1.5 text-sm text-slate-400">
          Analyze a video and generate your recap script before exporting audio, subtitles, or
          dubbed video.
        </p>
      </section>
    );
  }

  const safeSlug = (analysis.title || 'kinodub-recap')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'kinodub-recap';

  const voicedCount = analysis.segments.filter((s) => Boolean(s.audioBase64)).length;

  const handleExportWav = async () => {
    setExportError(null);
    setExportStatus('Rendering timeline-synced master WAV...');
    try {
      const wavBlob = await buildMasterVoiceoverWav(analysis.segments, videoDuration);
      triggerDownload(wavBlob, `${safeSlug}-voiceover.wav`);
      setExportStatus('Master voiceover WAV downloaded.');
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'WAV export failed.');
      setExportStatus(null);
    }
  };

  const handleExportSrt = () => {
    setExportError(null);
    const srt = exportSubtitlesSrt(analysis.segments);
    triggerDownload(new Blob([srt], { type: 'text/plain;charset=utf-8' }), `${safeSlug}.srt`);
    setExportStatus('Subtitles (.srt) downloaded.');
  };

  const handleExportTxt = () => {
    setExportError(null);
    const txt = exportScriptTxt(analysis, narratorVoice, targetLanguage);
    triggerDownload(new Blob([txt], { type: 'text/plain;charset=utf-8' }), `${safeSlug}-script.txt`);
    setExportStatus('Production script (.txt) downloaded.');
  };

  const handleExportMp4 = async () => {
    if (!videoUrl) {
      setExportError('Source video is missing.');
      return;
    }
    if (voicedCount === 0) {
      setExportError('Generate voiceover audio for your segments first.');
      return;
    }

    setExportError(null);
    setVideoProgress(0);
    setExportStatus('Rendering dubbed video with mixed audio and subtitles...');
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const mp4Blob = await exportDubbedVideoMp4(
        videoUrl,
        analysis.segments,
        originalVolume,
        voiceoverVolume,
        (pct, stage) => {
          setVideoProgress(pct);
          if (stage === 'encode') {
            setExportStatus('Encoding H.264 MP4 file for universal playback...');
          }
        },
        controller.signal,
        subtitleScale
      );
      triggerDownload(mp4Blob, `${safeSlug}-dubbed.mp4`);
      setExportStatus('Dubbed video (.mp4) downloaded.');
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'MP4 export failed.');
      setExportStatus(null);
    } finally {
      setVideoProgress(null);
      abortRef.current = null;
    }
  };

  const handleExportWebm = async () => {
    if (!videoUrl) {
      setExportError('Source video is missing.');
      return;
    }
    if (voicedCount === 0) {
      setExportError('Generate voiceover audio for your segments first.');
      return;
    }

    setExportError(null);
    setVideoProgress(0);
    setExportStatus('Rendering dubbed video (.webm) with mixed audio and subtitles...');
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const webmBlob = await exportDubbedVideoWebm(
        videoUrl,
        analysis.segments,
        originalVolume,
        voiceoverVolume,
        (pct) => setVideoProgress(pct),
        controller.signal,
        subtitleScale
      );
      triggerDownload(webmBlob, `${safeSlug}-dubbed.webm`);
      setExportStatus('Dubbed video (.webm) downloaded.');
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Video export failed.');
      setExportStatus(null);
    } finally {
      setVideoProgress(null);
      abortRef.current = null;
    }
  };

  return (
    <section className="rounded-lg border border-slate-800 bg-[#111827] p-6">
      <div className="border-b border-slate-800 pb-4">
        <h2 className="font-display text-lg font-semibold text-white">
          Export Dubbed Production
        </h2>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <span>{analysis.title}</span>
          <span aria-hidden="true">·</span>
          <span>Language: {targetLanguage}</span>
          <span aria-hidden="true">·</span>
          <span>Narrator: {narratorVoice} (Male)</span>
          <span aria-hidden="true">·</span>
          <span className="tabular-time">
            {voicedCount}/{analysis.segments.length} segments voiced
          </span>
        </div>
      </div>

      <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="flex flex-col justify-between rounded-md border border-slate-800 bg-[#0B0F17] p-5">
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Film className="h-4 w-4 text-blue-400" />
              Dubbed Video (.mp4 / .webm)
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
              Combines your source video, ducked original audio, synchronized narrator &amp;
              character voiceovers, and burned-in subtitles into standard H.264 MP4 or WebM.
            </p>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {videoProgress === null ? (
              <>
                <button
                  type="button"
                  disabled={voicedCount === 0 || !videoUrl}
                  onClick={handleExportMp4}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md bg-blue-600 px-3.5 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-45 whitespace-nowrap shrink-0"
                >
                  <Download className="h-3.5 w-3.5" />
                  Export MP4
                </button>
                <button
                  type="button"
                  disabled={voicedCount === 0 || !videoUrl}
                  onClick={handleExportWebm}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md border border-slate-700 bg-[#111827] px-3.5 text-xs font-medium text-slate-200 transition-colors hover:border-slate-500 hover:text-white disabled:opacity-45 whitespace-nowrap shrink-0"
                >
                  <Download className="h-3.5 w-3.5" />
                  Export WebM
                </button>
              </>
            ) : (
              <>
                <div className="flex-1 rounded bg-slate-800 p-1">
                  <div
                    style={{ width: `${videoProgress}%` }}
                    className="h-2 rounded-xs bg-blue-500 transition-all"
                  />
                </div>
                <span className="tabular-time text-xs text-slate-300">{videoProgress}%</span>
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  className="inline-flex h-8 items-center gap-1 rounded border border-slate-700 px-2.5 text-xs text-slate-300 hover:text-white"
                >
                  <X className="h-3.5 w-3.5" />
                  Cancel
                </button>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-col justify-between rounded-md border border-slate-800 bg-[#0B0F17] p-5">
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <FileAudio className="h-4 w-4 text-emerald-400" />
              Master Voiceover Track (.wav)
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
              Exports a single 24kHz uncompressed WAV track with every narrator and character
              clip aligned to its exact video timecode for external NLE editing.
            </p>
          </div>
          <div className="mt-4">
            <button
              type="button"
              disabled={voicedCount === 0}
              onClick={handleExportWav}
              className="inline-flex h-9 items-center gap-1.5 rounded-md border border-slate-700 bg-[#111827] px-3.5 text-xs font-medium text-white transition-colors hover:border-slate-500 disabled:opacity-45 whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" />
              Download Master WAV
            </button>
          </div>
        </div>

        <div className="flex flex-col justify-between rounded-md border border-slate-800 bg-[#0B0F17] p-5">
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <FileText className="h-4 w-4 text-amber-400" />
              Synchronized Subtitles (.srt)
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
              Standard SubRip subtitle file containing all timecoded narration and character
              dialogue lines in {targetLanguage}.
            </p>
          </div>
          <div className="mt-4">
            <button
              type="button"
              onClick={handleExportSrt}
              className="inline-flex h-9 items-center gap-1.5 rounded-md border border-slate-700 bg-[#111827] px-3.5 text-xs font-medium text-white transition-colors hover:border-slate-500 whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" />
              Download SRT
            </button>
          </div>
        </div>

        <div className="flex flex-col justify-between rounded-md border border-slate-800 bg-[#0B0F17] p-5">
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <FileText className="h-4 w-4 text-slate-300" />
              Production Script &amp; Cast Sheet (.txt)
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
              Plain-text breakdown including character voice casting, visual scene notes, source
              transcript, and translated recap script.
            </p>
          </div>
          <div className="mt-4">
            <button
              type="button"
              onClick={handleExportTxt}
              className="inline-flex h-9 items-center gap-1.5 rounded-md border border-slate-700 bg-[#111827] px-3.5 text-xs font-medium text-white transition-colors hover:border-slate-500 whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" />
              Download Script TXT
            </button>
          </div>
        </div>
      </div>

      {exportStatus && (
        <p className="mt-4 text-xs text-emerald-300">{exportStatus}</p>
      )}
      {exportError && (
        <div className="mt-4 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {exportError}
        </div>
      )}
    </section>
  );
};
