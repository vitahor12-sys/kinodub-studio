import React, { useRef, useState } from 'react';
import { Mic, Plus, Volume2 } from 'lucide-react';
import {
  ALL_VOICES,
  FEMALE_CHARACTER_VOICES,
  MALE_NARRATOR_VOICES,
  getDefaultVoiceForGender,
} from '../constants/voices';
import { CharacterCast, SpeakerGender } from '../types/studio';

interface VoiceCastPanelProps {
  narratorVoice: string;
  characters: CharacterCast[];
  targetLanguage: string;
  onNarratorVoiceChange: (voiceId: string) => void;
  onUpdateCharacter: (charId: string, patch: Partial<CharacterCast>) => void;
  onAddCharacter: (name: string, gender: SpeakerGender) => void;
}

export const VoiceCastPanel: React.FC<VoiceCastPanelProps> = ({
  narratorVoice,
  characters,
  targetLanguage,
  onNarratorVoiceChange,
  onUpdateCharacter,
  onAddCharacter,
}) => {
  const [auditioningId, setAuditioningId] = useState<string | null>(null);
  const [auditionError, setAuditionError] = useState<string | null>(null);
  const [newCharName, setNewCharName] = useState('');
  const [newCharGender, setNewCharGender] = useState<SpeakerGender>('Female');
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const previewVoice = async (
    key: string,
    voiceName: string,
    mode: 'narration' | 'dialogue',
    speakerName: string
  ) => {
    setAuditionError(null);
    setAuditioningId(key);
    try {
      const sampleText =
        mode === 'narration'
          ? `Storyteller voice preview in ${targetLanguage}. Watching the scene unfold step by step.`
          : `Hello, this is ${speakerName} speaking in the scene.`;

      const res = await fetch('/api/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: sampleText,
          voiceName,
          mode,
          speakerName,
          emotionStyle:
            mode === 'narration'
              ? 'Clear cinematic male movie recap narrator'
              : 'Natural expressive character dialogue',
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Voice preview failed.');
      }

      if (audioRef.current) {
        audioRef.current.pause();
      }
      const audio = new Audio(`data:audio/wav;base64,${data.audioBase64}`);
      audioRef.current = audio;
      await audio.play();
    } catch (err) {
      setAuditionError(err instanceof Error ? err.message : 'Unable to preview voice.');
    } finally {
      setAuditioningId(null);
    }
  };

  const selectedNarrator =
    MALE_NARRATOR_VOICES.find((v) => v.id === narratorVoice) || MALE_NARRATOR_VOICES[0];

  const handleAddSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newCharName.trim();
    if (!trimmed) return;
    onAddCharacter(trimmed, newCharGender);
    setNewCharName('');
  };

  return (
    <div className="flex flex-col gap-6">
      {/* Main Storytelling Narrator (Strictly 1 Male Voice) */}
      <section className="rounded-lg border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <h2 className="font-display text-base font-semibold text-white">
              Main Storytelling Narrator
            </h2>
            <p className="mt-1 text-xs text-slate-400">
              Single Male Voice Lock · Applied consistently across all narration segments
            </p>
          </div>
          <button
            type="button"
            disabled={auditioningId === 'narrator'}
            onClick={() =>
              previewVoice('narrator', selectedNarrator.id, 'narration', 'Narrator')
            }
            className="inline-flex h-9 items-center gap-1.5 rounded-md border border-slate-700 bg-[#0B0F17] px-3 text-xs font-medium text-slate-200 transition-colors hover:border-slate-500 hover:text-white disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Volume2 className="h-3.5 w-3.5" />
            {auditioningId === 'narrator' ? 'Generating...' : 'Preview Narrator'}
          </button>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
          {MALE_NARRATOR_VOICES.map((voice) => {
            const active = voice.id === narratorVoice;
            return (
              <button
                key={voice.id}
                type="button"
                onClick={() => onNarratorVoiceChange(voice.id)}
                className={`flex flex-col items-start rounded-md border p-3.5 text-left transition-colors ${
                  active
                    ? 'border-blue-500 bg-blue-500/10'
                    : 'border-slate-800 bg-[#0B0F17] hover:border-slate-700'
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-white">{voice.name}</span>
                  <span className="text-xs text-slate-400">{voice.gender}</span>
                </div>
                <p className="mt-1 text-xs font-medium text-blue-300">{voice.timbre}</p>
                <p className="mt-1 text-xs text-slate-400">{voice.roleSuitability}</p>
              </button>
            );
          })}
        </div>
      </section>

      {/* Multi-Speaker Character Casting (Male or Female) */}
      <section className="rounded-lg border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <h2 className="font-display text-base font-semibold text-white">
              Character Dialogue Casting
            </h2>
            <p className="mt-1 text-xs text-slate-400">
              Multi-Speaker Dubbing · Assign Male or Female voices per character in the video
            </p>
          </div>

          <form onSubmit={handleAddSubmit} className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={newCharName}
              onChange={(e) => setNewCharName(e.target.value)}
              placeholder="New character name"
              className="h-9 w-44 rounded-md border border-slate-700 bg-[#0B0F17] px-3 text-xs text-white placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
            />
            <select
              value={newCharGender}
              onChange={(e) => setNewCharGender(e.target.value as SpeakerGender)}
              className="h-9 rounded-md border border-slate-700 bg-[#0B0F17] px-2.5 text-xs text-slate-200 focus:border-blue-500 focus:outline-none"
            >
              <option value="Female">Female</option>
              <option value="Male">Male</option>
            </select>
            <button
              type="submit"
              className="inline-flex h-9 items-center gap-1 rounded-md bg-slate-800 px-3 text-xs font-medium text-white transition-colors hover:bg-slate-700 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Cast
            </button>
          </form>
        </div>

        {auditionError && (
          <div className="mt-4 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {auditionError}
          </div>
        )}

        {characters.length === 0 ? (
          <div className="py-10 text-center">
            <Mic className="mx-auto h-6 w-6 text-slate-500" />
            <p className="mt-2 text-sm text-slate-300">No speaking characters cast yet</p>
            <p className="mt-1 text-xs text-slate-500">
              Analyze a video to automatically detect characters, or add a character above.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-800">
            {characters.map((char) => {
              const voicePool =
                char.gender === 'Female' ? FEMALE_CHARACTER_VOICES : MALE_NARRATOR_VOICES;

              return (
                <div
                  key={char.id}
                  className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-sm font-medium text-white">
                      <span>{char.name}</span>
                      <span className="text-slate-500">·</span>
                      <span className="text-xs font-normal text-slate-400">{char.gender}</span>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-400">{char.description}</p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                    <select
                      aria-label={`Gender for ${char.name}`}
                      value={char.gender}
                      onChange={(e) => {
                        const nextGender = e.target.value as SpeakerGender;
                        onUpdateCharacter(char.id, {
                          gender: nextGender,
                          voiceId: getDefaultVoiceForGender(nextGender),
                        });
                      }}
                      className="h-9 rounded-md border border-slate-700 bg-[#0B0F17] px-2.5 text-xs text-slate-200 focus:border-blue-500 focus:outline-none"
                    >
                      <option value="Male">Male</option>
                      <option value="Female">Female</option>
                    </select>

                    <select
                      aria-label={`Voice for ${char.name}`}
                      value={char.voiceId}
                      onChange={(e) =>
                        onUpdateCharacter(char.id, { voiceId: e.target.value })
                      }
                      className="h-9 rounded-md border border-slate-700 bg-[#0B0F17] px-3 text-xs text-white focus:border-blue-500 focus:outline-none"
                    >
                      {voicePool.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name} — {v.timbre}
                        </option>
                      ))}
                      <optgroup label="All Available Voices">
                        {ALL_VOICES.filter((v) => v.gender !== char.gender).map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name} ({v.gender})
                          </option>
                        ))}
                      </optgroup>
                    </select>

                    <button
                      type="button"
                      disabled={auditioningId === char.id}
                      onClick={() =>
                        previewVoice(char.id, char.voiceId, 'dialogue', char.name)
                      }
                      className="inline-flex h-9 items-center gap-1.5 rounded-md border border-slate-700 bg-[#0B0F17] px-3 text-xs font-medium text-slate-200 transition-colors hover:border-slate-500 hover:text-white disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      <Volume2 className="h-3.5 w-3.5" />
                      {auditioningId === char.id ? 'Loading...' : 'Test'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
