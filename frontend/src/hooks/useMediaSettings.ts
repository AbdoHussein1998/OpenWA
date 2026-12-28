import { useState } from 'react';
import type { MediaSettings, SavedConfig, SaveConfigPayload } from '../services/api';

type Saved = NonNullable<SavedConfig['media']>;
export type Toggle = 'downloadEnabled' | 'onDemand' | 'archiveEnabled' | 'archiveOutbound';
export type Numeric = Exclude<keyof MediaSettings, Toggle>;
type Draft = Partial<Record<Numeric, string> & Record<Toggle, boolean>>;
export const MiB = 1024 * 1024;
export const limits = {
  timeoutMs: { scale: 1000, max: 300 },
  maxBytes: { scale: MiB, max: 500 },
  archiveMaxBytes: { scale: MiB, max: 500 },
  concurrency: { scale: 1, max: 32 },
  retentionDays: { scale: 1, max: 36500 },
};

export function useMediaSettings(saved?: Saved) {
  const [draft, setDraft] = useState<Draft>({});
  const [confirmed, confirm] = useState(false);
  const changes: NonNullable<SaveConfigPayload['media']> = {};
  if (saved) {
    for (const key of Object.keys(draft) as (keyof Draft)[]) {
      if (saved.pinned.includes(key)) continue;
      const value = draft[key];
      const raw = typeof value === 'string' ? Math.round(Number(value) * limits[key as Numeric].scale) : value;
      if (raw !== saved[key]) Object.assign(changes, { [key]: raw });
    }
  }
  const days = changes.retentionDays;
  const reducing = !!days && (!saved?.retentionDays || days < saved.retentionDays);
  if (reducing && confirmed) changes.acknowledgeRetentionReduction = true;
  return {
    draft, reducing, confirmed, confirm,
    update: (patch: Draft) => {
      if (patch.retentionDays !== undefined) confirm(false);
      setDraft(prev => ({ ...prev, ...patch }));
    },
    payload: Object.keys(changes).length ? { media: changes } : {},
    reset: () => { setDraft({}); confirm(false); },
  };
}
