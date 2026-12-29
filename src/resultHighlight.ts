/**
 * The highlight that marks a search result in the editor.
 *
 * @module
 */
import * as vscode from 'vscode';

/**
 * Highlights the line of a result, and its key in a stronger color.
 *
 * All colors come from the theme. Themes with high contrast also define borders, and in other
 * themes the borders are invisible.
 */
export class ResultHighlight implements vscode.Disposable {
  private readonly lineDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('editor.selectionHighlightBackground'),
    border: '1px solid',
    borderColor: new vscode.ThemeColor('editor.rangeHighlightBorder'),
    // The mark in the scroll bar.
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.rangeHighlightForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Full,
  });
  private readonly keyDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
    outline: '1px solid',
    outlineColor: new vscode.ThemeColor('editor.findMatchHighlightBorder'),
  });

  /** Replaces the highlight in an editor. Without a range, the editor has no highlight afterwards. */
  update(editor: vscode.TextEditor, keyRange?: vscode.Range): void {
    const ranges = keyRange ? [keyRange] : [];
    editor.setDecorations(this.lineDecoration, ranges);
    editor.setDecorations(this.keyDecoration, ranges);
  }

  dispose(): void {
    this.lineDecoration.dispose();
    this.keyDecoration.dispose();
  }
}
