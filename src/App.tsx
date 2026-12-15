import { useCallback, useEffect, useRef, useState } from 'react';
import { ExportView } from './components/ExportView';
import {
  GeminiKeyStatusData,
  GeminiKeyStatusPanel,
} from './components/GeminiKeyStatusPanel';
import { ScriptEditor } from './components/ScriptEditor';
import { VideoStage } from './components/VideoStage';
import { VoiceCastPanel } from './components/VoiceCastPanel';
import {
  MALE_NARRATOR_VOICES,
  getDefaultVoiceForGender,
} from './constants/voices';
import {
  CharacterCast,
  NarrationDepth,
  ProjectAnalysis,
  RecapSegment,
  RecapTone,
  SpeakerGender,
  TtsProvider,
} from './types/studio';
import { uploadVideoInChunks } from './utils/audioMixer';
import { importScriptFileContent } from './utils/scriptImporter';

type StudioTab = 'workspace' | 'voices' | 'export';

export default function App() {
  const [activeTab, setActiveTab] = useState<StudioTab>('workspace');

  // Source video state
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoDuration, setVideoDuration] = useState<number>(0);
  const [serverVideoId, setServerVideoId] = useState<string | null>(null);

  // Studio configuration
  const [targetLanguage, setTargetLanguage] = useState<string>('English');
  const [recapTone, setRecapTone] = useState<RecapTone>('movie-recap');
  const [narrationDepth, setNarrationDepth] = useState<NarrationDepth>('detailed');
  const [narratorVoice, setNarratorVoice] = useState<string>(MALE_NARRATOR_VOICES[0].id);
  const [ttsProvider, setTtsProvider] = useState<TtsProvider>('gemini');

  // Audio & subtitle preview controls
  const [originalVolume, setOriginalVolume] = useState<number>(0.15);
  const [voiceoverVolume, setVoiceoverVolume] = useState<number>(1.0);
  const [subtitleScale, setSubtitleScale] = useState<number>(1.0);
  const [dubPreviewEnabled, setDubPreviewEnabled] = useState<boolean>(true);

  // Analysis & script state
  const [analysis, setAnalysis] = useState<ProjectAnalysis | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState<boolean>(false);
  const [isReanalyzingGaps, setIsReanalyzingGaps] = useState<boolean>(false);
  const [isPausing, setIsPausing] = useState<boolean>(false);
  const [activeAnalyzeJobId, setActiveAnalyzeJobId] = useState<string | null>(null);
  const [pausedResumeInfo, setPausedResumeInfo] = useState<{
    completedParts: number;
    totalParts: number;
    nextPart: number;
    progressPct: number;
    segmentsCount: number;
  } | null>(null);
  const [isTranslating, setIsTranslating] = useState<boolean>(false);
  const [isEnriching, setIsEnriching] = useState<boolean>(false);
  const [isGeneratingMetadata, setIsGeneratingMetadata] = useState<boolean>(false);
  const [analyzeStatus, setAnalyzeStatus] = useState<string>('');
  const [analyzeProgress, setAnalyzeProgress] = useState<number | null>(null);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [isImportedScript, setIsImportedScript] = useState<boolean>(false);
  const [geminiKeyStatus, setGeminiKeyStatus] = useState<GeminiKeyStatusData | null>(null);

  // Playback & batch TTS state
  const [activeSegmentId, setActiveSegmentId] = useState<string | null>(null);
  const [seekRequest, setSeekRequest] = useState<{ time: number; seq: number } | null>(null);
  const [isBatchSynthesizing, setIsBatchSynthesizing] = useState<boolean>(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);

  const hiddenPickerRef = useRef<HTMLInputElement | null>(null);
  const batchCancelRef = useRef<boolean>(false);

  const fetchGeminiKeyStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/gemini/status');
      if (!res.ok) return;
      const data = (await res.json()) as GeminiKeyStatusData;
      setGeminiKeyStatus(data);
    } catch {
      // ignore transient status poll failures
    }
  }, []);

  useEffect(() => {
    void fetchGeminiKeyStatus();
  }, [fetchGeminiKeyStatus]);

  useEffect(() => {
    const isBusy =
      isAnalyzing ||
      isBatchSynthesizing ||
      isTranslating ||
      isEnriching ||
      isGeneratingMetadata;
    if (!isBusy) return;
    const timer = window.setInterval(() => {
      void fetchGeminiKeyStatus();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [
    isAnalyzing,
    isBatchSynthesizing,
    isTranslating,
    isEnriching,
    isGeneratingMetadata,
    fetchGeminiKeyStatus,
  ]);

  useEffect(() => {
    return () => {
      if (videoUrl) URL.revokeObjectURL(videoUrl);
    };
  }, [videoUrl]);

  useEffect(() => {
    if (!videoFile || isAnalyzing || isReanalyzingGaps) return;
    let cancelled = false;

    const params = new URLSearchParams({
      filename: videoFile.name,
      totalSize: String(videoFile.size),
      targetLanguage,
      recapTone,
      narrationDepth,
    });

    fetch(`/api/analyze-checkpoint?${params.toString()}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        if (data.hasCheckpoint && data.resumeInfo) {
          setPausedResumeInfo(data.resumeInfo);
          setAnalyzeProgress(data.resumeInfo.progressPct);
          setAnalyzeStatus(
            `Saved progress found: Part ${data.resumeInfo.completedParts}/${data.resumeInfo.totalParts} (${data.resumeInfo.segmentsCount} scenes). Click Continue to resume.`
          );
          if (data.partialResult && !analysis) {
            setAnalysis(data.partialResult as ProjectAnalysis);
          }
        } else {
          setPausedResumeInfo(null);
          setAnalyzeStatus((prev) =>
            prev.startsWith('Saved progress found:') || prev.startsWith('Paused') ? '' : prev
          );
          setAnalyzeProgress((prev) => (pausedResumeInfo ? null : prev));
        }
      })
      .catch(() => {
        // ignore checkpoint probe failure
      });

    return () => {
      cancelled = true;
    };
  }, [videoFile, targetLanguage, recapTone, narrationDepth]);

  const handleSelectFile = (file: File) => {
    const keepImported = isImportedScript && !videoFile && Boolean(analysis);
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    const nextUrl = URL.createObjectURL(file);
    setVideoFile(file);
    setVideoUrl(nextUrl);
    setVideoDuration(0);
    setServerVideoId(null);
    if (!keepImported) {
      setAnalysis(null);
      setIsImportedScript(false);
    }
    setPausedResumeInfo(null);
    setActiveAnalyzeJobId(null);
    setIsPausing(false);
    setAnalyzeError(null);
    setImportError(null);
    setAnalyzeStatus('');
    setAnalyzeProgress(null);
    setActiveSegmentId(null);
    setActiveTab('workspace');
  };

  const handleImportScriptFile = async (file: File) => {
    setImportError(null);
    setAnalyzeError(null);
    try {
      const content = await file.text();
      const imported = importScriptFileContent(file.name, content, {
        fileName: file.name,
        targetLanguage,
        narratorVoice,
        recapTone,
        videoDuration,
      });
      if (imported.importedNarratorVoice) {
        const validNarrator = MALE_NARRATOR_VOICES.some(
          (v) => v.id === imported.importedNarratorVoice
        );
        if (validNarrator) {
          setNarratorVoice(imported.importedNarratorVoice);
        }
      }
      if (imported.importedTargetLanguage) {
        setTargetLanguage(imported.importedTargetLanguage);
      }
      setAnalysis(imported.analysis);
      setIsImportedScript(true);
      setPausedResumeInfo(null);
      setActiveSegmentId(imported.analysis.segments[0]?.id || null);
      setAnalyzeStatus(
        `Imported ${imported.analysis.segments.length} segments from ${file.name} (${imported.format.toUpperCase()}) — no video analysis needed.`
      );
      setAnalyzeProgress(null);
      setActiveTab('workspace');
    } catch (err) {
      setImportError(
        err instanceof Error ? err.message : 'Failed to import script file.'
      );
    }
  };

  const handlePauseAnalysis = async () => {
    if (!activeAnalyzeJobId || isPausing) return;
    setIsPausing(true);
    setAnalyzeStatus('Pausing after current part finishes...');
    try {
      await fetch(`/api/analyze-jobs/${encodeURIComponent(activeAnalyzeJobId)}/pause`, {
        method: 'POST',
      });
    } catch {
      // ignore pause request transport failure
    }
  };

  const handleAnalyzeVideo = async (resume = true) => {
    if (!videoFile) return;
    setIsAnalyzing(true);
    setIsPausing(false);
    setAnalyzeError(null);
    if (!resume) {
      if (pausedResumeInfo) {
        setAnalysis(null);
      }
      setPausedResumeInfo(null);
      setAnalyzeProgress(0);
    } else if (pausedResumeInfo) {
      setAnalyzeProgress(pausedResumeInfo.progressPct);
    } else {
      setAnalyzeProgress(0);
    }

    try {
      let activeServerVideoId = serverVideoId;
      let effectiveDur = videoDuration;

      if (!activeServerVideoId) {
        setAnalyzeStatus('Uploading video to server...');
        const uploaded = await uploadVideoInChunks(videoFile, (pct) => {
          setAnalyzeProgress(Math.round(pct * 0.25));
          setAnalyzeStatus(`Uploading video to server (${pct}%)...`);
        });
        activeServerVideoId = uploaded.serverVideoId;
        setServerVideoId(activeServerVideoId);
        if (uploaded.durationSeconds > 0) {
          effectiveDur = uploaded.durationSeconds;
          setVideoDuration(uploaded.durationSeconds);
        }
      }

      setAnalyzeStatus(
        resume && pausedResumeInfo
          ? `Resuming from Part ${pausedResumeInfo.nextPart}/${pausedResumeInfo.totalParts}...`
          : 'Starting multimodal video analysis...'
      );

      const startRes = await fetch('/api/analyze-jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverVideoId: activeServerVideoId,
          targetLanguage,
          recapTone,
          narrationDepth,
          videoDuration: effectiveDur,
          resume,
        }),
      });
      const startData = await startRes.json();
      if (!startRes.ok || !startData.jobId) {
        throw new Error(startData.error || 'Unable to start video analysis.');
      }

      const jobId = String(startData.jobId);
      setActiveAnalyzeJobId(jobId);

      let consecutivePollErrors = 0;
      while (true) {
        await new Promise((r) => setTimeout(r, 2000));
        let pollRes: Response;
        try {
          pollRes = await fetch(`/api/analyze-jobs/${encodeURIComponent(jobId)}`);
          consecutivePollErrors = 0;
        } catch (pollErr) {
          consecutivePollErrors += 1;
          if (consecutivePollErrors >= 8) {
            throw pollErr;
          }
          setAnalyzeStatus('Reconnecting to analysis progress...');
          continue;
        }
        const job = await pollRes.json();
        if (!pollRes.ok) {
          throw new Error(job.error || 'Lost connection to video analysis job.');
        }

        const jobPct = Number(job.progressPct || 0);
        setAnalyzeProgress(25 + Math.round(jobPct * 0.75));
        const countNote = job.segmentsCount > 0 ? ` · ${job.segmentsCount} scenes ready` : '';
        setAnalyzeStatus(`${job.statusMessage || 'Analyzing video...'}${countNote}`);

        if (job.status === 'paused') {
          if (job.partialResult) {
            setAnalysis(job.partialResult as ProjectAnalysis);
          }
          setPausedResumeInfo(job.resumeInfo || null);
          setAnalyzeProgress(job.resumeInfo?.progressPct ?? jobPct);
          setAnalyzeStatus(
            job.statusMessage || 'Paused — click Continue to resume from your saved progress.'
          );
          setAnalyzeError(job.error ? String(job.error) : null);
          break;
        }

        if (job.status === 'completed' && job.result) {
          const data = job.result as ProjectAnalysis;
          setAnalysis(data);
          setPausedResumeInfo(null);
          if (!effectiveDur && data.videoDurationSeconds > 0) {
            setVideoDuration(data.videoDurationSeconds);
          }
          setAnalyzeStatus('');
          setAnalyzeProgress(null);
          break;
        }
        if (job.status === 'failed') {
          throw new Error(job.error || 'Video analysis failed.');
        }
      }
    } catch (err) {
      setAnalyzeError(err instanceof Error ? err.message : 'Unable to analyze video.');
      setAnalyzeStatus('');
      setAnalyzeProgress(null);
    } finally {
      setIsAnalyzing(false);
      setIsPausing(false);
      setActiveAnalyzeJobId(null);
    }
  };

  const handleRetranslate = async () => {
    if (!analysis) return;
    setIsTranslating(true);
    setAnalyzeError(null);
    setAnalyzeStatus(`Adapting script and timing to ${targetLanguage}...`);

    try {
      const res = await fetch('/api/translate-script', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: analysis.title,
          synopsis: analysis.synopsis,
          sourceLanguage: analysis.detectedSourceLanguage,
          targetLanguage,
          recapTone,
          narrationDepth,
          segments: analysis.segments,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Translation failed.');
      }

      const translationMap = new Map<
        string,
        { translatedText: string; emotionStyle: string }
      >();
      for (const item of data.translations || []) {
        translationMap.set(item.id, {
          translatedText: item.translatedText,
          emotionStyle: item.emotionStyle,
        });
      }

      setAnalysis((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          title: data.title || prev.title,
          synopsis: data.synopsis || prev.synopsis,
          shortDescription: data.shortDescription || prev.shortDescription,
          hashtags: Array.isArray(data.hashtags) && data.hashtags.length > 0 ? data.hashtags : prev.hashtags,
          tags: Array.isArray(data.tags) && data.tags.length > 0 ? data.tags : prev.tags,
          segments: prev.segments.map((seg) => {
            const updated = translationMap.get(seg.id);
            if (!updated) return seg;
            return {
              ...seg,
              translatedText: updated.translatedText,
              emotionStyle: updated.emotionStyle,
              audioBase64: undefined,
              audioDuration: undefined,
              synthesisError: undefined,
            };
          }),
        };
      });
      setAnalyzeStatus('');
    } catch (err) {
      setAnalyzeError(err instanceof Error ? err.message : 'Script translation failed.');
      setAnalyzeStatus('');
    } finally {
      setIsTranslating(false);
    }
  };

  const handleEnrichScript = async () => {
    if (!analysis) return;
    setIsEnriching(true);
    setAnalyzeError(null);
    setAnalyzeStatus('Expanding scene descriptions and connecting story flow across timeline gaps...');

    try {
      const res = await fetch('/api/enrich-script', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: analysis.title,
          synopsis: analysis.synopsis,
          detectedSourceLanguage: analysis.detectedSourceLanguage,
          targetLanguage,
          recapTone,
          narrationDepth,
          videoDurationSeconds: videoDuration || analysis.videoDurationSeconds,
          characters: analysis.characters,
          segments: analysis.segments,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Story expansion failed.');
      }

      setAnalysis((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          title: data.title || prev.title,
          synopsis: data.synopsis || prev.synopsis,
          characters: Array.isArray(data.characters) ? data.characters : prev.characters,
          segments: Array.isArray(data.segments) ? data.segments : prev.segments,
        };
      });
      setAnalyzeStatus('');
    } catch (err) {
      setAnalyzeError(err instanceof Error ? err.message : 'Unable to expand script.');
      setAnalyzeStatus('');
    } finally {
      setIsEnriching(false);
    }
  };

  const handleReanalyzeGaps = async () => {
    if (!videoFile || !analysis || isAnalyzing || isReanalyzingGaps) return;
    setIsReanalyzingGaps(true);
    setIsPausing(false);
    setAnalyzeError(null);
    setAnalyzeProgress(5);
    setAnalyzeStatus('Preparing to re-analyze empty timeline gaps...');

    try {
      let activeServerVideoId = serverVideoId;
      let effectiveDur = videoDuration || analysis.videoDurationSeconds;

      const ensureUploadedOnServer = async () => {
        setAnalyzeStatus('Uploading video to server for gap extraction...');
        const uploaded = await uploadVideoInChunks(videoFile, (pct) => {
          setAnalyzeProgress(Math.round(pct * 0.2));
          setAnalyzeStatus(`Uploading video to server (${pct}%)...`);
        });
        setServerVideoId(uploaded.serverVideoId);
        if (uploaded.durationSeconds > 0) {
          effectiveDur = uploaded.durationSeconds;
          setVideoDuration(uploaded.durationSeconds);
        }
        return uploaded.serverVideoId;
      };

      if (!activeServerVideoId) {
        activeServerVideoId = await ensureUploadedOnServer();
      }

      const compactExistingSegments = analysis.segments.map((s) => ({
        id: s.id,
        startTime: s.startTime,
        endTime: s.endTime,
        segmentType: s.segmentType,
        speakerName: s.speakerName,
        speakerGender: s.speakerGender,
        sceneVisual: s.sceneVisual,
        originalDialogue: s.originalDialogue,
        translatedText: s.translatedText,
        emotionStyle: s.emotionStyle,
      }));

      let startRes = await fetch('/api/reanalyze-gaps-jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverVideoId: activeServerVideoId,
          targetLanguage,
          recapTone,
          narrationDepth,
          videoDuration: effectiveDur,
          existingCharacters: analysis.characters,
          existingSegments: compactExistingSegments,
        }),
      });

      if (startRes.status === 404) {
        activeServerVideoId = await ensureUploadedOnServer();
        startRes = await fetch('/api/reanalyze-gaps-jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            serverVideoId: activeServerVideoId,
            targetLanguage,
            recapTone,
            narrationDepth,
            videoDuration: effectiveDur,
            existingCharacters: analysis.characters,
            existingSegments: compactExistingSegments,
          }),
        });
      }

      const startData = await startRes.json();
      if (!startRes.ok || !startData.jobId) {
        throw new Error(startData.error || 'Unable to start missing-gap re-analysis.');
      }

      const jobId = String(startData.jobId);
      setActiveAnalyzeJobId(jobId);

      let consecutivePollErrors = 0;
      while (true) {
        await new Promise((r) => setTimeout(r, 1500));
        let pollRes: Response;
        try {
          pollRes = await fetch(`/api/analyze-jobs/${encodeURIComponent(jobId)}`);
          consecutivePollErrors = 0;
        } catch (pollErr) {
          consecutivePollErrors += 1;
          if (consecutivePollErrors >= 8) {
            throw pollErr;
          }
          setAnalyzeStatus('Reconnecting to gap re-analysis progress...');
          continue;
        }

        const job = await pollRes.json();
        if (!pollRes.ok) {
          throw new Error(job.error || 'Lost connection to gap re-analysis job.');
        }

        const jobPct = Number(job.progressPct || 0);
        setAnalyzeProgress(jobPct);
        const recoveredCount = Number(job.segmentsCount || 0);
        const countNote = recoveredCount > 0 ? ` · ${recoveredCount} new lines found` : '';
        setAnalyzeStatus(`${job.statusMessage || 'Scanning missing gaps...'}${countNote}`);

        if (job.status === 'completed' && job.result) {
          const resultData = job.result as {
            addedSegments?: RecapSegment[];
            characters?: CharacterCast[];
            gapsChecked?: number;
          };
          const added = Array.isArray(resultData.addedSegments) ? resultData.addedSegments : [];

          if (added.length > 0) {
            setAnalysis((prev) => {
              if (!prev) return prev;
              const merged = [...prev.segments, ...added].sort((a, b) => a.startTime - b.startTime);
              return {
                ...prev,
                characters: Array.isArray(resultData.characters)
                  ? resultData.characters
                  : prev.characters,
                segments: merged,
              };
            });
          }

          setAnalyzeProgress(null);
          setAnalyzeStatus(
            added.length > 0
              ? `Added ${added.length} recovered line${added.length === 1 ? '' : 's'} into ${resultData.gapsChecked ?? 0} empty gap${resultData.gapsChecked === 1 ? '' : 's'}.`
              : `Checked ${resultData.gapsChecked ?? 0} empty gap${resultData.gapsChecked === 1 ? '' : 's'} — no extra spoken lines found.`
          );
          break;
        }

        if (job.status === 'failed') {
          throw new Error(job.error || 'Gap re-analysis failed.');
        }
      }
    } catch (err) {
      setAnalyzeError(err instanceof Error ? err.message : 'Unable to re-analyze empty gaps.');
      setAnalyzeStatus('');
      setAnalyzeProgress(null);
    } finally {
      setIsReanalyzingGaps(false);
      setIsPausing(false);
      setActiveAnalyzeJobId(null);
    }
  };

  const handleGenerateMetadata = async () => {
    if (!analysis) return;
    setIsGeneratingMetadata(true);
    setAnalyzeError(null);
    setAnalyzeStatus(`Generating catchy movie title, hashtags, tags & short description in ${targetLanguage}...`);

    try {
      const res = await fetch('/api/generate-metadata', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: analysis.title,
          synopsis: analysis.synopsis,
          detectedSourceLanguage: analysis.detectedSourceLanguage,
          targetLanguage,
          recapTone,
          segments: analysis.segments,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Metadata generation failed.');
      }

      setAnalysis((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          title: data.title || prev.title,
          shortDescription: data.shortDescription || prev.shortDescription,
          hashtags: Array.isArray(data.hashtags) ? data.hashtags : prev.hashtags,
          tags: Array.isArray(data.tags) ? data.tags : prev.tags,
        };
      });
      setAnalyzeStatus('');
    } catch (err) {
      setAnalyzeError(err instanceof Error ? err.message : 'Unable to generate title and tags.');
      setAnalyzeStatus('');
    } finally {
      setIsGeneratingMetadata(false);
    }
  };

  const handleUpdateMetadata = (
    patch: Partial<Pick<ProjectAnalysis, 'title' | 'shortDescription' | 'hashtags' | 'tags'>>
  ) => {
    setAnalysis((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const resolveVoiceForSegment = (
    seg: RecapSegment,
    currentAnalysis: ProjectAnalysis
  ): string => {
    if (seg.segmentType === 'narration') {
      return narratorVoice;
    }
    const matched = currentAnalysis.characters.find(
      (c) => c.name.toLowerCase() === seg.speakerName.toLowerCase()
    );
    if (matched) return matched.voiceId;
    return getDefaultVoiceForGender(seg.speakerGender);
  };

  const clampSegmentsToVideo = (segments: RecapSegment[], maxDuration: number): RecapSegment[] => {
    const sorted = [...segments].sort((a, b) => a.startTime - b.startTime);
    const hasDur = Number.isFinite(maxDuration) && maxDuration > 0;
    const aligned: RecapSegment[] = [];

    for (let idx = 0; idx < sorted.length; idx++) {
      const seg = { ...sorted[idx] };
      if (hasDur) {
        seg.startTime = Number(Math.max(0, Math.min(seg.startTime, maxDuration - 0.5)).toFixed(2));
        seg.endTime = Number(
          Math.max(seg.startTime + 0.5, Math.min(seg.endTime, maxDuration)).toFixed(2)
        );
      }
      if (idx > 0) {
        const prev = aligned[idx - 1];
        if (seg.startTime < prev.endTime + 0.08) {
          if (seg.startTime >= prev.startTime + 0.9) {
            prev.endTime = Number((seg.startTime - 0.08).toFixed(2));
          } else {
            seg.startTime = Number((prev.endTime + 0.08).toFixed(2));
            seg.endTime = Number(
              Math.max(
                seg.startTime + 0.5,
                hasDur ? Math.min(seg.endTime, maxDuration) : seg.endTime
              ).toFixed(2)
            );
          }
        }
      }
      aligned.push(seg);
    }

    return aligned;
  };

  const synthesizeSegmentById = async (segId: string, snapshot?: ProjectAnalysis) => {
    const current = snapshot || analysis;
    if (!current) return;
    const targetSeg = current.segments.find((s) => s.id === segId);
    if (!targetSeg || !targetSeg.translatedText.trim()) return;

    const voiceName = resolveVoiceForSegment(targetSeg, current);

    setAnalysis((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        segments: prev.segments.map((s) =>
          s.id === segId ? { ...s, isSynthesizing: true, synthesisError: undefined } : s
        ),
      };
    });

    try {
      const effectiveProvider: TtsProvider = targetSeg.ttsProvider || ttsProvider;
      const res = await fetch('/api/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: targetSeg.translatedText,
          voiceName,
          mode: targetSeg.segmentType,
          emotionStyle: targetSeg.emotionStyle,
          speakerName: targetSeg.speakerName,
          ttsProvider: effectiveProvider,
          edgeVoice: targetSeg.edgeVoiceId,
          targetLanguage,
          speakerGender: targetSeg.speakerGender,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Voice generation failed.');
      }

      setAnalysis((prev) => {
        if (!prev) return prev;
        const maxDur = videoDuration > 0 ? videoDuration : prev.videoDurationSeconds;
        const updatedSegments = prev.segments.map((s) =>
          s.id === segId
            ? {
                ...s,
                isSynthesizing: false,
                audioBase64: data.audioBase64,
                audioDuration: data.durationSeconds,
                serverAudioId: data.serverAudioId,
                synthesisError: undefined,
              }
            : s
        );
        return {
          ...prev,
          segments: clampSegmentsToVideo(updatedSegments, maxDur),
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'TTS generation failed.';
      setAnalysis((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          segments: prev.segments.map((s) =>
            s.id === segId ? { ...s, isSynthesizing: false, synthesisError: msg } : s
          ),
        };
      });
    } finally {
      void fetchGeminiKeyStatus();
    }
  };

  const handleSynthesizeQueue = async (queue: RecapSegment[]) => {
    if (!analysis || queue.length === 0) return;

    batchCancelRef.current = false;
    setIsBatchSynthesizing(true);
    setBatchProgress({ done: 0, total: queue.length });

    let nextIndex = 0;
    let completed = 0;
    const concurrency = Math.min(3, queue.length);

    const worker = async () => {
      while (!batchCancelRef.current) {
        const idx = nextIndex++;
        if (idx >= queue.length) break;
        await synthesizeSegmentById(queue[idx].id, analysis);
        completed++;
        setBatchProgress({ done: completed, total: queue.length });
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    setIsBatchSynthesizing(false);
    setBatchProgress(null);
    void fetchGeminiKeyStatus();
  };

  const handleSynthesizeAll = async (onlyMissing: boolean) => {
    if (!analysis) return;
    const queue = [...analysis.segments]
      .sort((a, b) => a.startTime - b.startTime)
      .filter((s) => (onlyMissing ? !s.audioBase64 : true));
    await handleSynthesizeQueue(queue);
  };

  const handleRetryErrors = async () => {
    if (!analysis) return;
    const queue = [...analysis.segments]
      .sort((a, b) => a.startTime - b.startTime)
      .filter((s) => Boolean(s.synthesisError));
    await handleSynthesizeQueue(queue);
  };

  const handleStopBatchTts = () => {
    batchCancelRef.current = true;
  };

  const handleNarratorVoiceChange = (voiceId: string) => {
    setNarratorVoice(voiceId);
    setAnalysis((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        segments: prev.segments.map((s) =>
          s.segmentType === 'narration'
            ? { ...s, audioBase64: undefined, audioDuration: undefined }
            : s
        ),
      };
    });
  };

  const handleUpdateCharacter = (charId: string, patch: Partial<CharacterCast>) => {
    setAnalysis((prev) => {
      if (!prev) return prev;
      const target = prev.characters.find((c) => c.id === charId);
      const nextCharacters = prev.characters.map((c) =>
        c.id === charId ? { ...c, ...patch } : c
      );
      const nextSegments = prev.segments.map((seg) => {
        if (
          seg.segmentType === 'dialogue' &&
          target &&
          seg.speakerName.toLowerCase() === target.name.toLowerCase()
        ) {
          return {
            ...seg,
            speakerGender: patch.gender ?? seg.speakerGender,
            audioBase64: undefined,
            audioDuration: undefined,
          };
        }
        return seg;
      });
      return {
        ...prev,
        characters: nextCharacters,
        segments: nextSegments,
      };
    });
  };

  const handleAddCharacter = (name: string, gender: SpeakerGender) => {
    const newChar: CharacterCast = {
      id: `char-${Date.now()}`,
      name,
      gender,
      description: 'Custom added speaking character',
      voiceId: getDefaultVoiceForGender(gender),
    };
    setAnalysis((prev) => {
      if (!prev) {
        return {
          title: 'Untitled Recap Project',
          detectedSourceLanguage: 'Foreign Language',
          synopsis: '',
          videoDurationSeconds: videoDuration,
          characters: [newChar],
          segments: [],
        };
      }
      return {
        ...prev,
        characters: [...prev.characters, newChar],
      };
    });
  };

  const handleUpdateSegment = (segId: string, patch: Partial<RecapSegment>) => {
    setAnalysis((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        segments: prev.segments.map((s) => (s.id === segId ? { ...s, ...patch } : s)),
      };
    });
  };

  const handleAddSegment = () => {
    setAnalysis((prev) => {
      if (!prev) return prev;
      const sorted = [...prev.segments].sort((a, b) => a.startTime - b.startTime);
      const lastEnd = sorted.length > 0 ? sorted[sorted.length - 1].endTime : 0;
      const startTime = Number(lastEnd.toFixed(1));
      const endTime = Number((startTime + 3.5).toFixed(1));
      const isDialogueOnly = recapTone === 'dialogue-only';
      const firstChar = prev.characters[0];
      const newSeg: RecapSegment = isDialogueOnly
        ? {
            id: `seg-${Date.now()}`,
            startTime,
            endTime,
            segmentType: 'dialogue',
            speakerName: firstChar?.name || 'Speaker 1',
            speakerGender: firstChar?.gender || 'Male',
            sceneVisual: 'Spoken dialogue line',
            originalDialogue: '',
            translatedText: 'New translated dialogue line.',
            emotionStyle: 'Natural conversational delivery',
          }
        : {
            id: `seg-${Date.now()}`,
            startTime,
            endTime,
            segmentType: 'narration',
            speakerName: 'Narrator',
            speakerGender: 'Male',
            sceneVisual: 'Custom scene note',
            originalDialogue: '',
            translatedText: 'Meanwhile, the next moment changes everything.',
            emotionStyle: 'Engaging cinematic male narrator',
          };
      return {
        ...prev,
        segments: [...prev.segments, newSeg],
      };
    });
  };

  const handleDeleteSegment = (segId: string) => {
    setAnalysis((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        segments: prev.segments.filter((s) => s.id !== segId),
      };
    });
  };

  const handleVideoTimeUpdate = (time: number) => {
    if (!analysis) return;
    const match = analysis.segments.find(
      (s) => time >= s.startTime && time <= s.endTime
    );
    setActiveSegmentId(match ? match.id : null);
  };

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100">
      <input
        ref={hiddenPickerRef}
        type="file"
        accept="video/mp4,video/webm,video/quicktime,video/x-matroska,video/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleSelectFile(f);
          e.target.value = '';
        }}
      />

      {/* Top Navigation Bar (Strict 3-Zone Contract) */}
      <header className="border-b border-slate-800 bg-[#0B0F17]">
        <div className="mx-auto flex h-16 max-w-[1440px] items-center justify-between gap-8 px-6">
          <a
            href="#workspace"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab('workspace');
            }}
            className="font-display text-lg font-semibold tracking-tight text-white whitespace-nowrap shrink-0"
          >
            KinoDub Studio
          </a>

          <nav className="flex items-center gap-6 text-sm font-medium">
            <button
              type="button"
              onClick={() => setActiveTab('workspace')}
              className={`border-b-2 py-5 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'workspace'
                  ? 'border-blue-500 text-white'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              Workspace
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('voices')}
              className={`border-b-2 py-5 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'voices'
                  ? 'border-blue-500 text-white'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              Voice Cast
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('export')}
              className={`border-b-2 py-5 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'export'
                  ? 'border-blue-500 text-white'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              Export
            </button>
          </nav>

          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={() => {
                if (analysis) {
                  setActiveTab('export');
                } else {
                  hiddenPickerRef.current?.click();
                }
              }}
              className="rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-500 whitespace-nowrap shrink-0"
            >
              {analysis ? 'Export Mix' : 'Upload Video'}
            </button>
          </div>
        </div>
      </header>

      {/* Main Studio Viewport */}
      <main className="mx-auto max-w-[1440px] px-6 py-6">
        {activeTab === 'workspace' && (
          <div className="space-y-4">
            <GeminiKeyStatusPanel
              status={geminiKeyStatus}
              onRefresh={() => void fetchGeminiKeyStatus()}
            />
            <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-12">
            {/* Left Column: Video Preview, Timeline, Analysis & Voice Summary */}
            <div className="flex flex-col gap-4 lg:col-span-6">
              <VideoStage
                videoUrl={videoUrl}
                videoFileName={videoFile?.name || ''}
                videoDuration={videoDuration}
                targetLanguage={targetLanguage}
                recapTone={recapTone}
                narrationDepth={narrationDepth}
                segments={analysis?.segments || []}
                activeSegmentId={activeSegmentId}
                isAnalyzing={isAnalyzing}
                isPausing={isPausing}
                canPause={Boolean(activeAnalyzeJobId)}
                pausedResumeInfo={pausedResumeInfo}
                analyzeStatus={analyzeStatus}
                analyzeProgress={analyzeProgress}
                analyzeError={analyzeError}
                hasAnalysis={Boolean(analysis)}
                originalVolume={originalVolume}
                voiceoverVolume={voiceoverVolume}
                subtitleScale={subtitleScale}
                dubPreviewEnabled={dubPreviewEnabled}
                onSelectFile={handleSelectFile}
                onVideoDurationLoaded={(dur) => {
                  setVideoDuration(dur);
                  setAnalysis((prev) =>
                    prev && dur > 0 ? { ...prev, videoDurationSeconds: dur } : prev
                  );
                }}
                onTargetLanguageChange={setTargetLanguage}
                onRecapToneChange={setRecapTone}
                onNarrationDepthChange={setNarrationDepth}
                onAnalyze={() => void handleAnalyzeVideo(true)}
                onAnalyzeFresh={() => void handleAnalyzeVideo(false)}
                onPauseAnalysis={() => void handlePauseAnalysis()}
                onReanalyzeGaps={() => void handleReanalyzeGaps()}
                isReanalyzingGaps={isReanalyzingGaps}
                onRetranslate={handleRetranslate}
                isTranslating={isTranslating}
                onEnrichScript={handleEnrichScript}
                isEnriching={isEnriching}
                onOriginalVolumeChange={setOriginalVolume}
                onVoiceoverVolumeChange={setVoiceoverVolume}
                onSubtitleScaleChange={setSubtitleScale}
                onToggleDubPreview={() => setDubPreviewEnabled((v) => !v)}
                onTimeUpdate={handleVideoTimeUpdate}
                seekRequest={seekRequest}
                onImportScriptFile={(f) => void handleImportScriptFile(f)}
                importError={importError}
              />

              {/* Quick Voice Casting Strip */}
              <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-slate-800 bg-[#111827] px-4 py-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
                  <span className="font-medium text-white">Voice Cast</span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span>
                    {recapTone === 'dialogue-only'
                      ? 'Pure Dialogue Dub (No Narrator)'
                      : `Narrator: ${narratorVoice} (Male Only)`}
                  </span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span>
                    Characters:{' '}
                    {analysis && analysis.characters.length > 0
                      ? analysis.characters
                          .map((c) => `${c.name} (${c.gender} · ${c.voiceId})`)
                          .join(', ')
                      : 'Detected automatically on analysis'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('voices')}
                  className="text-xs font-medium text-blue-400 transition-colors hover:text-blue-300 whitespace-nowrap shrink-0"
                >
                  Configure Voices
                </button>
              </div>
            </div>

            {/* Right Column: Synchronized Recap & Dialogue Script Editor */}
            <div className="lg:col-span-6">
              <ScriptEditor
                analysis={analysis}
                narratorVoice={narratorVoice}
                targetLanguage={targetLanguage}
                ttsProvider={ttsProvider}
                onTtsProviderChange={setTtsProvider}
                activeSegmentId={activeSegmentId}
                isBatchSynthesizing={isBatchSynthesizing}
                batchProgress={batchProgress}
                isGeneratingMetadata={isGeneratingMetadata}
                onUpdateTitle={(title) =>
                  setAnalysis((prev) => (prev ? { ...prev, title } : prev))
                }
                onUpdateMetadata={handleUpdateMetadata}
                onGenerateMetadata={handleGenerateMetadata}
                onUpdateSegment={handleUpdateSegment}
                onAddSegment={handleAddSegment}
                onDeleteSegment={handleDeleteSegment}
                onSeekTo={(time, segId) => {
                  setActiveSegmentId(segId);
                  setSeekRequest((prev) => ({ time, seq: (prev?.seq || 0) + 1 }));
                }}
                onSynthesizeSegment={(segId) => synthesizeSegmentById(segId)}
                onSynthesizeAll={handleSynthesizeAll}
                onRetryErrors={handleRetryErrors}
                onStopBatchTts={handleStopBatchTts}
                onImportScriptFile={(f) => void handleImportScriptFile(f)}
                importError={importError}
              />
            </div>
          </div>
          </div>
        )}

        {activeTab === 'voices' && (
          <VoiceCastPanel
            narratorVoice={narratorVoice}
            characters={analysis?.characters || []}
            targetLanguage={targetLanguage}
            onNarratorVoiceChange={handleNarratorVoiceChange}
            onUpdateCharacter={handleUpdateCharacter}
            onAddCharacter={handleAddCharacter}
          />
        )}

        {activeTab === 'export' && (
          <ExportView
            analysis={analysis}
            videoFile={videoFile}
            videoUrl={videoUrl}
            videoDuration={videoDuration}
            serverVideoId={serverVideoId || analysis?.serverVideoId || null}
            onServerVideoUploaded={setServerVideoId}
            narratorVoice={narratorVoice}
            targetLanguage={targetLanguage}
            originalVolume={originalVolume}
            voiceoverVolume={voiceoverVolume}
            subtitleScale={subtitleScale}
            isGeneratingMetadata={isGeneratingMetadata}
            onUpdateMetadata={handleUpdateMetadata}
            onGenerateMetadata={handleGenerateMetadata}
          />
        )}
      </main>
    </div>
  );
}
