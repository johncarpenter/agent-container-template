import { v4 as uuidv4 } from 'uuid';
import type { AIStreamPart, AIStreamWriter, ToolCallRecord } from './types.js';

/**
 * Encodes Agent SDK events into Vercel AI SDK UI Message Stream protocol.
 * Writes SSE-formatted data parts to a WritableStreamDefaultWriter.
 */
export class AISDKStreamEncoder {
  private writer: AIStreamWriter;
  private messageId: string;
  private currentTextId: string | null = null;
  private inStep = false;

  constructor(writer: AIStreamWriter) {
    this.writer = writer;
    this.messageId = uuidv4();
  }

  /** Send session metadata and start the message */
  onAgentStart(sessionId: string, jobId: string): void {
    this.writer.write({
      type: 'data-session',
      data: { sessionId, branch: `session/${sessionId}` },
    });
    this.writer.write({
      type: 'data-job',
      data: { jobId, status: 'running' },
    });
    this.writer.write({ type: 'start', messageId: this.messageId });
  }

  /** Start a new text block */
  startText(): string {
    if (this.currentTextId) {
      this.endText();
    }
    if (!this.inStep) {
      this.writer.write({ type: 'start-step' });
      this.inStep = true;
    }
    this.currentTextId = uuidv4();
    this.writer.write({ type: 'text-start', id: this.currentTextId });
    return this.currentTextId;
  }

  /** Stream a text delta */
  onTextDelta(delta: string): void {
    if (!this.currentTextId) {
      this.startText();
    }
    this.writer.write({
      type: 'text-delta',
      id: this.currentTextId!,
      delta,
    });
  }

  /** End the current text block */
  endText(): void {
    if (this.currentTextId) {
      this.writer.write({ type: 'text-end', id: this.currentTextId });
      this.currentTextId = null;
    }
    if (this.inStep) {
      this.writer.write({ type: 'finish-step' });
      this.inStep = false;
    }
  }

  /** Emit a tool call start */
  onToolCallStart(toolCallId: string, toolName: string): void {
    // End any current text block
    if (this.currentTextId) {
      this.endText();
    }
    if (!this.inStep) {
      this.writer.write({ type: 'start-step' });
      this.inStep = true;
    }
    this.writer.write({
      type: 'tool-call-streaming-start',
      toolCallId,
      toolName,
    });
  }

  /** Emit tool input delta (streaming args) */
  onToolInputDelta(toolCallId: string, toolName: string, argsTextDelta: string): void {
    this.writer.write({
      type: 'tool-call-delta',
      toolCallId,
      toolName,
      argsTextDelta,
    });
  }

  /** Emit tool call complete with full args */
  onToolCall(toolCallId: string, toolName: string, args: unknown): void {
    this.writer.write({
      type: 'tool-call',
      toolCallId,
      toolName,
      args,
    });
  }

  /** Emit tool result */
  onToolResult(toolCallId: string, result: unknown): void {
    this.writer.write({
      type: 'tool-result',
      toolCallId,
      result,
    });
    if (this.inStep) {
      this.writer.write({ type: 'finish-step' });
      this.inStep = false;
    }
  }

  /** Emit a file change notification */
  onFileChange(path: string, action: string): void {
    this.writer.write({
      type: 'data-file-change',
      data: { path, action },
    });
  }

  /** Complete the stream */
  onComplete(usage?: { inputTokens: number; outputTokens: number; model?: string }): void {
    if (this.currentTextId) {
      this.endText();
    }
    if (usage) {
      this.writer.write({ type: 'data-usage', data: usage });
    }
    this.writer.write({ type: 'finish' });
    this.writer.close();
  }

  /** Emit an error */
  onError(message: string): void {
    if (this.currentTextId) {
      this.endText();
    }
    this.writer.write({ type: 'data-error' as `data-${string}`, data: { message } });
    this.writer.write({ type: 'finish' });
    this.writer.close();
  }
}

/**
 * Creates an AIStreamWriter that writes SSE-formatted data to a raw writable.
 */
export function createSSEWriter(
  writeFn: (data: string) => void | Promise<void>,
): AIStreamWriter {
  return {
    write(part: AIStreamPart): void {
      writeFn(`data: ${JSON.stringify(part)}\n\n`);
    },
    close(): void {
      writeFn('data: [DONE]\n\n');
    },
  };
}
