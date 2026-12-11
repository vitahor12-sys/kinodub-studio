import React, { useState } from 'react';
import { ChevronDown, ChevronUp, KeyRound, RefreshCw } from 'lucide-react';

export interface GeminiKeyEntry {
  keyNumber: number;
  status: 'ready' | 'active' | 'rate_limited' | 'invalid' | 'error';
  successCount: number;
  errorCount: number;
  lastError?: string;
  lastUsedAt?: number;
}

export interface GeminiRotationEvent {
  id: string;
  timestamp: number;
  type: 'switch' | 'error';
  fromKey: number;
  toKey?: number;
  totalKeys: number;
  message: string;
}

export interface GeminiKeyStatusData {
  totalKeys: number;
  activeKeyNumber: number | null;
  keys: GeminiKeyEntry[];
  recentEvents: GeminiRotationEvent[];
}

interface GeminiKeyStatusPanelProps {
  status: GeminiKeyStatusData | null;
  onRefresh: () => void;
}

export const GeminiKeyStatusPanel: React.FC<GeminiKeyStatusPanelProps> = ({
  status,
  onRefresh,
}) => {
  const [expanded, setExpanded] = useState(false);

  if (!status) return null;

  const rateLimitedCount = status.keys.filter((k) => k.status === 'rate_limited').length;
  const invalidCount = status.keys.filter((k) => k.status === 'invalid').length;
  const readyCount = status.keys.filter(
    (k) => k.status === 'ready' || k.status === 'active'
  ).length;
  const latestEvent = status.recentEvents[0];

  return (
    <div className="rounded-lg border border-slate-800 bg-[#111827] px-4 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-white">
            <KeyRound className="h-3.5 w-3.5 text-blue-400" />
            Gemini API Keys (.env): {status.totalKeys}
          </span>
          <span aria-hidden="true" className="text-slate-600">
            ·
          </span>
          {status.activeKeyNumber ? (
            <span className="rounded bg-emerald-500/15 px-2 py-0.5 font-medium text-emerald-300">
              Active: Key #{status.activeKeyNumber}/{status.totalKeys}
            </span>
          ) : (
            <span className="rounded bg-slate-800 px-2 py-0.5 text-slate-300">
              Ready: {readyCount}/{status.totalKeys}
            </span>
          )}
          {rateLimitedCount > 0 && (
            <span className="rounded bg-amber-500/15 px-2 py-0.5 font-medium text-amber-300">
              429 Rate-Limited: {rateLimitedCount}
            </span>
          )}
          {invalidCount > 0 && (
            <span className="rounded bg-red-500/15 px-2 py-0.5 font-medium text-red-300">
              Invalid: {invalidCount}
            </span>
          )}
          {latestEvent && (
            <span className="hidden max-w-md truncate text-slate-400 xl:inline">
              Last: {latestEvent.message}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onRefresh}
            title="Refresh API Key status"
            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-[#0B0F17] px-2 py-1 text-[11px] text-slate-300 hover:border-slate-500 hover:text-white"
          >
            <RefreshCw className="h-3 w-3" />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:border-slate-500 hover:text-white"
          >
            {expanded ? 'Hide Keys & Log' : 'View Keys & Log'}
            {expanded ? (
              <ChevronUp className="h-3 w-3" />
            ) : (
              <ChevronDown className="h-3 w-3" />
            )}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="mt-3 space-y-3 border-t border-slate-800 pt-3">
          <div className="flex flex-wrap gap-1.5">
            {status.keys.map((k) => {
              const badgeClass =
                k.status === 'active'
                  ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
                  : k.status === 'rate_limited'
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                    : k.status === 'invalid' || k.status === 'error'
                      ? 'border-red-500/50 bg-red-500/15 text-red-200'
                      : 'border-slate-700 bg-[#0B0F17] text-slate-300';
              const statusLabel =
                k.status === 'active'
                  ? 'Active'
                  : k.status === 'rate_limited'
                    ? '429'
                    : k.status === 'invalid'
                      ? 'Invalid'
                      : k.status === 'error'
                        ? 'Err'
                        : 'Ready';

              return (
                <div
                  key={k.keyNumber}
                  title={k.lastError || `Key #${k.keyNumber} (${statusLabel})`}
                  className={`inline-flex items-center gap-1.5 rounded border px-2 py-1 text-[11px] ${badgeClass}`}
                >
                  <span className="font-semibold">Key #{k.keyNumber}</span>
                  <span>{statusLabel}</span>
                  {(k.successCount > 0 || k.errorCount > 0) && (
                    <span className="text-[10px] opacity-80">
                      ({k.successCount} ok / {k.errorCount} err)
                    </span>
                  )}
                </div>
              );
            })}
          </div>

          <div className="rounded border border-slate-800 bg-[#0B0F17] p-2.5">
            <div className="mb-1.5 text-[11px] font-medium text-slate-300">
              Recent Key Rotation &amp; Rate-Limit Log
            </div>
            {status.recentEvents.length === 0 ? (
              <p className="text-[11px] text-slate-500">
                No key rotation or rate-limit errors recorded yet in this server session.
              </p>
            ) : (
              <ul className="max-h-32 space-y-1 overflow-y-auto text-[11px] text-slate-300">
                {status.recentEvents.map((ev) => (
                  <li key={ev.id} className="flex items-start gap-2">
                    <span className="shrink-0 tabular-time text-slate-500">
                      {new Date(ev.timestamp).toLocaleTimeString()}
                    </span>
                    <span
                      className={
                        ev.type === 'switch' ? 'text-amber-300' : 'text-red-300'
                      }
                    >
                      {ev.message}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
