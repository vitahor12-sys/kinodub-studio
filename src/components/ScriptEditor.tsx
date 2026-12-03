import React, { useRef, useState } from 'react';
import {
  Check,
  Copy,
  Hash,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Volume2,
} from 'lucide-react';
import {
  CharacterCast,
  ProjectAnalysis,
  RecapSegment,
  SegmentType,
} from '../types/studio';
import { formatTimecode } from '../utils/audioMixer';

interface ScriptEditorProps {
  analysis: ProjectAnalysis | null;
  narratorVoice: string;
  targetLanguage: string;
  activeSegmentId: string | null;
  isBatchSynthesizing: boolean;
  batchProgress: { done: number; total: number } | null;
  isGeneratingMetadata: boolean;
  onUpdateTitle: (title: string) => void;
  onUpdateMetadata: (
    patch: Partial<Pick<ProjectAnalysis, 'title' | 'shortDescription' | 'hashtags' | 'tags'>>
  ) => void;
  onGenerateMetadata: () => void;
  onUpdateSegment: (segId: string, patch: Partial<RecapSegment>) => void;
  onAddSegment: () => void;
  onDeleteSegment: (segId: string) => void;
  onSeekTo: (time: number, segId: string) => void;
  onSynthesizeSegment: (segId: string) => void;
  onSynthesizeAll: (onlyMissing: boolean) => void;
  onStopBatchTts?: () => void;
}

