import {
  CharacterCast,
  ProjectAnalysis,
  RecapSegment,
  RecapTone,
  SegmentType,
  SpeakerGender,
} from '../types/studio';

export interface ScriptImportOptions {
  fileName?: string;
  targetLanguage: string;
  narratorVoice: string;
  recapTone?: RecapTone;
  videoDuration?: number;
}

export interface ImportedScriptResult {
  analysis: ProjectAnalysis;
  format: 'srt' | 'txt';
  importedNarratorVoice?: string;
  importedTargetLanguage?: string;
}

function makeId(prefix: string, index: number): string {
  return `${prefix}-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 6)}`;
}

function cleanTitleFromFilename(fileName?: string): string {
  if (!fileName) return 'Imported Dubbing Script';
  const stripped = fileName
    .replace(/\.(srt|txt)$/i, '')
    .replace(/-script$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return stripped || 'Imported Dubbing Script';
}

export function parseFlexibleTimecode(raw: string): number {
  const cleaned = raw.trim().replace(',', '.');
  const parts = cleaned.split(':');
  if (parts.length === 3) {
    const hrs = Number(parts[0]);
    const mins = Number(parts[1]);
    const secs = Number(parts[2]);
    if (Number.isFinite(hrs) && Number.isFinite(mins) && Number.isFinite(secs)) {
      return Number(Math.max(0, hrs * 3600 + mins * 60 + secs).toFixed(2));
    }
  } else if (parts.length === 2) {
    const mins = Number(parts[0]);
    const secs = Number(parts[1]);
    if (Number.isFinite(mins) && Number.isFinite(secs)) {
      return Number(Math.max(0, mins * 60 + secs).toFixed(2));
    }
  }
  const num = Number(cleaned);
  return Number.isFinite(num) && num >= 0 ? Number(num.toFixed(2)) : 0;
}

export function parseSrtToAnalysis(
  srtText: string,
  options: ScriptImportOptions
): ImportedScriptResult {
  const normalized = srtText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) {
    throw new Error('The .srt file is empty.');
  }

  const blocks = normalized.split(/\n\s*\n/);
  const segments: RecapSegment[] = [];
  const defaultSpeaker = options.recapTone === 'dialogue-only' ? 'Speaker 1' : 'Narrator';
  const defaultType: SegmentType = options.recapTone === 'dialogue-only' ? 'dialogue' : 'narration';

  const timeRegex =
    /^(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}|\d{1,2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}|\d{1,2}:\d{2}[,.]\d{1,3})/;

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    if (lines.length === 0) continue;

    let timeLineIdx = lines.findIndex((l) => timeRegex.test(l.trim()));
    if (timeLineIdx === -1) continue;

    const match = lines[timeLineIdx].trim().match(timeRegex);
    if (!match) continue;

    const startTime = parseFlexibleTimecode(match[1]);
    const rawEnd = parseFlexibleTimecode(match[2]);
    const endTime = rawEnd > startTime ? rawEnd : Number((startTime + 0.5).toFixed(2));

    const textLines = lines
      .slice(timeLineIdx + 1)
      .map((l) => l.replace(/<[^>]+>/g, '').trim())
      .filter(Boolean);
    const translatedText = textLines.join(' ').trim();
    if (!translatedText) continue;

    segments.push({
      id: makeId('srt', segments.length + 1),
      startTime,
      endTime,
      segmentType: defaultType,
      speakerName: defaultSpeaker,
      speakerGender: 'Male',
      sceneVisual: '',
      originalDialogue: '',
      translatedText,
      emotionStyle:
        defaultType === 'narration'
          ? 'Clear, engaging cinematic male movie recap narrator'
          : 'Natural expressive character dialogue',
    });
  }

  if (segments.length === 0) {
    throw new Error('No valid subtitle entries found in this .srt file.');
  }

  segments.sort((a, b) => a.startTime - b.startTime);
  const lastEnd = segments[segments.length - 1]?.endTime || 0;
  const duration =
    options.videoDuration && options.videoDuration > 0
      ? options.videoDuration
      : lastEnd;

  const characters: CharacterCast[] =
    defaultType === 'dialogue'
      ? [
          {
            id: makeId('char', 1),
            name: defaultSpeaker,
            gender: 'Male',
            description: 'Imported from SRT subtitles',
            voiceId: options.narratorVoice || 'Charon',
          },
        ]
      : [];

  return {
    format: 'srt',
    analysis: {
      title: cleanTitleFromFilename(options.fileName),
      detectedSourceLanguage: 'Imported SRT',
      synopsis: `Imported ${segments.length} synchronized subtitle lines from ${options.fileName || '.srt file'}.`,
      videoDurationSeconds: duration,
      characters,
      segments,
    },
  };
}

