import * as vscode from 'vscode';
import { STORE_VERSION, type WorkspaceConfig } from '@changetrail/core';

export type ReviewMode = 'highlights' | 'inlineDiff';
export type GroupBy = 'turn' | 'folder' | 'flat';
export type StageChanges = 'ask' | 'all' | 'accepted';

export interface Settings {
  reviewMode: ReviewMode;
  autoFollowActiveChat: boolean;
  groupBy: GroupBy;
  hideFormatting: boolean;
  treatMyEditsAsReviewed: boolean;
  treatCommittedAsReviewed: boolean;
  autoAdvance: boolean;
  secretGlobs: string[];
  maxFileSizeMB: number;
  retentionDays: number;
  injectRejectNotes: boolean;
  storePrompts: boolean;
  quickDiff: boolean;
  stageChanges: StageChanges;
  askWhyOnReject: boolean;
}

export function settings(): Settings {
  const c = vscode.workspace.getConfiguration('changetrail');
  return {
    reviewMode: c.get<ReviewMode>('reviewMode', 'inlineDiff'),
    autoFollowActiveChat: c.get('autoFollowActiveChat', true),
    groupBy: c.get<GroupBy>('groupBy', 'turn'),
    hideFormatting: c.get('hideFormatting', true),
    treatMyEditsAsReviewed: c.get('treatMyEditsAsReviewed', true),
    treatCommittedAsReviewed: c.get('treatCommittedAsReviewed', true),
    autoAdvance: c.get('autoAdvance', true),
    secretGlobs: c.get<string[]>('secretGlobs', []),
    maxFileSizeMB: c.get('maxFileSizeMB', 5),
    retentionDays: c.get('retentionDays', 30),
    injectRejectNotes: c.get('injectRejectNotes', false),
    storePrompts: c.get('storePrompts', true),
    quickDiff: c.get('quickDiff', false),
    stageChanges: c.get<StageChanges>('stageChanges', 'ask'),
    askWhyOnReject: c.get('askWhyOnReject', true),
  };
}

export async function updateSetting<K extends keyof Settings>(
  key: K,
  value: Settings[K],
): Promise<void> {
  await vscode.workspace
    .getConfiguration('changetrail')
    .update(key, value, vscode.ConfigurationTarget.Global);
}

/** The subset the recorder reads from the store's config.json. */
export function recorderConfig(s: Settings, paused: boolean | undefined): WorkspaceConfig {
  return {
    v: STORE_VERSION,
    ...(paused ? { paused } : {}),
    injectRejectNotes: s.injectRejectNotes,
    storePrompts: s.storePrompts,
    secretGlobs: s.secretGlobs,
    maxFileSizeMB: s.maxFileSizeMB,
    retentionDays: s.retentionDays,
  };
}
