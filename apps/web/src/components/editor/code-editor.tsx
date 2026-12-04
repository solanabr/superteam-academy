"use client";

import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import Editor, {
  type BeforeMount,
  type Monaco,
  type OnMount,
} from "@monaco-editor/react";
import type { editor, IDisposable } from "monaco-editor";
import { useTheme } from "next-themes";
import { useTranslations } from "next-intl";
import { formatCode } from "@/lib/editor/format-code";
import {
  clearDraft,
  restoreDraft,
  saveDraft,
} from "@/lib/editor/draft-storage";
import { cn } from "@/lib/utils";
import { tabFocusModeChord } from "@/lib/utils/keyboard";
import type {
  CodeEditorProps,
  CodeEditorHandle,
  EditorLanguage,
} from "./types";
import { BUILD_MARKER_OWNER, toMarkerData } from "./markers";
import { superteamDark, superteamLight, THEME_MAP } from "./themes";
import "./monaco-loader";

const AUTOSAVE_DELAY_MS = 1000;

function getMonacoLanguage(language: EditorLanguage): string {
  switch (language) {
    case "typescript":
      return "typescript";
    case "rust":
      return "rust";
    case "json":
      return "json";
  }
}

function EditorSkeleton() {
  return (
    <div className="flex h-full w-full flex-col gap-2 bg-[var(--surface)] p-4">
      <div className="h-4 w-16 animate-pulse rounded [background:var(--border-default)]" />
      <div className="h-4 w-48 animate-pulse rounded [background:var(--border-default)]" />
      <div className="h-4 w-32 animate-pulse rounded [background:var(--border-default)]" />
      <div className="h-4 w-64 animate-pulse rounded [background:var(--border-default)]" />
      <div className="h-4 w-24 animate-pulse rounded [background:var(--border-default)]" />
      <div className="h-4 w-56 animate-pulse rounded [background:var(--border-default)]" />
      <div className="h-4 w-40 animate-pulse rounded [background:var(--border-default)]" />
      <div className="h-4 w-36 animate-pulse rounded [background:var(--border-default)]" />
    </div>
  );
}

