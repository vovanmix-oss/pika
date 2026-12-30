/**
 * Tests for src/github.ts - parsePikaCommand (pure), and scrub behavior via createPR/postComment.
 * Black-box: test the interface and intent, not implementation.
 */
import { describe, it, expect } from 'vitest';
import { parsePikaCommand, getLinkedIssueNumber } from '../src/github.js';
import { PikaCommandType, ReviewRole } from '../src/types.js';

describe('parsePikaCommand', () => {
  it('returns null for null input', () => {
    expect(parsePikaCommand(null)).toBeNull();
  });

  it('returns null for undefined input', () => {
    expect(parsePikaCommand(undefined)).toBeNull();
  });

  it('returns null for non-string input', () => {
    expect(parsePikaCommand(123)).toBeNull();
    expect(parsePikaCommand({})).toBeNull();
    expect(parsePikaCommand([])).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(parsePikaCommand('')).toBeNull();
  });

  it('parses #pika code with prompt', () => {
    const cmd = parsePikaCommand('#pika code add tests');
    expect(cmd).not.toBeNull();
    expect(cmd!.type).toBe(PikaCommandType.Code);
    expect(cmd!.prompt).toBe('add tests');
    expect(cmd!.skipSpec).toBeFalsy();
  });

  it('parses #pika code with --no-spec flag', () => {
    const cmd = parsePikaCommand('#pika code --no-spec add tests');
    expect(cmd).not.toBeNull();
    expect(cmd!.type).toBe(PikaCommandType.Code);
    expect(cmd!.skipSpec).toBe(true);
    expect(cmd!.prompt).toBe('add tests');
  });

  it('parses #pika code --no-spec with empty prompt', () => {
    const cmd = parsePikaCommand('#pika code --no-spec');
    expect(cmd).not.toBeNull();
    expect(cmd!.skipSpec).toBe(true);
    expect(cmd!.prompt).toBe('');
  });

  it('parses --no-spec at end of prompt (position-independent)', () => {
    const cmd = parsePikaCommand('#pika code add unit tests --no-spec');
    expect(cmd).not.toBeNull();
    expect(cmd!.skipSpec).toBe(true);
    expect(cmd!.prompt).toBe('add unit tests');
  });

  it('ignores quoted reply and uses current instruction (context scoping)', () => {
    const body = `> #pika code setup the database
#pika code --no-spec fix the migration script instead`;
    const cmd = parsePikaCommand(body);
    expect(cmd).not.toBeNull();
    expect(cmd!.type).toBe(PikaCommandType.Code);
    expect(cmd!.skipSpec).toBe(true);
    expect(cmd!.prompt).toBe('fix the migration script instead');
  });

  it('does not treat --no-specifications as --no-spec (word-boundary)', () => {
    const cmd = parsePikaCommand('#pika code update the --no-specifications file');
    expect(cmd).not.toBeNull();
    expect(cmd!.skipSpec).toBe(false);
    expect(cmd!.prompt).toBe('update the --no-specifications file');
  });

  it('parses review with --no-spec before roles', () => {
    const cmd = parsePikaCommand('#pika review --no-spec [security] check XSS');
    expect(cmd).not.toBeNull();
    expect(cmd!.skipSpec).toBe(true);
    expect(cmd!.roles).toEqual([ReviewRole.Security]);
    expect(cmd!.prompt).toBe('check XSS');
  });

  it('strips blockquotes with leading whitespace', () => {
    const body = ` > #pika code old command
#pika code actual command`;
    const cmd = parsePikaCommand(body);
    expect(cmd).not.toBeNull();
    expect(cmd!.prompt).toBe('actual command');
  });

  it('does not trigger on mid-line mention', () => {
    expect(parsePikaCommand('I really like the new #pika code feature')).toBeNull();
  });

  it('strips multiple --no-spec occurrences', () => {
    const cmd = parsePikaCommand('#pika code --no-spec fix the bug --no-spec');
    expect(cmd).not.toBeNull();
    expect(cmd!.skipSpec).toBe(true);
    expect(cmd!.prompt).toBe('fix the bug');
  });

  it('strips adjacent overlapping --no-spec occurrences', () => {
    const cmd = parsePikaCommand('#pika code --no-spec --no-spec fix the bug');
    expect(cmd).not.toBeNull();
    expect(cmd!.skipSpec).toBe(true);
    expect(cmd!.prompt).toBe('fix the bug');
  });

  it('parses #pika code with multiline prompt (case insensitive)', () => {
    const cmd = parsePikaCommand('#PIKA CODE fix the bug\n\nand add tests');
    expect(cmd).not.toBeNull();
    expect(cmd!.type).toBe(PikaCommandType.Code);
    expect(cmd!.prompt).toContain('fix the bug');
  });

  it('trims prompt for code command', () => {
    const cmd = parsePikaCommand('#pika code   \n  do something  \n');
    expect(cmd!.prompt).toBe('do something');
  });

  it('allows empty prompt for code', () => {
    const cmd = parsePikaCommand('#pika code');
    expect(cmd).not.toBeNull();
    expect(cmd!.prompt).toBe('');
  });

  it('parses #pika review without roles (all roles)', () => {
    const cmd = parsePikaCommand('#pika review check security');
    expect(cmd).not.toBeNull();
    expect(cmd!.type).toBe(PikaCommandType.Review);
    expect(cmd!.prompt).toBe('check security');
    expect(cmd!.roles).toEqual(Object.values(ReviewRole));
    expect(cmd!.skipSpec).toBeFalsy();
  });

  it('parses #pika review with --no-spec flag', () => {
    const cmd = parsePikaCommand('#pika review --no-spec check security');
    expect(cmd).not.toBeNull();
    expect(cmd!.type).toBe(PikaCommandType.Review);
    expect(cmd!.skipSpec).toBe(true);
    expect(cmd!.prompt).toBe('check security');
  });

  it('parses #pika review with roles and --no-spec', () => {
    const cmd = parsePikaCommand('#pika review [security, architect] --no-spec full review');
    expect(cmd).not.toBeNull();
    expect(cmd!.roles).toEqual([ReviewRole.Security, ReviewRole.Architect]);
    expect(cmd!.skipSpec).toBe(true);
    expect(cmd!.prompt).toBe('full review');
  });

  it('parses #pika review with single role', () => {
    const cmd = parsePikaCommand('#pika review [security] check for XSS');
    expect(cmd).not.toBeNull();
    expect(cmd!.type).toBe(PikaCommandType.Review);
    expect(cmd!.prompt).toBe('check for XSS');
    expect(cmd!.roles).toEqual([ReviewRole.Security]);
  });

  it('parses #pika review with multiple roles', () => {
    const cmd = parsePikaCommand('#pika review [security, performance, quality] full review');
    expect(cmd).not.toBeNull();
    expect(cmd!.roles).toEqual([ReviewRole.Security, ReviewRole.Performance, ReviewRole.Quality]);
  });

  it('parses #pika review with whitespace in role list', () => {
    const cmd = parsePikaCommand('#pika review [ architect , test ] review');
    expect(cmd).not.toBeNull();
    expect(cmd!.roles).toEqual([ReviewRole.Architect, ReviewRole.Test]);
  });

  it('sets invalidRoles when some roles are invalid', () => {
    const cmd = parsePikaCommand('#pika review [secrity, performance] review');
    expect(cmd).not.toBeNull();
    expect(cmd!.invalidRoles).toBe(true);
    expect(cmd!.roles).toEqual([]);
  });

  it('sets invalidRoles when all roles are invalid', () => {
    const cmd = parsePikaCommand('#pika review [foo, bar, baz] review');
    expect(cmd).not.toBeNull();
    expect(cmd!.invalidRoles).toBe(true);
    expect(cmd!.roles).toEqual([]);
  });

  it('prefers code over review when both could match (code comes first in regex)', () => {
    const cmd = parsePikaCommand('#pika code review this');
    expect(cmd!.type).toBe(PikaCommandType.Code);
    expect(cmd!.prompt).toBe('review this');
  });

  it('returns null when no #pika command present', () => {
    expect(parsePikaCommand('just a regular comment')).toBeNull();
    expect(parsePikaCommand('pika code')).toBeNull();
    expect(parsePikaCommand('# pika code')).toBeNull();
  });

  it('does not trigger on partial command words', () => {
    expect(parsePikaCommand('#pika codemagic')).toBeNull();
    expect(parsePikaCommand('#pika reviewer')).toBeNull();
    expect(parsePikaCommand('I love the #pika codemagic tool!')).toBeNull();
    expect(parsePikaCommand('#pika reviewer check this')).toBeNull();
  });
});

