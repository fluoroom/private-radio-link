import { el } from '../lib/dom';
import { icon, type IconName } from '../lib/icons';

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
  iconName?: IconName;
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
  const label = el(
    'label',
    { id: options.labelId, class: 'range-label', attrs: { for: options.id } },
    [options.iconName ? icon(options.iconName) : null, options.label],
  );
  const output = el('output', {
    id: options.outputId,
    class: 'range-value',
    attrs: { for: options.id },
    text: options.display,
  });
  const input = el('input', {
    id: options.id,
    class: 'range',
    type: 'range',
    attrs: {
      min: String(options.min),
      max: String(options.max),
      step: String(options.step),
      value: String(options.value),
    },
  });
  const field = el('div', { class: 'range-field' }, [
    el('div', { class: 'range-head' }, [label, output]),
    input,
  ]);
  return { field, input, output, label };
}

export function syncRangeFill(input: HTMLInputElement): void {
  const min = Number(input.min || 0);
  const max = Number(input.max || 100);
  const value = Number(input.value);
  const percent = max > min ? ((value - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--range-fill', `${percent}%`);
}

/** Wire the visual track fill for every range in a page (once, after mounting). */
export function initRangeFills(root: ParentNode): void {
  for (const input of root.querySelectorAll<HTMLInputElement>('input[type="range"]')) {
    const sync = () => syncRangeFill(input);
    input.addEventListener('input', sync);
    input.addEventListener('change', sync);
    sync();
  }
}
