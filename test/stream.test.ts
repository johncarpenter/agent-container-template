import { describe, it, expect } from 'vitest';
import { AISDKStreamEncoder, createSSEWriter } from '../src/stream.js';
import type { AIStreamPart } from '../src/types.js';

describe('AISDKStreamEncoder', () => {
  function createTestEncoder() {
    const parts: AIStreamPart[] = [];
    let closed = false;
    const writer = createSSEWriter((data) => {
      // Parse the SSE data line
      if (data === 'data: [DONE]\n\n') {
        closed = true;
        return;
      }
      const jsonStr = data.replace('data: ', '').replace('\n\n', '');
      parts.push(JSON.parse(jsonStr));
    });
    const encoder = new AISDKStreamEncoder(writer);
    return { encoder, parts, isClosed: () => closed };
  }

  it('emits start with session data', () => {
    const { encoder, parts } = createTestEncoder();
    encoder.onAgentStart('sess-1', 'job-1');

    expect(parts).toHaveLength(3);
    expect(parts[0]).toEqual({ type: 'data-session', data: { sessionId: 'sess-1', branch: 'session/sess-1' } });
    expect(parts[1]).toEqual({ type: 'data-job', data: { jobId: 'job-1', status: 'running' } });
    expect(parts[2]).toMatchObject({ type: 'start' });
  });

  it('streams text deltas with start/end', () => {
    const { encoder, parts } = createTestEncoder();
    encoder.onTextDelta('Hello');
    encoder.onTextDelta(' world');
    encoder.endText();

    // start-step, text-start, 2x text-delta, text-end, finish-step
    expect(parts[0]).toEqual({ type: 'start-step' });
    expect(parts[1]).toMatchObject({ type: 'text-start' });
    expect(parts[2]).toMatchObject({ type: 'text-delta', delta: 'Hello' });
    expect(parts[3]).toMatchObject({ type: 'text-delta', delta: ' world' });
    expect(parts[4]).toMatchObject({ type: 'text-end' });
    expect(parts[5]).toEqual({ type: 'finish-step' });
  });

  it('emits tool call events', () => {
    const { encoder, parts } = createTestEncoder();
    encoder.onToolCallStart('tc-1', 'Read');
    encoder.onToolCall('tc-1', 'Read', { path: '/foo' });
    encoder.onToolResult('tc-1', { content: 'file content' });

    expect(parts).toContainEqual({
      type: 'tool-call-streaming-start',
      toolCallId: 'tc-1',
      toolName: 'Read',
    });
    expect(parts).toContainEqual({
      type: 'tool-call',
      toolCallId: 'tc-1',
      toolName: 'Read',
      args: { path: '/foo' },
    });
    expect(parts).toContainEqual({
      type: 'tool-result',
      toolCallId: 'tc-1',
      result: { content: 'file content' },
    });
  });

  it('emits finish with usage data and [DONE]', () => {
    const { encoder, parts, isClosed } = createTestEncoder();
    encoder.onComplete({ inputTokens: 100, outputTokens: 50 });

    expect(parts).toContainEqual({
      type: 'data-usage',
      data: { inputTokens: 100, outputTokens: 50 },
    });
    expect(parts).toContainEqual({ type: 'finish' });
    expect(isClosed()).toBe(true);
  });

  it('ends text before tool call', () => {
    const { encoder, parts } = createTestEncoder();
    encoder.onTextDelta('Some text');
    encoder.onToolCallStart('tc-1', 'Bash');

    // Should have: start-step, text-start, text-delta, text-end, finish-step, start-step, tool-call-streaming-start
    const types = parts.map((p) => p.type);
    const textEndIdx = types.indexOf('text-end');
    const toolStartIdx = types.indexOf('tool-call-streaming-start');
    expect(textEndIdx).toBeLessThan(toolStartIdx);
  });

  it('emits file change data part', () => {
    const { encoder, parts } = createTestEncoder();
    encoder.onFileChange('content/page.md', 'modified');

    expect(parts).toContainEqual({
      type: 'data-file-change',
      data: { path: 'content/page.md', action: 'modified' },
    });
  });
});
