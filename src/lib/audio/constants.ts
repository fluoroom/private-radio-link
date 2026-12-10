export type FilterId = 'off' | 'voice' | 'narrow' | 'cw';

export interface FilterPreset {
  id: FilterId;
  label: string;
  hint: string;
  highpass: number;
  lowpass: number;
  q: number;
}

export const FILTER_PRESETS: readonly FilterPreset[] = [
  {
    id: 'off',
    label: 'Off',
    hint: 'Full band audio',
    highpass: 20,
    lowpass: 20000,
    q: 0.707,
  },
  {
    id: 'voice',
    label: 'Voice',
    hint: '300 Hz – 3 kHz',
    highpass: 300,
    lowpass: 3000,
    q: 0.707,
  },
  {
    id: 'narrow',
    label: 'Narrow',
    hint: '500 Hz – 2.2 kHz',
    highpass: 500,
    lowpass: 2200,
    q: 0.9,
  },
  {
    id: 'cw',
    label: 'CW',
    hint: '600 Hz – 1.1 kHz',
    highpass: 600,
    lowpass: 1100,
    q: 1.1,
  },
];

export function filterPreset(id: FilterId): FilterPreset {
  return FILTER_PRESETS.find((preset) => preset.id === id) ?? FILTER_PRESETS[1]!;
}

export const DEFAULT_FILTER: FilterId = 'voice';
export const DEFAULT_VOLUME = 75;
export const DEFAULT_MIC_GAIN = 100;

/** Noise reduction expander cut-off points, in dBFS. */
export const NR_CLOSED_DB = -54;
export const NR_OPEN_DB = -44;
export const NR_FLOOR_GAIN = 0.18;