describe('getLinkedIssueNumber', () => {
  it('returns null for null input', () => {
    expect(getLinkedIssueNumber(null)).toBeNull();
  });

  it('returns null for undefined input', () => {
    expect(getLinkedIssueNumber(undefined)).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(getLinkedIssueNumber('')).toBeNull();
  });

  it('extracts issue number from Closes #N', () => {
    expect(getLinkedIssueNumber('Closes #42')).toBe(42);
  });

  it('extracts issue number from Fixes #N', () => {
    expect(getLinkedIssueNumber('Fixes #123')).toBe(123);
  });

  it('extracts issue number from Resolves #N', () => {
    expect(getLinkedIssueNumber('Resolves #7')).toBe(7);
  });

  it('is case insensitive', () => {
    expect(getLinkedIssueNumber('CLOSES #1')).toBe(1);
    expect(getLinkedIssueNumber('fixes #2')).toBe(2);
    expect(getLinkedIssueNumber('resolves #3')).toBe(3);
  });

  it('extracts from longer PR body', () => {
    const body = `## Summary
This PR implements the feature.

Closes #99

## Checklist
- [x] Done`;
    expect(getLinkedIssueNumber(body)).toBe(99);
  });

  it('returns first match when multiple keywords present', () => {
    const body = 'Fixes #5 and Resolves #6';
    expect(getLinkedIssueNumber(body)).toBe(5);
  });

  it('returns null when no Closes/Fixes/Resolves present', () => {
    expect(getLinkedIssueNumber('Just a regular description')).toBeNull();
    expect(getLinkedIssueNumber('Closes #')).toBeNull();
    expect(getLinkedIssueNumber('Closes #abc')).toBeNull();
  });
});
