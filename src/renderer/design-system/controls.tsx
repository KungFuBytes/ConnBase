import React, { createContext, useContext, useId } from 'react';
import { Loader2 } from 'lucide-react';

type ControlSize = 'sm' | 'md';

function classes(...values: (string | undefined)[]) {
  return values.filter(Boolean).join(' ');
}

export interface ButtonProps extends React.ComponentPropsWithRef<'button'> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: ControlSize;
  busy?: boolean;
}

export function Button({
  type = 'button', variant = 'secondary', size, disabled, busy, children, className, ...props
}: ButtonProps) {
  return (
    <button {...props} type={type} className={classes('cbui-button', className)}
      data-variant={variant} data-size={size} disabled={busy || disabled}
      aria-busy={busy || props['aria-busy']}>
      {busy && <Loader2 aria-hidden="true" className="animate-spin" size={15} />}
      {children}
    </button>
  );
}

export interface AlertProps extends React.ComponentPropsWithRef<'div'> {
  tone?: 'info' | 'danger' | 'warning' | 'success';
}

export function Alert({ tone, role, className, ...props }: AlertProps) {
  return <div {...props} className={classes('cbui-alert', className)}
    role={role ?? (tone === 'danger' ? 'alert' : 'status')} data-tone={tone} />;
}

const FieldContext = createContext<{ id: string; invalid: boolean; details?: string } | null>(null);

export interface FieldProps {
  id?: string;
  label: React.ReactNode;
  hint?: React.ReactNode;
  error?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}

/** Attach one labelled control, optionally nested beside action buttons. */
export function Field({ id, label, hint, error, className, children }: FieldProps) {
  const fallback = useId();
  const control = id ?? fallback;
  const details = error || hint ? control + '-details' : undefined;
  return (
    <div className={classes('cbui-field', className)}>
      <label className="cbui-label" htmlFor={control}>{label}</label>
      <FieldContext.Provider value={{ id: control, invalid: !!error, details }}>
        {children}
      </FieldContext.Provider>
      {details && <small role={error ? 'alert' : undefined} id={details}>{error || hint}</small>}
    </div>
  );
}

type ControlProps = {
  size?: ControlSize;
  mono?: boolean;
};

export type InputProps = Omit<React.ComponentPropsWithRef<'input'>, 'size'> & ControlProps;
export type SelectProps = Omit<React.ComponentPropsWithRef<'select'>, 'size'> & ControlProps;
export type TextareaProps = React.ComponentPropsWithRef<'textarea'> & ControlProps;

function useControlProps<T extends React.HTMLAttributes<HTMLElement> & ControlProps>({
  id, className, size, mono, ...props
}: T) {
  const field = useContext(FieldContext);
  return {
    ...props,
    id: field?.id ?? id,
    className: classes('cbui-input', className),
    'data-size': size,
    'data-mono': mono || undefined,
    'aria-describedby': classes(field?.details, props['aria-describedby']) || undefined,
    'aria-invalid': field?.invalid || props['aria-invalid'],
  };
}

export function Input(props: InputProps) {
  return <input {...useControlProps(props)} />;
}

export function Select(props: SelectProps) {
  return <select {...useControlProps(props)} />;
}

export function Textarea(props: TextareaProps) {
  return <textarea {...useControlProps(props)} />;
}
