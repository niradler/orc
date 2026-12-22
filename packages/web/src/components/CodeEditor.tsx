import type { ReactNode } from "react";
import { MarkdownEditor, type MarkdownEditorProps } from "@/components/MarkdownEditor";
import { SourceCodeEditor } from "@/components/SourceCodeEditor";
import { isMarkdownFile } from "@/lib/file-kind";

export type CodeEditorProps = {
  path: string;
  value: string;
  onChange?: (value: string) => void;
  onSave?: () => void;
  readOnly?: boolean;
  height?: number | string;
  testId?: string;
  id?: string;
  label?: string;
  placeholder?: string;
  hidePreview?: boolean;
  defaultWrap?: boolean;
  header?: ReactNode;
  actions?: ReactNode;
  mode?: MarkdownEditorProps["mode"];
  onModeChange?: MarkdownEditorProps["onModeChange"];
  layout?: MarkdownEditorProps["layout"];
  hideFrontmatter?: boolean;
  pageTitle?: string;
  compact?: boolean;
  line?: number;
  initialMode?: MarkdownEditorProps["initialMode"];
  previewLinks?: boolean;
};

export function CodeEditor(props: CodeEditorProps) {
  if (isMarkdownFile(props.path) && !props.hidePreview) return <MarkdownEditor {...props} />;
  return <SourceCodeEditor {...props} />;
}
