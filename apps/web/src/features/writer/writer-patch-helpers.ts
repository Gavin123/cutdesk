export interface WriterScriptPatchProposal {
  id: string;
  mode: 'replace_range' | 'append' | 'replace_all';
  startOffset: number;
  endOffset: number;
  beforeSnippet: string;
  replacementText: string;
  rationale: string;
}

/** 校验并解析总导演推送的局部剧本修订建议（严格核对 documentId 与 revision 防覆盖新编辑） */
export function parseWriterScriptPatch(params: {
  id: string;
  fields: Record<string, unknown>;
  currentDocumentId: string;
  currentRevision: number;
  currentScript: string;
}): { ok: true; proposal: WriterScriptPatchProposal } | { ok: false; status: 'dirty_blocked' | 'invalid_target'; message: string } {
  const { fields, currentDocumentId, currentRevision, currentScript } = params;
  const expectedDoc = typeof fields['expectedDocumentId'] === 'string' ? fields['expectedDocumentId'].trim() : '';
  if (expectedDoc && expectedDoc !== currentDocumentId) {
    return { ok: false, status: 'dirty_blocked', message: '目标剧本草稿已切换，已阻止旧修订建议覆盖' };
  }
  const expectedRev = fields['expectedRevision'];
  if (typeof expectedRev === 'number' && Number.isFinite(expectedRev) && Math.round(expectedRev) !== currentRevision) {
    return {
      ok: false,
      status: 'dirty_blocked',
      message: `草稿已更新至版本 v${currentRevision}（建议基于 v${Math.round(expectedRev)}），请重新核对`,
    };
  }

  const replacementText = typeof fields['replacementText'] === 'string' ? fields['replacementText'] : '';
  if (!replacementText.trim()) {
    return { ok: false, status: 'invalid_target', message: '修订建议缺少 replacementText 正文' };
  }
  const rawMode = fields['mode'];
  const mode: WriterScriptPatchProposal['mode'] =
    rawMode === 'append' || rawMode === 'replace_all' ? rawMode : 'replace_range';
  const total = currentScript.length;

  let startOffset = 0;
  let endOffset = total;
  if (mode === 'append') {
    startOffset = total;
    endOffset = total;
  } else if (mode === 'replace_range') {
    const rawStart = typeof fields['startOffset'] === 'number' && Number.isFinite(fields['startOffset']) ? Math.round(fields['startOffset']) : 0;
    const rawEnd = typeof fields['endOffset'] === 'number' && Number.isFinite(fields['endOffset']) ? Math.round(fields['endOffset']) : total;
    startOffset = Math.max(0, Math.min(total, rawStart));
    endOffset = Math.max(startOffset, Math.min(total, rawEnd));
  }

  const beforeSnippet =
    mode === 'append'
      ? currentScript.slice(Math.max(0, total - 120))
      : currentScript.slice(startOffset, Math.min(endOffset, startOffset + 240));
  const rationale =
    typeof fields['rationale'] === 'string' && fields['rationale'].trim()
      ? fields['rationale'].trim().slice(0, 200)
      : 'AI 总导演建议优化该段落的冲突节奏与可拍性';

  return {
    ok: true,
    proposal: { id: params.id, mode, startOffset, endOffset, beforeSnippet, replacementText, rationale },
  };
}

/** 将用户确认采纳的修订建议应用到当前剧本正文，返回新正文 */
export function applyWriterScriptPatch(
  currentScript: string,
  proposal: WriterScriptPatchProposal,
): string {
  if (proposal.mode === 'replace_all') return proposal.replacementText;
  if (proposal.mode === 'append') {
    return currentScript.trim()
      ? `${currentScript}\n\n${proposal.replacementText}`
      : proposal.replacementText;
  }
  return (
    currentScript.slice(0, proposal.startOffset) +
    proposal.replacementText +
    currentScript.slice(proposal.endOffset)
  );
}