export const ScriptEditor: React.FC<ScriptEditorProps> = ({
  analysis,
  narratorVoice,
  targetLanguage,
  activeSegmentId,
  isBatchSynthesizing,
  batchProgress,
  isGeneratingMetadata,
  onUpdateTitle,
  onUpdateMetadata,
  onGenerateMetadata,
  onUpdateSegment,
  onAddSegment,
  onDeleteSegment,
  onSeekTo,
  onSynthesizeSegment,
  onSynthesizeAll,
  onStopBatchTts,
}) => {
  const [filterType, setFilterType] = useState<'all' | SegmentType | 'seo'>('all');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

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
      <section className="flex min-h-[520px] flex-col items-center justify-center rounded-lg border border-slate-800 bg-[#111827] px-6 py-16 text-center">
        <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-lg border border-slate-800 bg-[#0B0F17] text-slate-400">
          <Volume2 className="h-5 w-5" />
        </div>
        <h2 className="font-display text-base font-semibold text-white">
          Synchronized Script Editor
        </h2>
        <p className="mt-1.5 max-w-sm text-sm text-slate-400">
          Upload a video and run Gemini multimodal analysis to generate a time-synced recap script
          with Male Narrator lines and multi-speaker character dialogue.
        </p>
      </section>
    );
  }

  const segments = [...analysis.segments].sort((a, b) => a.startTime - b.startTime);
  const filteredSegments =
    filterType === 'all' ? segments : segments.filter((s) => s.segmentType === filterType);

  const synthesizedCount = segments.filter((s) => Boolean(s.audioBase64)).length;
  const coveredSeconds = segments.reduce(
    (sum, s) => sum + Math.max(0, s.endTime - s.startTime),
    0
  );
  const coveragePct =
    analysis.videoDurationSeconds > 0
      ? Math.min(100, Math.round((coveredSeconds / analysis.videoDurationSeconds) * 100))
      : null;

  const playSegmentAudio = (audioBase64: string) => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
    }
    const audio = new Audio(`data:audio/wav;base64,${audioBase64}`);
    previewAudioRef.current = audio;
    audio.play().catch(() => {});
  };

  const resolveCharacterForSegment = (seg: RecapSegment): CharacterCast | undefined => {
    return analysis.characters.find(
      (c) => c.name.toLowerCase() === seg.speakerName.toLowerCase()
    );
  };

  return (
    <section className="flex flex-col rounded-lg border border-slate-800 bg-[#111827]">
      {/* Script Header & Batch Voice Controls */}
      <div className="border-b border-slate-800 p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <input
              type="text"
              value={analysis.title}
              onChange={(e) => onUpdateTitle(e.target.value)}
              aria-label="Project title"
              className="w-full bg-transparent font-display text-lg font-semibold text-white focus:outline-none"
            />
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-400">
              <span>Source: {analysis.detectedSourceLanguage}</span>
              <span aria-hidden="true">·</span>
              <span>Target: {targetLanguage}</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-time">
                {synthesizedCount}/{segments.length} voiced
              </span>
              {analysis.videoDurationSeconds > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-time text-blue-300">
                    {formatTimecode(
                      segments.length > 0
                        ? Math.min(
                            analysis.videoDurationSeconds,
                            segments[segments.length - 1].endTime
                          )
                        : 0
                    )}{' '}
                    / {formatTimecode(analysis.videoDurationSeconds)} ({coveragePct ?? 0}% active)
                  </span>
                </>
              )}
            </div>
            {analysis.synopsis && (
              <p className="mt-2 text-xs leading-relaxed text-slate-400">{analysis.synopsis}</p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={isBatchSynthesizing || segments.length === 0}
              onClick={() => onSynthesizeAll(synthesizedCount > 0 && synthesizedCount < segments.length)}
              className="inline-flex h-9 items-center gap-1.5 rounded-md bg-blue-600 px-3.5 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <Sparkles className="h-3.5 w-3.5" />
              {isBatchSynthesizing && batchProgress
                ? `Synthesizing ${batchProgress.done}/${batchProgress.total}...`
                : synthesizedCount === segments.length
                  ? 'Regenerate All Audio'
                  : synthesizedCount > 0
                    ? `Generate Missing (${segments.length - synthesizedCount})`
                    : 'Generate All Voiceovers'}
            </button>

            {isBatchSynthesizing && onStopBatchTts && (
              <button
                type="button"
                onClick={onStopBatchTts}
                className="inline-flex h-9 items-center rounded-md border border-red-500/40 bg-red-500/10 px-3 text-xs font-medium text-red-300 hover:bg-red-500/20 whitespace-nowrap shrink-0"
              >
                Stop
              </button>
            )}

            <button
              type="button"
              onClick={onAddSegment}
              className="inline-flex h-9 items-center gap-1 rounded-md border border-slate-700 bg-[#0B0F17] px-3 text-xs font-medium text-slate-200 transition-colors hover:border-slate-500 hover:text-white whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Line
            </button>
          </div>
        </div>

        {/* Filter Segmented Control */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex flex-wrap items-center gap-1 rounded-md bg-[#0B0F17] p-1">
            {(['all', 'narration', 'dialogue', 'seo'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilterType(tab)}
                className={`inline-flex items-center gap-1 rounded px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  filterType === tab
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab === 'seo' && <Hash className="h-3 w-3 text-blue-400" />}
                {tab === 'all'
                  ? `All (${segments.length})`
                  : tab === 'narration'
                    ? `Narration (${segments.filter((s) => s.segmentType === 'narration').length})`
                    : tab === 'dialogue'
                      ? `Dialogue (${segments.filter((s) => s.segmentType === 'dialogue').length})`
                      : 'Title & Tags'}
              </button>
            ))}
          </div>

          <span className="text-xs text-slate-500">
            Narrator Voice: {narratorVoice} (Male)
          </span>
        </div>
      </div>

      {filterType === 'seo' ? (
        <div className="space-y-4 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div>
              <h3 className="text-sm font-semibold text-white">
                Movie Title, Short Description, Hashtags &amp; Tags
              </h3>
              <p className="mt-0.5 text-xs text-slate-400">
                Generated from your video analysis for YouTube, TikTok, Reels &amp; Facebook.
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
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-700 bg-[#0B0F17] px-3 text-xs font-medium text-slate-200 hover:border-slate-500 hover:text-white whitespace-nowrap shrink-0"
              >
                {copiedKey === 'all' ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                {copiedKey === 'all' ? 'Copied Post Kit' : 'Copy All'}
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

          {/* Movie Title */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-slate-300">
                Movie / Hook Title
              </label>
              <button
                type="button"
                onClick={() => handleCopyText('title', analysis.title)}
                className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-white"
              >
                {copiedKey === 'title' ? (
                  <Check className="h-3 w-3 text-emerald-400" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {copiedKey === 'title' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <input
              type="text"
              value={analysis.title}
              onChange={(e) => onUpdateMetadata({ title: e.target.value })}
              placeholder="Catchy movie recap title..."
              className="w-full rounded-md border border-slate-800 bg-[#0B0F17] px-3 py-2 text-sm text-white placeholder:text-slate-600 focus:border-blue-500 focus:outline-none"
            />
          </div>

          {/* Short Description */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-slate-300">
                Short Description of Video Analysis
              </label>
              <button
                type="button"
                onClick={() =>
                  handleCopyText('desc', analysis.shortDescription || analysis.synopsis || '')
                }
                className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-white"
              >
                {copiedKey === 'desc' ? (
                  <Check className="h-3 w-3 text-emerald-400" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {copiedKey === 'desc' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <textarea
              rows={3}
              value={analysis.shortDescription ?? analysis.synopsis ?? ''}
              onChange={(e) => onUpdateMetadata({ shortDescription: e.target.value })}
              placeholder="Engaging 2-4 sentence hook description..."
              className="w-full rounded-md border border-slate-800 bg-[#0B0F17] px-3 py-2 text-sm leading-relaxed text-slate-100 placeholder:text-slate-600 focus:border-blue-500 focus:outline-none"
            />
          </div>

          {/* Hashtags */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-slate-300">
                Hashtags — Popular Trend &amp; Hook Key ({(analysis.hashtags || []).length})
              </label>
              <button
                type="button"
                onClick={() => handleCopyText('hashtags', (analysis.hashtags || []).join(' '))}
                className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-white"
              >
                {copiedKey === 'hashtags' ? (
                  <Check className="h-3 w-3 text-emerald-400" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {copiedKey === 'hashtags' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <textarea
              rows={2}
              value={(analysis.hashtags || []).join(' ')}
              onChange={(e) => {
                const parsed = e.target.value
                  .split(/[\s,]+/)
                  .map((t) => t.trim())
                  .filter(Boolean)
                  .map((t) => (t.startsWith('#') ? t : `#${t}`));
                onUpdateMetadata({ hashtags: parsed });
              }}
              placeholder="#MovieRecap #MustWatch #StoryExplained ..."
              className="w-full rounded-md border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-blue-300 placeholder:text-slate-600 focus:border-blue-500 focus:outline-none"
            />
          </div>

          {/* Popular Use Tags */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-slate-300">
                Tags — Popular Search Keywords ({(analysis.tags || []).length})
              </label>
              <button
                type="button"
                onClick={() => handleCopyText('tags', (analysis.tags || []).join(', '))}
                className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-white"
              >
                {copiedKey === 'tags' ? (
                  <Check className="h-3 w-3 text-emerald-400" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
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
              placeholder="movie recap, film summary, thriller explained, story recap..."
              className="w-full rounded-md border border-slate-800 bg-[#0B0F17] px-3 py-2 text-xs leading-relaxed text-slate-200 placeholder:text-slate-600 focus:border-blue-500 focus:outline-none"
            />
          </div>
        </div>
      ) : (
      /* Synchronized Timeline Rows */
      <div className="max-h-[680px] divide-y divide-slate-800 overflow-y-auto">
        {filteredSegments.map((seg) => {
          const isActive = seg.id === activeSegmentId;
          const slotDuration = Math.max(0.2, seg.endTime - seg.startTime);
          const matchedChar = resolveCharacterForSegment(seg);
          const effectiveVoice =
            seg.segmentType === 'narration'
              ? narratorVoice
              : matchedChar?.voiceId || 'Kore';

          return (
            <div
              key={seg.id}
              className={`p-4 transition-colors ${
                isActive ? 'bg-blue-500/8' : 'hover:bg-slate-900/60'
              }`}
            >
              {/* Top Row: Timecodes, Role Selector, Voice Assignment, Actions */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onSeekTo(seg.startTime, seg.id)}
                    title="Jump video to this scene"
                    className="inline-flex h-7 items-center gap-1 rounded border border-slate-700 bg-[#0B0F17] px-2 text-xs text-slate-200 hover:border-blue-500 hover:text-white whitespace-nowrap shrink-0"
                  >
                    <Play className="h-3 w-3" />
                    <span className="tabular-time">{formatTimecode(seg.startTime)}</span>
                  </button>

                  <div className="flex items-center gap-1 text-xs text-slate-400">
                    <input
                      type="number"
                      step={0.1}
                      min={0}
                      value={seg.startTime}
                      onChange={(e) =>
                        onUpdateSegment(seg.id, {
                          startTime: Math.max(0, Number(e.target.value)),
                        })
                      }
                      aria-label="Start time seconds"
                      className="tabular-time h-7 w-16 rounded border border-slate-800 bg-[#0B0F17] px-1.5 text-xs text-slate-200 focus:border-blue-500 focus:outline-none"
                    />
                    <span>–</span>
                    <input
                      type="number"
                      step={0.1}
                      min={seg.startTime + 0.2}
                      value={seg.endTime}
                      onChange={(e) =>
                        onUpdateSegment(seg.id, {
                          endTime: Math.max(seg.startTime + 0.2, Number(e.target.value)),
                        })
                      }
                      aria-label="End time seconds"
                      className="tabular-time h-7 w-16 rounded border border-slate-800 bg-[#0B0F17] px-1.5 text-xs text-slate-200 focus:border-blue-500 focus:outline-none"
                    />
                    <span className="tabular-time text-slate-500">
                      ({slotDuration.toFixed(1)}s)
                    </span>
                    {seg.audioDuration && (
                      <span
                        className={`tabular-time text-[11px] ${
                          seg.audioDuration > slotDuration + 0.05
                            ? 'text-amber-300'
                            : 'text-emerald-300'
                        }`}
                      >
                        {seg.audioDuration > slotDuration + 0.05
                          ? `· TTS ${seg.audioDuration.toFixed(1)}s (${(
                              seg.audioDuration / Math.max(0.3, slotDuration - 0.04)
                            ).toFixed(2)}x → ${slotDuration.toFixed(1)}s)`
                          : `· TTS ${seg.audioDuration.toFixed(1)}s (1.0x)`}
                      </span>
                    )}
                  </div>

                  {/* Role Switch: Narration (Male) vs Character Dialogue */}
                  <select
                    value={seg.segmentType}
                    onChange={(e) => {
                      const nextType = e.target.value as SegmentType;
                      if (nextType === 'narration') {
                        onUpdateSegment(seg.id, {
                          segmentType: 'narration',
                          speakerName: 'Narrator',
                          speakerGender: 'Male',
                          audioBase64: undefined,
                        });
                      } else {
                        const firstChar = analysis.characters[0];
                        onUpdateSegment(seg.id, {
                          segmentType: 'dialogue',
                          speakerName: firstChar?.name || 'Character 1',
                          speakerGender: firstChar?.gender || 'Female',
                          audioBase64: undefined,
                        });
                      }
                    }}
                    className="h-7 rounded border border-slate-700 bg-[#0B0F17] px-2 text-xs text-slate-200 focus:border-blue-500 focus:outline-none"
                  >
                    <option value="narration">Narration (Male)</option>
                    <option value="dialogue">Character Dialogue</option>
                  </select>

                  {seg.segmentType === 'dialogue' ? (
                    <select
                      value={seg.speakerName}
                      onChange={(e) => {
                        const char = analysis.characters.find(
                          (c) => c.name === e.target.value
                        );
                        onUpdateSegment(seg.id, {
                          speakerName: e.target.value,
                          speakerGender: char?.gender || seg.speakerGender,
                          audioBase64: undefined,
                        });
                      }}
                      className="h-7 rounded border border-slate-700 bg-[#0B0F17] px-2 text-xs text-amber-300 focus:border-blue-500 focus:outline-none"
                    >
                      {analysis.characters.length === 0 && (
                        <option value={seg.speakerName}>{seg.speakerName}</option>
                      )}
                      {analysis.characters.map((ch) => (
                        <option key={ch.id} value={ch.name}>
                          {ch.name} ({ch.gender} · {ch.voiceId})
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="text-xs text-blue-300">
                      Voice: {narratorVoice} (Male)
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  {seg.audioBase64 && (
                    <button
                      type="button"
                      onClick={() => playSegmentAudio(seg.audioBase64!)}
                      className="inline-flex h-7 items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 whitespace-nowrap shrink-0"
                    >
                      <Volume2 className="h-3 w-3" />
                      Play ({seg.audioDuration?.toFixed(1)}s)
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={seg.isSynthesizing}
                    onClick={() => onSynthesizeSegment(seg.id)}
                    className="inline-flex h-7 items-center gap-1 rounded border border-slate-700 bg-[#0B0F17] px-2.5 text-xs font-medium text-slate-200 hover:border-slate-500 hover:text-white disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    {seg.isSynthesizing
                      ? 'Synthesizing...'
                      : seg.audioBase64
                        ? 'Re-voice'
                        : `Voice (${effectiveVoice})`}
                  </button>

                  <button
                    type="button"
                    onClick={() => onDeleteSegment(seg.id)}
                    aria-label="Delete segment"
                    className="inline-flex h-7 w-7 items-center justify-center rounded text-slate-500 hover:bg-slate-800 hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* Visual & Original Context Metadata */}
              <div className="mt-2.5 flex flex-col gap-1 text-xs text-slate-400">
                <div>
                  <span className="text-slate-500">Scene:</span> {seg.sceneVisual}
                </div>
                {seg.originalDialogue && (
                  <div>
                    <span className="text-slate-500">Source Audio:</span> {seg.originalDialogue}
                  </div>
                )}
              </div>

              {/* Editable Translated Script & Delivery Style */}
              <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-4">
                <textarea
                  rows={2}
                  value={seg.translatedText}
                  onChange={(e) =>
                    onUpdateSegment(seg.id, {
                      translatedText: e.target.value,
                      audioBase64: undefined,
                    })
                  }
                  placeholder="Enter translated narration or dialogue..."
                  className="sm:col-span-3 rounded-md border border-slate-800 bg-[#0B0F17] px-3 py-2 text-sm text-white placeholder:text-slate-600 focus:border-blue-500 focus:outline-none"
                />
                <input
                  type="text"
                  value={seg.emotionStyle}
                  onChange={(e) =>
                    onUpdateSegment(seg.id, {
                      emotionStyle: e.target.value,
                      audioBase64: undefined,
                    })
                  }
                  placeholder="Delivery style (e.g. Tense)"
                  aria-label="Voice delivery style"
                  className="h-10 sm:h-auto rounded-md border border-slate-800 bg-[#0B0F17] px-3 py-2 text-xs text-slate-300 placeholder:text-slate-600 focus:border-blue-500 focus:outline-none"
                />
              </div>

              {seg.synthesisError && (
                <p className="mt-2 text-xs text-red-400">{seg.synthesisError}</p>
              )}
            </div>
          );
        })}
      </div>
      )}
    </section>
  );
};
