import { describe, expect, it } from 'vitest';
import {
  TOOL_WHITELIST,
  generateExecutionId,
  isExecutionId,
  isSafeRelativePath,
  isSafeToolName,
  isToolExposed,
  needsApproval,
  normalizeCapabilities,
  wrapDownlink,
} from '@agentnexus/protocol';

describe('protocol', () => {
  it('暴露两个预置智能体的 23 个工具', () => {
    expect(TOOL_WHITELIST).toHaveLength(23);
    expect(new Set(TOOL_WHITELIST).size).toBe(23);
    expect(TOOL_WHITELIST).toContain('read_website');
    expect(TOOL_WHITELIST).toContain('browser_upload');
    expect(TOOL_WHITELIST).toContain('xlsx_tool');
  });

  it('按白名单与审批规则判定工具', () => {
    expect(isToolExposed('browser_observe')).toBe(true);
    expect(isToolExposed('excalidraw_tool')).toBe(false);
    expect(needsApproval('browser_upload')).toBe(true);
    expect(needsApproval('browser_observe')).toBe(false);
    expect(isSafeToolName('read_website')).toBe(true);
    expect(isSafeToolName('../evil')).toBe(false);
  });

  it('工作区相对路径拒绝逃逸与绝对路径', () => {
    expect(isSafeRelativePath('results/page-1.json')).toBe(true);
    expect(isSafeRelativePath('../secret')).toBe(false);
    expect(isSafeRelativePath('/etc/passwd')).toBe(false);
    expect(isSafeRelativePath('C:/Windows')).toBe(false);
    expect(isSafeRelativePath('a\\b')).toBe(false);
    expect(isSafeRelativePath('a//b')).toBe(false);
  });

  it('执行 ID 固定 4 位且排除易混淆字符', () => {
    for (let index = 0; index < 20; index += 1) {
      const id = generateExecutionId(() => index / 20);
      expect(id).toHaveLength(4);
      expect(isExecutionId(id)).toBe(true);
      expect(id).not.toMatch(/[O0I1]/);
    }
    expect(isExecutionId('AB23')).toBe(true);
    expect(isExecutionId('ab23')).toBe(false);
    expect(isExecutionId('AB12')).toBe(false);
    expect(isExecutionId('ABCDE')).toBe(false);
  });

  it('能力列表去重且只保留已知能力', () => {
    expect(normalizeCapabilities(['host-session', 'host-session', 'nope', 42])).toEqual(['host-session']);
    expect(normalizeCapabilities(undefined)).toEqual([]);
  });

  it('下行帧包在 RELAY_DOWNLINK_FRAME 中', () => {
    const text = wrapDownlink({ type: 'TOOL_EXECUTION_REQUEST', payload: { toolName: 'browser_observe' } });
    expect(JSON.parse(text)).toMatchObject({
      type: 'RELAY_DOWNLINK_FRAME',
      payload: { inner: { type: 'TOOL_EXECUTION_REQUEST' } },
    });
  });
});
