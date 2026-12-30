import React, { useEffect, useImperativeHandle, useRef } from 'react';
import { autocompletion } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { json } from '@codemirror/lang-json';
import { keywordCompletionSource, schemaCompletionSource, sql } from '@codemirror/lang-sql';
import { bracketMatching, defaultHighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
} from '@codemirror/view';
import type { SqlDialect } from '../../../shared/utils/sqlUtils';
import { sqlAtCursor } from '../../../shared/utils/sqlExecution';
import { canUseSqlCatalog, inspectLimit, sqlLanguage, suggestSqlFields, type SqlCatalog } from './sqlSemantics';

export interface CodeEditorHandle {
  getSelectedOrCurrentSql: () => string;
  getSelectedOrAllText: () => string;
  getSelectedText: () => string;
  insertText: (text: string) => void;
  jumpTo: (offset: number) => void;
  focus: () => void;
}

interface CodeEditorProps {
  value: string;
  onChange?: (val: string) => void;
  language: 'sql' | 'json' | 'plain';
  dialect?: SqlDialect;
  catalog?: SqlCatalog;
  theme?: 'dark' | 'light';
  readOnly?: boolean;
  placeholder?: string;
  onExecute?: (selectedOrAll: string) => void;
  onExecuteAll?: (script: string) => void;
  onScript?: (action: 'save' | 'saveAs' | 'open') => void;
  className?: string;
}

const editorSurface = EditorView.theme({
  '&': { backgroundColor: 'var(--cb-panel)', color: 'var(--cb-text)' },
  '.cm-gutters': {
    backgroundColor: 'var(--cb-surface)', color: 'var(--cb-muted)',
    borderRight: '1px solid var(--cb-border)',
  },
  '.cm-activeLineGutter': { backgroundColor: 'var(--cb-active)', color: 'var(--cb-accent)' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--cb-accent) 6%, transparent)' },
  '.cm-selectionBackground, ::selection': { backgroundColor: 'var(--cb-selection) !important' },
  '.cm-cursor': { borderLeftColor: 'var(--cb-focus)' },
});

