/**
 * Desktop-only code editor chunk entry. Built as a separate IIFE bundle
 * (dist/editor.js, global `window.LewisEditor`) and lazy-injected by the file
 * panel on demand, so CodeMirror stays out of the main webview bundle (same
 * shape as the terminal chunk next to it).
 */
export { createCodeEditor } from "./components/fileEditor/createCodeEditor";
export type {
  CodeEditorHandle,
  CodeEditorOptions,
} from "./components/fileEditor/createCodeEditor";
export { createReadOnlyCodeView } from "./components/fileEditor/createReadOnlyCodeView";
export type {
  ReadOnlyCodeViewHandle,
  ReadOnlyCodeViewOptions,
  ReadOnlyHit,
} from "./components/fileEditor/createReadOnlyCodeView";
