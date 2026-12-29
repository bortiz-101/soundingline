/**
 * The highlight that marks a search result in the editor.
 *
 * @module
 */
import * as vscode from 'vscode';

/**
 * Highlights the line of a result, with the key in a stronger color and a mark in the scroll bar.
 *
 * ```ts
 * const highlight = new ResultHighlight();
 * highlight.show(editor, keyRange);
 * highlight.clear(editor);
 * ```
 *
 * All colors come from the theme. High contrast themes also define the borders. In other themes
 * the borders are invisible.
 */
export class ResultHighlight implements vscode.Disposable {
  private readonly lineDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    // `editor.rangeHighlightBackground` would fit by name, but it is hard to see in some dark themes.
    backgroundColor: new vscode.ThemeColor('editor.selectionHighlightBackground'),
    border: '1px solid',
    borderColor: new vscode.ThemeColor('editor.rangeHighlightBorder'),
    // The overview ruler is the part of the scroll bar that shows marks.
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.rangeHighlightForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Full,
  });
  private readonly keyDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
    outline: '1px solid',
    outlineColor: new vscode.ThemeColor('editor.findMatchHighlightBorder'),
  });

  /**
   * Highlights a result. An editor has at most one highlight, so this replaces the previous one.
   *
   * @param keyRange - The position of the key.
   */
  show(editor: vscode.TextEditor, keyRange: vscode.Range): void {
    editor.setDecorations(this.lineDecoration, [keyRange]);
    editor.setDecorations(this.keyDecoration, [keyRange]);
  }

  /** Removes the highlight from an editor. */
  clear(editor: vscode.TextEditor): void {
    editor.setDecorations(this.lineDecoration, []);
    editor.setDecorations(this.keyDecoration, []);
  }

  /** Removes the highlight from all editors. */
  dispose(): void {
    this.lineDecoration.dispose();
    this.keyDecoration.dispose();
  }
}