export function parseProductionScriptTxtToAnalysis(
  txtText: string,
  options: ScriptImportOptions
): ImportedScriptResult {
  const normalized = txtText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) {
    throw new Error('The .txt script file is empty.');
  }

  const lines = normalized.split('\n');
  let title = cleanTitleFromFilename(options.fileName);
  let detectedSourceLanguage = 'Imported Script';
  let importedTargetLanguage: string | undefined;
  let importedNarratorVoice: string | undefined;
  let synopsis = '';
  let shortDescription: string | undefined;
  let hashtags: string[] | undefined;
  let tags: string[] | undefined;

  const characters: CharacterCast[] = [];
  const segments: RecapSegment[] = [];

  type Section = 'header' | 'cast' | 'timeline';
  let section: Section = 'header';
  let currentSeg: RecapSegment | null = null;
  let readingScriptField = false;

  const flushCurrentSegment = () => {
    if (currentSeg) {
      currentSeg.translatedText = currentSeg.translatedText.trim();
      if (currentSeg.translatedText || currentSeg.originalDialogue) {
        segments.push(currentSeg);
      }
      currentSeg = null;
    }
    readingScriptField = false;
  };

  const timelineHeaderRegex =
    /^\[([^\]]+?)\s*-\s*([^\]]+?)\]\s*(NARRATION|DIALOGUE)\s*\|\s*(.+?)\s*\((Male|Female)\)\s*$/i;
  const castLineRegex =
    /^-\s*(.+?)\s*\((Male|Female)\)\s*->\s*Voice:\s*([^|\n]+?)(?:\s*\|\s*(.*))?$/i;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();

    if (trimmed === 'CHARACTER VOICE CAST:') {
      flushCurrentSegment();
      section = 'cast';
      continue;
    }
    if (trimmed === 'TIMELINE SCRIPT:') {
      flushCurrentSegment();
      section = 'timeline';
      continue;
    }
    if (/^-{10,}$/.test(trimmed)) {
      continue;
    }

    if (section === 'header') {
      if (trimmed.startsWith('TITLE:')) {
        title = trimmed.slice('TITLE:'.length).trim() || title;
      } else if (trimmed.startsWith('SOURCE LANGUAGE:')) {
        detectedSourceLanguage =
          trimmed.slice('SOURCE LANGUAGE:'.length).trim() || detectedSourceLanguage;
      } else if (trimmed.startsWith('TARGET LANGUAGE:')) {
        const val = trimmed.slice('TARGET LANGUAGE:'.length).trim();
        if (val) importedTargetLanguage = val;
      } else if (trimmed.startsWith('MAIN NARRATOR (MALE):')) {
        const val = trimmed.slice('MAIN NARRATOR (MALE):'.length).trim();
        if (val) importedNarratorVoice = val;
      } else if (trimmed.startsWith('SYNOPSIS:')) {
        synopsis = trimmed.slice('SYNOPSIS:'.length).trim();
      } else if (trimmed.startsWith('SHORT DESCRIPTION:')) {
        shortDescription = trimmed.slice('SHORT DESCRIPTION:'.length).trim() || undefined;
      } else if (trimmed.startsWith('HASHTAGS:')) {
        const rawTags = trimmed.slice('HASHTAGS:'.length).trim();
        hashtags = rawTags ? rawTags.split(/\s+/).filter(Boolean) : undefined;
      } else if (trimmed.startsWith('TAGS:')) {
        const rawTags = trimmed.slice('TAGS:'.length).trim();
        tags = rawTags
          ? rawTags
              .split(',')
              .map((t) => t.trim())
              .filter(Boolean)
          : undefined;
      }
      continue;
    }

    if (section === 'cast') {
      if (!trimmed) continue;
      const castMatch = trimmed.match(castLineRegex);
      if (castMatch) {
        const name = castMatch[1].trim();
        const gender: SpeakerGender =
          castMatch[2].toLowerCase() === 'female' ? 'Female' : 'Male';
        const voiceId = castMatch[3].trim();
        const description = (castMatch[4] || '').trim();
        characters.push({
          id: makeId('char', characters.length + 1),
          name,
          gender,
          voiceId,
          description,
        });
      }
      continue;
    }

    if (section === 'timeline') {
      const segMatch = trimmed.match(timelineHeaderRegex);
      if (segMatch) {
        flushCurrentSegment();
        const startTime = parseFlexibleTimecode(segMatch[1]);
        const rawEnd = parseFlexibleTimecode(segMatch[2]);
        const endTime = rawEnd > startTime ? rawEnd : Number((startTime + 0.5).toFixed(2));
        const segmentType: SegmentType =
          segMatch[3].toUpperCase() === 'NARRATION' ? 'narration' : 'dialogue';
        const speakerName = segMatch[4].trim();
        const speakerGender: SpeakerGender =
          segMatch[5].toLowerCase() === 'female' ? 'Female' : 'Male';

        currentSeg = {
          id: makeId('seg', segments.length + 1),
          startTime,
          endTime,
          segmentType,
          speakerName,
          speakerGender,
          sceneVisual: '',
          originalDialogue: '',
          translatedText: '',
          emotionStyle:
            segmentType === 'narration'
              ? 'Clear, engaging cinematic male movie recap narrator'
              : 'Natural expressive character dialogue',
        };
        continue;
      }

      if (!currentSeg) continue;

      if (trimmed.startsWith('Visual:')) {
        readingScriptField = false;
        currentSeg.sceneVisual = trimmed.slice('Visual:'.length).trim();
      } else if (trimmed.startsWith('Original:')) {
        readingScriptField = false;
        currentSeg.originalDialogue = trimmed.slice('Original:'.length).trim();
      } else if (/^Script\s*\([^)]*\):/i.test(trimmed)) {
        readingScriptField = true;
        currentSeg.translatedText = trimmed.replace(/^Script\s*\([^)]*\):\s*/i, '').trim();
      } else if (trimmed.startsWith('Delivery:')) {
        readingScriptField = false;
        const delivery = trimmed.slice('Delivery:'.length).trim();
        if (delivery) currentSeg.emotionStyle = delivery;
      } else if (readingScriptField && trimmed) {
        currentSeg.translatedText = `${currentSeg.translatedText}\n${trimmed}`.trim();
      }
    }
  }

  flushCurrentSegment();

  if (segments.length === 0) {
    throw new Error(
      'Could not find TIMELINE SCRIPT segments in this .txt file. Make sure it is a Production Script & Cast Sheet exported from KinoDub Studio.'
    );
  }

  segments.sort((a, b) => a.startTime - b.startTime);

  // Auto-populate missing dialogue characters if cast list was incomplete
  const existingCharNames = new Set(characters.map((c) => c.name.toLowerCase()));
  for (const seg of segments) {
    if (seg.segmentType === 'dialogue' && !existingCharNames.has(seg.speakerName.toLowerCase())) {
      existingCharNames.add(seg.speakerName.toLowerCase());
      characters.push({
        id: makeId('char', characters.length + 1),
        name: seg.speakerName,
        gender: seg.speakerGender,
        description: 'Imported from script',
        voiceId: seg.speakerGender === 'Female' ? 'Kore' : 'Charon',
      });
    }
  }

  const lastEnd = segments[segments.length - 1]?.endTime || 0;
  const duration =
    options.videoDuration && options.videoDuration > 0
      ? options.videoDuration
      : lastEnd;

  return {
    format: 'txt',
    importedNarratorVoice,
    importedTargetLanguage,
    analysis: {
      title,
      shortDescription,
      hashtags,
      tags,
      detectedSourceLanguage,
      synopsis:
        synopsis ||
        `Imported ${segments.length} timeline segments from ${options.fileName || '.txt script'}.`,
      videoDurationSeconds: duration,
      characters,
      segments,
    },
  };
}

export function importScriptFileContent(
  fileName: string,
  content: string,
  options: ScriptImportOptions
): ImportedScriptResult {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.srt')) {
    return parseSrtToAnalysis(content, { ...options, fileName });
  }
  if (lower.endsWith('.txt')) {
    return parseProductionScriptTxtToAnalysis(content, { ...options, fileName });
  }
  if (content.includes('TIMELINE SCRIPT:') || content.includes('CHARACTER VOICE CAST:')) {
    return parseProductionScriptTxtToAnalysis(content, { ...options, fileName });
  }
  return parseSrtToAnalysis(content, { ...options, fileName });
}
