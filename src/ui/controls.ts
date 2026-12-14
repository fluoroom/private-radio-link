import { el } from '../lib/dom';

export interface RangeFieldOptions {
  id: string;
  labelId?: string;
  outputId: string;
  label: string;
  value: number;
  display: string;
  min: number;
  max: number;
  step: number;
}

export interface RangeField {
  field: HTMLDivElement;
  input: HTMLInputElement;
  output: HTMLOutputElement;
  label: HTMLLabelElement;
}

/**
 * A range control with a fixed-width value readout on its own header row. The
 * slider always spans the full card width, so changing `3 ms` to `25 ms` can
 * never resize the track under the user's thumb.
 */
export function rangeField(options: RangeFieldOptions): RangeField {
  const label = el('label', { id: options.labelId, class: 'range-label', attrs: { for: options.id } }, [
    options.label,
  ]);
  const output = el('output', {
    id: options.outputId,
    class: 'range-value',
    attrs: { for: options.id },
    text: options.display,
  });
  const input = el('input', {
    id: options.id,
    type: 'range',
    attrs: {
      min: String(options.min),
      max: String(options.max),
      step: String(options.step),
      value: String(options.value),
    },
  });
  const field = el('div', { class: 'field range-field' }, [
    el('div', { class: 'range-head' }, [label, output]),
    input,
  ]);
  return { field, input, output, label };
}
