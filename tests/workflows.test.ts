/**
 * Tests for src/workflows.ts - stripAnsi (pure utility), buildPrompt (template injection).
 */
import { describe, it, expect } from 'vitest';
import { stripAnsi, buildPrompt } from '../src/workflows.js';
import { ReviewRole } from '../src/types.js';

describe('buildPrompt', () => {
  it('injects SPEC_BLOCK when spec title and description provided', () => {
    const out = buildPrompt(
      'code',
      'Fix bug',
      'The bug causes crash',
      '',
      '',
      null,
      null,
      '',
      ''
    );
    expect(out).toContain('# Specification');
    expect(out).toContain('**Title:** Fix bug');
    expect(out).toContain('**Description:** The bug causes crash');
  });

  it('injects PR_BLOCK when PR title and description provided', () => {
    const out = buildPrompt(
      'code',
      '',
      '',
      'PR Title',
      'PR body here',
      null,
      null,
      '',
      ''
    );
    expect(out).toContain('# Current PR');
    expect(out).toContain('**Title:** PR Title');
    expect(out).toContain('**Description:** PR body here');
  });

  it('injects both SPEC_BLOCK and PR_BLOCK when both provided', () => {
    const out = buildPrompt(
      'code',
      'Spec',
      'Spec desc',
      'PR',
      'PR desc',
      null,
      null,
      '',
      ''
    );
    expect(out).toContain('# Specification');
    expect(out).toContain('# Current PR');
  });

  it('injects MESSAGE placeholder', () => {
    const out = buildPrompt('code', '', '', '', '', null, null, 'user message here', '');
    expect(out).toContain('user message here');
  });

  it('injects REPO_CONTEXT placeholder', () => {
    const out = buildPrompt('code', '', '', '', '', null, null, '', 'AGENTS.md content');
    expect(out).toContain('AGENTS.md content');
  });

  it('produces empty SPEC_BLOCK when spec title and desc are empty', () => {
    const out = buildPrompt('code', '', '', 'PR', 'PR', null, null, '', '');
    expect(out).not.toContain('# Specification');
    expect(out).toContain('# Current PR');
  });

  it('produces empty PR_BLOCK when PR title and desc are empty', () => {
    const out = buildPrompt('code', 'Spec', 'Spec', '', '', null, null, '', '');
    expect(out).toContain('# Specification');
    expect(out).not.toContain('# Current PR');
  });

  it('injects Base branch when prBaseBranch provided', () => {
    const out = buildPrompt('code', '', '', 'PR', 'desc', 'develop', null, '', '');
    expect(out).toContain('**Base:** origin/develop');
  });

  it('works with review role', () => {
    const out = buildPrompt(
      ReviewRole.Security,
      'Spec',
      'Desc',
      '',
      '',
      null,
      null,
      'review message',
      ''
    );
    expect(out).toContain('# Specification');
    expect(out).toContain('review message');
  });

  it('does not include BASE_BRANCH (removed in agent autonomy update)', () => {
    const out = buildPrompt('code', '', '', '', '', null, null, '', '');
    expect(out).not.toContain('{{BASE_BRANCH}}');
  });
});

describe('stripAnsi', () => {
  it('returns empty string unchanged', () => {
    expect(stripAnsi('')).toBe('');
  });

  it('returns plain text unchanged', () => {
    const text = 'Hello, world!';
    expect(stripAnsi(text)).toBe(text);
  });

  it('strips basic CSI color codes', () => {
    expect(stripAnsi('\u001b[31mred\u001b[0m')).toBe('red');
  });

  it('strips multiple escape sequences', () => {
    expect(stripAnsi('\u001b[1mbold\u001b[0m \u001b[32mgreen\u001b[0m')).toBe('bold green');
  });

  it('strips 256-color codes', () => {
    expect(stripAnsi('\u001b[38;5;196mcolor\u001b[0m')).toBe('color');
  });

  it('strips complex CSI sequences', () => {
    expect(stripAnsi('\u001b[1;32;43mstyled\u001b[0m')).toBe('styled');
  });

  it('preserves text between sequences', () => {
    const input = 'start\u001b[31m mid \u001b[0mend';
    expect(stripAnsi(input)).toBe('start mid end');
  });

  it('handles OSC (ESC ]) sequences if in range', () => {
    const input = 'text\u009b[0m';
    expect(stripAnsi(input)).toBe('text');
  });
});
