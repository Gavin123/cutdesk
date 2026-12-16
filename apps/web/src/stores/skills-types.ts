import type {
  CommandSafetyClass,
  SkillFrontmatter,
  SkillMode,
  SkillSourceTier,
  SkillTrigger,
} from '@cutdesk/shared';

export type SkillWriteScope = 'user' | 'project';

export interface SkillLoadDiagnostic {
  skillId: string;
  tier: SkillSourceTier;
  code: string;
  message: string;
}

export interface ManagedSkillItem {
  id: string;
  name: string;
  version: string;
  mode: SkillMode;
  summary: string;
  toolsets: string[];
  triggers: SkillTrigger;
  safetyClass: CommandSafetyClass;
  sourceTier: SkillSourceTier;
  hasBuiltin: boolean;
  hasUserOverride: boolean;
  hasProjectOverride: boolean;
  enabled: boolean;
  referenceFiles: string[];
}

export interface ManagedSkillListResponse {
  items: ManagedSkillItem[];
  diagnostics: SkillLoadDiagnostic[];
  disabledSkillIds: string[];
}

export interface SkillReferenceFileItem {
  file: string;
  content: string;
  sourceTier: SkillSourceTier;
}

export interface ManagedSkillDetail {
  id: string;
  rawMarkdown: string;
  frontmatter: SkillFrontmatter;
  bodyMarkdown: string;
  sourceTier: SkillSourceTier;
  hasBuiltin: boolean;
  hasUserOverride: boolean;
  hasProjectOverride: boolean;
  enabled: boolean;
  references: SkillReferenceFileItem[];
  builtinRawMarkdown: string | null;
}

export interface SkillDeleteOrResetResult {
  skillId: string;
  action: 'restored_builtin' | 'deleted_custom';
}

export interface CreateCustomSkillPayload {
  id: string;
  name: string;
  mode: SkillMode;
  summary: string;
  toolsets: string[];
  bodyMarkdown: string;
  scope: SkillWriteScope;
  projectId?: string;
}
