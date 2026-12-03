import React, { useRef, useState } from 'react';
import { Check, Copy, Download, FileAudio, FileText, Film, RefreshCw, X } from 'lucide-react';
import { ProjectAnalysis } from '../types/studio';
import {
  buildMasterVoiceoverWav,
  exportDubbedVideoMp4,
  exportDubbedVideoWebm,
  exportScriptTxt,
  exportSubtitlesSrt,
  exportViaServerJob,
  uploadVideoInChunks,
} from '../utils/audioMixer';

interface ExportViewProps {
  analysis: ProjectAnalysis | null;
  videoFile: File | null;
  videoUrl: string | null;
  videoDuration: number;
  serverVideoId: string | null;
  onServerVideoUploaded: (id: string) => void;
  narratorVoice: string;
  targetLanguage: string;
  originalVolume: number;
  voiceoverVolume: number;
  subtitleScale: number;
  isGeneratingMetadata: boolean;
  onUpdateMetadata: (
    patch: Partial<Pick<ProjectAnalysis, 'title' | 'shortDescription' | 'hashtags' | 'tags'>>
  ) => void;
  onGenerateMetadata: () => void;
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
  videoFile,
  videoUrl,
  videoDuration,
  serverVideoId,
  onServerVideoUploaded,
  narratorVoice,
  targetLanguage,
  originalVolume,
  voiceoverVolume,
  subtitleScale,
  isGeneratingMetadata,
  onUpdateMetadata,
  onGenerateMetadata,
}) => {
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [videoProgress, setVideoProgress] = useState<number | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const handleCopyText = (key: string, text: string) => {
    if (!text.trim()) return;
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  };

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
    setVideoProgress(0);
    setExportStatus('Building timeline-synced master WAV on server...');
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const { downloadUrl, filename } = await exportViaServerJob({
        format: 'wav',
        videoDuration,
        segments: analysis.segments,
        originalVolume,
        voiceoverVolume,
        subtitleScale,
        fileSlug: safeSlug,
        onProgress: (pct, statusText) => {
          setVideoProgress(pct);
          if (statusText) setExportStatus(statusText);
        },
        signal: controller.signal,
      });
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setExportStatus('Master voiceover WAV downloaded.');
    } catch (err) {
      if (videoDuration <= 1800 && !(err instanceof Error && err.message.includes('cancelled'))) {
        try {
          setExportStatus('Rendering WAV locally...');
          const wavBlob = await buildMasterVoiceoverWav(analysis.segments, videoDuration);
          triggerDownload(wavBlob, `${safeSlug}-voiceover.wav`);
          setExportStatus('Master voiceover WAV downloaded.');
          return;
        } catch (fallbackErr) {
          setExportError(fallbackErr instanceof Error ? fallbackErr.message : 'WAV export failed.');
          setExportStatus(null);
          return;
        }
      }
      setExportError(err instanceof Error ? err.message : 'WAV export failed.');
      setExportStatus(null);
    } finally {
      setVideoProgress(null);
      abortRef.current = null;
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
    setExportStatus('Preparing server-side H.264 MP4 export...');
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      let activeServerVideoId = serverVideoId;
      if (!activeServerVideoId && videoFile) {
        setExportStatus('Uploading source video to server for MP4 rendering...');
        const uploaded = await uploadVideoInChunks(
          videoFile,
          (pct) => {
            setVideoProgress(Math.round(pct * 0.2));
            setExportStatus(`Uploading video to server (${pct}%)...`);
          },
          controller.signal
        );
        activeServerVideoId = uploaded.serverVideoId;
        onServerVideoUploaded(activeServerVideoId);
      }

      if (activeServerVideoId) {
        const { downloadUrl, filename } = await exportViaServerJob({
          serverVideoId: activeServerVideoId,
          format: 'mp4',
          videoDuration,
          segments: analysis.segments,
          originalVolume,
          voiceoverVolume,
          subtitleScale,
          fileSlug: safeSlug,
          onProgress: (pct, statusText) => {
            setVideoProgress(pct);
            if (statusText) setExportStatus(statusText);
          },
          signal: controller.signal,
        });
        const a = document.createElement('a');
        a.href = downloadUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setExportStatus('Dubbed video (.mp4) downloaded.');
        return;
      }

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
              Combines your source video, ducked original audio, synchronized voiceovers, and
              burned-in subtitles. Server-side FFmpeg MP4 export supports long 2h+ movies quickly.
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

      {/* Social & YouTube Publishing Kit */}
      <div className="mt-6 rounded-md border border-slate-800 bg-[#0B0F17] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div>
            <h3 className="text-sm font-semibold text-white">
              Publish &amp; Hook Kit — Movie Title, Short Description, Hashtags &amp; Tags
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">
              Ready-to-paste upload metadata generated from your video analysis.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                const hashtagsLine = (analysis.hashtags || []).join(' ');
                const fullBundle = [
                  analysis.title,
                  '',
                  analysis.shortDescription || analysis.synopsis || '',
                  '',
                  hashtagsLine,
                ]
                  .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
                  .join('\n');
                handleCopyText('all', fullBundle);
              }}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-700 bg-[#111827] px-3 text-xs font-medium text-slate-200 hover:border-slate-500 hover:text-white whitespace-nowrap shrink-0"
            >
              {copiedKey === 'all' ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              {copiedKey === 'all' ? 'Copied All' : 'Copy Post Kit'}
            </button>
            <button
              type="button"
              disabled={isGeneratingMetadata}
              onClick={onGenerateMetadata}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isGeneratingMetadata ? 'animate-spin' : ''}`} />
              {isGeneratingMetadata ? 'Generating...' : 'Regenerate Title & Tags'}
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-300">Movie Title</span>
              <button
                type="button"
                onClick={() => handleCopyText('title', analysis.title)}
                className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-white"
              >
                {copiedKey === 'title' ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                {copiedKey === 'title' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <input
              type="text"
              value={analysis.title}
              onChange={(e) => onUpdateMetadata({ title: e.target.value })}
              className="w-full rounded-md border border-slate-800 bg-[#111827] px-3 py-2 text-sm text-white focus:border-blue-500 focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-300">
                Hashtags (Popular Trend &amp; Hook Key)
              </span>
              <button
                type="button"
                onClick={() => handleCopyText('hashtags', (analysis.hashtags || []).join(' '))}
                className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-white"
              >
                {copiedKey === 'hashtags' ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                {copiedKey === 'hashtags' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <input
              type="text"
              value={(analysis.hashtags || []).join(' ')}
              onChange={(e) => {
                const parsed = e.target.value
                  .split(/[\s,]+/)
                  .map((t) => t.trim())
                  .filter(Boolean)
                  .map((t) => (t.startsWith('#') ? t : `#${t}`));
                onUpdateMetadata({ hashtags: parsed });
              }}
              placeholder="#MovieRecap #MustWatch #FilmSummary"
              className="w-full rounded-md border border-slate-800 bg-[#111827] px-3 py-2 font-mono text-xs text-blue-300 focus:border-blue-500 focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-300">
                Short Description of Video Analysis
              </span>
              <button
                type="button"
                onClick={() =>
                  handleCopyText('desc', analysis.shortDescription || analysis.synopsis || '')
                }
                className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-white"
              >
                {copiedKey === 'desc' ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                {copiedKey === 'desc' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <textarea
              rows={3}
              value={analysis.shortDescription ?? analysis.synopsis ?? ''}
              onChange={(e) => onUpdateMetadata({ shortDescription: e.target.value })}
              className="w-full rounded-md border border-slate-800 bg-[#111827] px-3 py-2 text-xs leading-relaxed text-slate-100 focus:border-blue-500 focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-300">
                Tags (Popular Use Keywords)
              </span>
              <button
                type="button"
                onClick={() => handleCopyText('tags', (analysis.tags || []).join(', '))}
                className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-white"
              >
                {copiedKey === 'tags' ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                {copiedKey === 'tags' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <textarea
              rows={3}
              value={(analysis.tags || []).join(', ')}
              onChange={(e) => {
                const parsed = e.target.value
                  .split(',')
                  .map((t) => t.trim())
                  .filter(Boolean);
                onUpdateMetadata({ tags: parsed });
              }}
              placeholder="movie recap, film summary, thriller explained..."
              className="w-full rounded-md border border-slate-800 bg-[#111827] px-3 py-2 text-xs leading-relaxed text-slate-200 focus:border-blue-500 focus:outline-none"
            />
          </div>
        </div>
      </div>
    </section>
  );
};