export const CodeEditor = React.forwardRef<CodeEditorHandle, CodeEditorProps>(
  (
    {
      value,
      onChange,
      language,
      dialect = 'sqlite',
      catalog,
      theme = 'dark',
      readOnly = false,
      placeholder,
      onExecute,
      onExecuteAll,
      onScript,
      className = '',
    },
    ref
  ) => {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef<EditorView | null>(null);
    const onChangeRef = useRef(onChange);
    const onExecuteRef = useRef(onExecute);
    const onExecuteAllRef = useRef(onExecuteAll);
    const onScriptRef = useRef(onScript);
    const langCompRef = useRef(new Compartment());
    const themeCompRef = useRef(new Compartment());
    const readOnlyCompRef = useRef(new Compartment());

    onChangeRef.current = onChange;
    onExecuteRef.current = onExecute;
    onExecuteAllRef.current = onExecuteAll;
    onScriptRef.current = onScript;

    const getLangExtension = (): Extension => {
      if (language === 'json') return [json(), autocompletion()];
      if (language === 'sql') {
        const language = sqlLanguage(dialect);
        if (!catalog) return [sql({dialect:language,upperCaseKeywords:true}),autocompletion()];
        const names = schemaCompletionSource({dialect:language,schema:catalog.names});
        return [language.extension,autocompletion({override:[
          context=>{
            const {state,pos}=context;
            if (state.doc.length>inspectLimit) return null;
            const source=state.doc.toString(), parsed=syntaxTree(state);
            const fields=suggestSqlFields(source,pos,dialect,catalog,parsed,context.explicit);
            return fields ?? (canUseSqlCatalog(source,pos,parsed) ? names(context) : null);
          },
          keywordCompletionSource(language,true),
        ]})];
      }
      return autocompletion();
    };

    const getThemeExtension = (): Extension => {
      return theme === 'dark'
        ? [editorSurface, oneDark]
        : [syntaxHighlighting(defaultHighlightStyle), editorSurface];
    };

    useImperativeHandle(ref, () => ({
      jumpTo: offset => {
        const view = viewRef.current;
        if (!view) return;
        view.dispatch({selection:{anchor:Math.min(view.state.doc.length,Math.max(offset,0))},scrollIntoView:true});
        view.focus();
      },
      getSelectedOrCurrentSql: () => {
        const state = viewRef.current?.state;
        if (!state) return '';
        const { from, to } = state.selection.main;
        return sqlAtCursor(state.doc.toString(), from, to);
      },
      getSelectedOrAllText: () => {
        const view = viewRef.current;
        if (!view) return value;
        const { from, to } = view.state.selection.main;
        if (from !== to) {
          return view.state.sliceDoc(from, to);
        }
        return view.state.doc.toString();
      },
      getSelectedText: () => {
        const view = viewRef.current;
        if (!view) return '';
        const { from, to } = view.state.selection.main;
        return from !== to ? view.state.sliceDoc(from, to) : '';
      },
      insertText: (text: string) => {
        const view = viewRef.current;
        if (!view) return;
        const { from, to } = view.state.selection.main;
        view.dispatch({
          changes: { from, to, insert: text },
          selection: { anchor: from + text.length },
        });
        view.focus();
      },
      focus: () => viewRef.current?.focus(),
    }));

    useEffect(() => {
      if (!containerRef.current) return;

      const execKeymap = keymap.of([
        ...(['save', 'saveAs', 'open'] as const).map(action => ({
          key: {save:'Mod-s', saveAs:'Mod-Shift-s', open:'Mod-o'}[action],
          run: () => {
            if (!onScriptRef.current) return false;
            onScriptRef.current(action);
            return true;
          },
        })),
        {
          key: 'Mod-Shift-Enter',
          run: (view) => {
            if (!onExecuteAllRef.current) return false;
            onExecuteAllRef.current(view.state.doc.toString());
            return true;
          },
        },
        {
          key: 'Mod-Enter',
          run: (view) => {
            if (onExecuteRef.current) {
              const { from, to } = view.state.selection.main;
              const text = onExecuteAllRef.current
                ? sqlAtCursor(view.state.doc.toString(), from, to)
                : from !== to ? view.state.sliceDoc(from, to) : view.state.doc.toString();
              onExecuteRef.current(text);
              return true;
            }
            return false;
          },
        },
        indentWithTab,
        ...defaultKeymap,
        ...historyKeymap,
      ]);

      const state = EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          history(),
          bracketMatching(),
          execKeymap,
          langCompRef.current.of(getLangExtension()),
          themeCompRef.current.of(getThemeExtension()),
          readOnlyCompRef.current.of(EditorState.readOnly.of(readOnly)),
          ...(placeholder ? [cmPlaceholder(placeholder)] : []),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && onChangeRef.current) {
              onChangeRef.current(update.state.doc.toString());
            }
          }),
        ],
      });

      const view = new EditorView({ state, parent: containerRef.current });
      viewRef.current = view;

      return () => {
        view.destroy();
        viewRef.current = null;
      };
    }, []);

    // Sync external value changes
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const current = view.state.doc.toString();
      if (value !== current) {
        view.dispatch({
          changes: { from: 0, to: current.length, insert: value },
        });
      }
    }, [value]);

    // Reconfigure theme dynamically
    useEffect(() => {
      viewRef.current?.dispatch({
        effects: themeCompRef.current.reconfigure(getThemeExtension()),
      });
    }, [theme]);

    // Reconfigure language / schema autocomplete dynamically
    useEffect(() => {
      viewRef.current?.dispatch({
        effects: langCompRef.current.reconfigure(getLangExtension()),
      });
    }, [language, dialect, catalog]);

    // Reconfigure readOnly dynamically
    useEffect(() => {
      viewRef.current?.dispatch({
        effects: readOnlyCompRef.current.reconfigure(EditorState.readOnly.of(readOnly)),
      });
    }, [readOnly]);

    return <div ref={containerRef} className={`h-full w-full overflow-hidden ${className}`} />;
  }
);

CodeEditor.displayName = 'CodeEditor';
