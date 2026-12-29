/**
 * A document that behaves like the ones of VS Code, for tests that run without it.
 *
 * @module
 */
import type * as vscode from 'vscode';

type ChangeEvent = Pick<vscode.TextDocumentChangeEvent, 'document' | 'contentChanges'>;

export class FakeDocument {
  readonly uri: string;
  readonly languageId = 'yaml';
  version = 1;
  eol = 1;
  isClosed = false;
  private text: string;

  constructor(uri: string, text: string) {
    this.uri = uri;
    this.text = text;
  }

  /** This document with the type that `SearchClient` expects. */
  get asDocument(): vscode.TextDocument {
    return this as unknown as vscode.TextDocument;
  }

  getText(): string {
    return this.text;
  }

  positionAt(offset: number): vscode.Position {
    const lines = this.text.slice(0, offset).split('\n');
    return { line: lines.length - 1, character: lines.at(-1)!.length } as vscode.Position;
  }

  /** Replaces the text between two offsets and returns the event that VS Code would send. */
  replace(start: number, end: number, text: string): ChangeEvent {
    const range = { start: this.positionAt(start), end: this.positionAt(end) } as vscode.Range;
    this.text = this.text.slice(0, start) + text + this.text.slice(end);
    this.version++;
    return { document: this.asDocument, contentChanges: [{ range, rangeOffset: start, rangeLength: end - start, text }] };
  }
}
