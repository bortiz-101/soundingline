/**
 * A stand-in for the documents of VS Code, for tests that run without it.
 *
 * @module
 */
import type * as vscode from 'vscode';

type ChangeEvent = Pick<vscode.TextDocumentChangeEvent, 'document' | 'contentChanges'>;

/** An editable YAML document. It has only the members that `SearchClient` uses. */
export class FakeDocument {
  readonly uri: string;
  readonly languageId = 'yaml';
  version = 1;
  isClosed = false;
  private text: string;

  constructor(uri: string, text: string) {
    this.uri = uri;
    this.text = text;
  }

  /** This document with the type that `SearchClient` expects. */
  get asTextDocument(): vscode.TextDocument {
    return this as unknown as vscode.TextDocument;
  }

  getText(): string {
    return this.text;
  }

  /** Converts an offset in the text to a line and a column. */
  positionAt(offset: number): vscode.Position {
    const lines = this.text.slice(0, offset).split('\n');
    return { line: lines.length - 1, character: lines.at(-1)!.length } as vscode.Position;
  }

  /** Replaces the text between two offsets and returns the event that VS Code would send. */
  replace(start: number, end: number, text: string): ChangeEvent {
    const range = { start: this.positionAt(start), end: this.positionAt(end) } as vscode.Range;
    this.text = this.text.slice(0, start) + text + this.text.slice(end);
    this.version++;
    return { document: this.asTextDocument, contentChanges: [{ range, rangeOffset: start, rangeLength: end - start, text }] };
  }
}
