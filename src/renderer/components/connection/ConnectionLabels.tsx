import { Check, ChevronDown, Plus, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { isLabelName, labelKey, normalizeTagNames } from '../../../shared/utils/connectionLabels';
import { Field, Input } from '../../design-system';

export interface LabelDraft {
  group: string;
  tags: string[];
  pending: string;
}

export function labelError(name: string) {
  return name.trim() && !isLabelName(name) ? '请删去名称中的制表符或其他控制字符。' : '';
}

export function selectedTags(draft: LabelDraft, known: string[]) {
  const values = draft.pending.trim() ? [...draft.tags, draft.pending] : draft.tags;
  return normalizeTagNames(values, known);
}

interface PickerProps {
  names: string[];
  value: string;
  onChange: (text: string) => void;
  onPick: (name: string) => void;
  multiple?: { tags: string[]; remove: (name: string) => void };
}

// Both pickers keep the typed text in the dialog draft. Selecting or creating
// an option here never writes to the workspace until the connection is saved.
function NamePicker({ names, value, onChange, onPick, multiple }: PickerProps) {
  const list = useId();
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState(false);
  const [active, setActive] = useState(-1);
  const key = labelKey(value);
  const error = labelError(value);
  const selected = new Set(multiple?.tags.map(labelKey));
  const available = names.filter(name => !selected.has(labelKey(name)));
  const matches = filter ? available.filter(name => labelKey(name).includes(key)) : available;
  const create = key && !error && !selected.has(key) && !names.some(name => labelKey(name) === key);
  const options = create ? [...matches, value.trim()] : matches;
  const visible = open && options.length > 0;
  const label = multiple ? '标签' : '所属分组';

  useLayoutEffect(() => {
    if (visible && active >= 0) {
      document.getElementById(list + '-' + active)?.scrollIntoView({ block: 'nearest' });
    }
  }, [active, visible, list]);

  function show() {
    setActive(-1);
    setFilter(!!multiple && !!key);
    setOpen(true);
  }

  function pick(name: string) {
    input.current?.focus();
    onPick(name);
    setActive(-1);
    setFilter(false);
    setOpen(!!multiple);
  }

  return (
    <Field className={multiple ? 'col-span-8' : 'col-span-4'} label={label} error={error}>
      <div className="cb-label-picker">
        <div className="cb-label-control" data-invalid={!!error}
          onClick={event => { if (event.target === event.currentTarget) input.current?.focus(); }}>
          {multiple?.tags.map(tag => (
            <button type="button" key={tag} className="cb-label-chip" title={tag}
              aria-label={'移除标签 ' + tag} onClick={() => {
                multiple.remove(tag);
                input.current?.focus();
              }}>
              <span>{tag}</span><X size={12} />
            </button>
          ))}
          <Input ref={input} role="combobox" aria-expanded={visible} autoComplete="off"
            aria-autocomplete="list" aria-controls={visible ? list : undefined}
            aria-activedescendant={visible && active >= 0 ? list + '-' + active : undefined}
            value={value} placeholder={multiple ? multiple.tags.length ? '添加' : '回车添加' : '输入或选择'}
            onChange={event => {
              onChange(event.target.value);
              setFilter(true);
              setOpen(true);
              setActive(-1);
            }}
            onFocus={event => {
              show();
              if (!multiple) event.target.select();
            }}
            onClick={() => { if (!open) show(); }}
            onBlur={() => {
              setOpen(false);
              if (multiple && key && !error) onPick(value);
            }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Escape' && (visible || (multiple && value))) {
                event.preventDefault();
                setOpen(false);
                if (multiple) onChange('');
              } else if (event.key === 'Enter') {
                event.preventDefault();
                if (visible && options[active]) pick(options[active]);
                else if (!error && key) pick(value.trim());
              } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && options.length) {
                event.preventDefault();
                const down = event.key === 'ArrowDown';
                setOpen(true);
                setActive(!visible || active < 0 ? (down ? 0 : options.length - 1)
                  : (active + (down ? 1 : -1) + options.length) % options.length);
              } else if (event.key === 'Backspace' && !value && multiple?.tags.length) {
                event.preventDefault();
                multiple.remove(multiple.tags[multiple.tags.length - 1]);
              }
            }} />
          {!multiple && value && (
            <button type="button" aria-label="清除分组" title="清除分组" className="cb-label-action"
              onMouseDown={event => event.preventDefault()}
              onClick={() => { onChange(''); input.current?.focus(); show(); }}>
              <X size={14} />
            </button>
          )}
          {available.length > 0 && (
            <button type="button" tabIndex={-1} aria-label={'选择' + label} className="cb-label-action"
              onMouseDown={event => event.preventDefault()}
              onClick={() => {
                input.current?.focus();
                if (visible && (!filter || multiple)) setOpen(false);
                else show();
              }}>
              <ChevronDown size={14} />
            </button>
          )}
        </div>
        {visible && (
          <ul className="cb-label-menu" id={list} role="listbox" aria-label={label}>
            {options.map((name, index) => {
              const fresh = create && index === matches.length;
              const chosen = !multiple && !fresh && labelKey(name) === key;
              return (
                <li role="option" key={name} id={list + '-' + index} aria-selected={chosen}
                  data-active={index === active} title={name}
                  onMouseDown={event => event.preventDefault()} onClick={() => pick(name)}>
                  {fresh && <><Plus size={14} />{multiple ? '添加' : '新建'}</>}
                  <span>{name}</span>
                  {chosen && <Check size={14} />}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Field>
  );
}

export function ConnectionLabels({ draft, groups, tagNames, change }: {
  draft: LabelDraft;
  groups: string[];
  tagNames: string[];
  change: (update: (prev: LabelDraft) => LabelDraft) => void;
}) {
  const group = (text: string) => change(prev => ({ ...prev, group: text }));
  return (
    <>
      <NamePicker names={groups} value={draft.group} onChange={group} onPick={group} />
      <NamePicker names={tagNames} value={draft.pending}
        onChange={pending => change(prev => ({ ...prev, pending }))}
        onPick={pending => change(prev => ({
          ...prev, pending: '', tags: selectedTags({ ...prev, pending }, tagNames),
        }))}
        multiple={{
          tags: draft.tags,
          remove: name => change(prev => ({ ...prev, tags: prev.tags.filter(t => t !== name) })),
        }} />
    </>
  );
}