export const CodeEditor = forwardRef<CodeEditorHandle, CodeEditorProps>(
  function CodeEditor(
    {
      lessonId,
      userId,
      initialCode,
      language,
      onChange,
      readOnly = false,
      keepDraft = true,
      storageScope,
      className,
    },
    ref
  ) {
    const { resolvedTheme } = useTheme();
    const tA11y = useTranslations("a11y");
    const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
    // Markers are set through the Monaco namespace, not the editor instance.
    const monacoRef = useRef<Monaco | null>(null);
    // Build markers are on screen. The first edit after that clears them all:
    // their ranges are the build's and do not follow the text.
    const hasMarkersRef = useRef(false);

    // Tab-trap escape affordance (LX-C5 / WCAG 2.1.2). Monaco traps Tab by
    // design; the built-in escape is `editor.action.toggleTabFocusMode`, bound
    // to Ctrl+M (Windows/Linux) / Ctrl+Shift+M (macOS). The chord is resolved
    // client-side after mount — during SSR/hydration there is no navigator, so
    // rendering it eagerly would mismatch on Macs.
    const hintId = useId();
    const [escapeChord, setEscapeChord] = useState<string | null>(null);
    const [isFocused, setIsFocused] = useState(false);
    const focusListenersRef = useRef<IDisposable[]>([]);

    useEffect(() => {
      setEscapeChord(tabFocusModeChord());
    }, []);

    const clearMarkers = useCallback(() => {
      // Nothing was set, so there is nothing to ask Monaco to remove.
      if (!hasMarkersRef.current) return;
      hasMarkersRef.current = false;
      const model = editorRef.current?.getModel();
      if (!monacoRef.current || !model) return;
      monacoRef.current.editor.setModelMarkers(model, BUILD_MARKER_OWNER, []);
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        getEditor: () => editorRef.current,
        replaceCode: (code) => {
          const editorInstance = editorRef.current;
          if (editorInstance && editorInstance.getValue() !== code) {
            editorInstance.setValue(code);
          }
        },
        format: async () => {
          const editorInstance = editorRef.current;
          const model = editorInstance?.getModel();
          if (!editorInstance || !model) return "unsupported";

          const source = model.getValue();
          const result = await formatCode(source, language);
          if (result.status !== "formatted") return result.status;

          // executeEdits (not setValue) so the reformat is a single undoable
          // step — setValue resets the undo stack, losing everything the
          // learner typed before clicking Format.
          editorInstance.executeEdits("format-document", [
            { range: model.getFullModelRange(), text: result.code },
          ]);
          editorInstance.pushUndoStop();
          return "formatted";
        },
        setMarkers: (markers) => {
          const monaco = monacoRef.current;
          const model = editorRef.current?.getModel();
          if (!monaco || !model) return;
          const data = markers.flatMap(
            (marker) => toMarkerData(monaco, model, marker) ?? []
          );
          monaco.editor.setModelMarkers(model, BUILD_MARKER_OWNER, data);
          hasMarkersRef.current = data.length > 0;
        },
        clearMarkers,
        goTo: (line, column) => {
          const editorInstance = editorRef.current;
          if (!editorInstance) return;
          const position = { lineNumber: line, column };
          editorInstance.setPosition(position);
          editorInstance.revealPositionInCenterIfOutsideViewport(position);
          editorInstance.focus();
        },
      }),
      [language, clearMarkers]
    );

    const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const themeName =
      resolvedTheme === "light" ? THEME_MAP.light : THEME_MAP.dark;

    const handleBeforeMount: BeforeMount = useCallback((monaco) => {
      monaco.editor.defineTheme("superteam-dark", superteamDark);
      monaco.editor.defineTheme("superteam-light", superteamLight);

      // Disable semantic validation (cannot resolve @solana/web3.js in browser)
      // Keep syntax validation so typos are still caught
      monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions({
        noSemanticValidation: true,
        noSuggestionDiagnostics: true,
      });
      monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions({
        noSemanticValidation: true,
        noSuggestionDiagnostics: true,
      });
    }, []);

    const handleMount: OnMount = useCallback(
      (editorInstance, monaco) => {
        editorRef.current = editorInstance;
        monacoRef.current = monaco;

        // Show the Tab-trap escape hint while the editor owns the keyboard.
        focusListenersRef.current.push(
          editorInstance.onDidFocusEditorWidget(() => setIsFocused(true)),
          editorInstance.onDidBlurEditorWidget(() => setIsFocused(false))
        );

        // Associate the hint with the element that actually receives focus.
        // Monaco has no public describedby option (only `ariaLabel`), so this
        // reaches for its hidden <textarea>; the group-level aria-describedby
        // below remains the fallback if the internal structure ever changes.
        editorInstance
          .getDomNode()
          ?.querySelector("textarea")
          ?.setAttribute("aria-describedby", hintId);

        const saved = keepDraft
          ? restoreDraft(lessonId, storageScope, userId)
          : null;
        if (saved) {
          editorInstance.setValue(saved);
          // The wrapper subscribes onChange after onMount returns, so it
          // never reports this one. Run and Submit read the parent's copy.
          onChange?.(saved);
        }
      },
      [lessonId, storageScope, userId, hintId, onChange, keepDraft]
    );

    const handleChange = useCallback(
      (value: string | undefined) => {
        const code = value ?? "";
        clearMarkers();
        onChange?.(code);
        if (!keepDraft) return;

        // Debounced autosave
        if (autosaveTimerRef.current) {
          clearTimeout(autosaveTimerRef.current);
        }
        autosaveTimerRef.current = setTimeout(
          () => saveDraft(lessonId, storageScope, userId, code),
          AUTOSAVE_DELAY_MS
        );
      },
      [lessonId, storageScope, userId, onChange, clearMarkers, keepDraft]
    );

    // Cleanup autosave timer + focus listeners on unmount
    useEffect(() => {
      const focusListeners = focusListenersRef.current;
      return () => {
        if (autosaveTimerRef.current) {
          clearTimeout(autosaveTimerRef.current);
        }
        focusListeners.forEach((listener) => listener.dispose());
        focusListeners.length = 0;
      };
    }, []);

    return (
      <div
        role="group"
        className={cn(
          "relative flex h-full w-full flex-col overflow-hidden rounded-md border",
          className
        )}
        aria-label={tA11y("codeEditor")}
        aria-describedby={hintId}
      >
        <div className="relative min-h-0 flex-1">
          <Editor
            defaultValue={initialCode}
            language={getMonacoLanguage(language)}
            theme={themeName}
            beforeMount={handleBeforeMount}
            onMount={handleMount}
            onChange={handleChange}
            loading={<EditorSkeleton />}
            options={{
              readOnly,
              // Names Monaco's focus target (its hidden <textarea>) for screen
              // readers; the group label alone is not announced on focus.
              ariaLabel: tA11y("codeEditor"),
              minimap: { enabled: false },
              fontSize: 14,
              lineHeight: 22,
              fontFamily:
                "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Menlo, monospace",
              fontLigatures: true,
              tabSize: 2,
              insertSpaces: true,
              wordWrap: "off",
              scrollBeyondLastLine: false,
              automaticLayout: true,
              padding: { top: 16, bottom: 16 },
              renderLineHighlight: "line",
              cursorBlinking: "smooth",
              cursorSmoothCaretAnimation: "on",
              smoothScrolling: true,
              bracketPairColorization: { enabled: true },
              guides: {
                bracketPairs: true,
                indentation: true,
              },
              suggest: {
                showKeywords: true,
                showSnippets: true,
              },
              quickSuggestions: {
                other: true,
                comments: false,
                strings: false,
              },
              scrollbar: {
                verticalScrollbarSize: 8,
                horizontalScrollbarSize: 8,
                // Editors stacked in one lesson fill the viewport and the page
                // scrolls between them, so the wheel has to pass through once
                // the editor reaches its end. Monaco can't update this later.
                alwaysConsumeMouseWheel: !storageScope,
              },
              overviewRulerBorder: false,
              hideCursorInOverviewRuler: true,
              fixedOverflowWidgets: true,
              contextmenu: true,
              // "auto" defers to Monaco's screen-reader detection, which also
              // scales accessibilityPageSize. Tab focus mode itself stays OFF by
              // default (Tab indents while coding); the built-in
              // `editor.action.toggleTabFocusMode` chord advertised by the hint
              // below is the escape (WCAG 2.1.2), and F8 / Shift+F8 marker
              // navigation works against the syntax-only diagnostics configured
              // in beforeMount.
              accessibilitySupport: "auto",
            }}
          />
        </div>

        {/* Tab-trap escape hint — reserved strip, so its appearance on focus
            never shifts the layout. Plain text (no focusable content: it must
            not add a keyboard stop of its own) that fades in while the editor
            owns the keyboard. It stays in the accessibility tree at opacity-0,
            keeping the aria-describedby associations valid at all times.
            {escapeChord} is null until mount (SSR has no navigator). */}
        <p
          id={hintId}
          data-focused={isFocused || undefined}
          className={cn(
            "min-h-7 shrink-0 border-t border-border bg-card px-3 py-1.5 text-xs text-text-3 transition-opacity motion-reduce:transition-none",
            isFocused ? "opacity-100" : "opacity-0"
          )}
        >
          {escapeChord
            ? tA11y("editorKeyboardHint", { chord: escapeChord })
            : " "}
        </p>
      </div>
    );
  }
);

export function resetEditorStorage(
  lessonId: string,
  storageScope: string | undefined,
  userId: string | null | undefined
): void {
  clearDraft(lessonId, storageScope, userId);
}
