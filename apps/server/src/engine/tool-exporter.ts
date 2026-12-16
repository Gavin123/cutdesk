import {
  toCommandInputJsonSchema,
  type CommandExecutionMode,
  type CommandSafetyClass,
  type DomainCommandDefinition,
} from '@cutdesk/shared';
import type { CommandDispatcher } from './command-dispatcher.js';

/** 导出 1：语义化 REST 命令端点描述符 */
export interface RestCommandDescriptor {
  method: 'POST';
  path: string;
  commandType: string;
  label: string;
  description: string;
  safetyClass: CommandSafetyClass;
  inputJsonSchema: Record<string, unknown>;
}

/** 导出 2：供 Pi 防腐层（pi-adapter/）消费的标准工具描述符 */
export interface PiEngineToolDescriptor {
  name: string;
  label: string;
  description: string;
  commandType: string;
  toolset: string;
  safetyClass: CommandSafetyClass;
  executionMode: CommandExecutionMode;
  parameters: Record<string, unknown>;
}

/** 导出 3：标准 MCP Tool 描述符（对齐 @modelcontextprotocol/sdk tools/list 协议） */
export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** 统一三端工具导出器：1 份 Zod v4 DomainCommandDefinition 自动派生 REST / Pi Tool / MCP Tool */
export class UnifiedToolExporter {
  constructor(private readonly dispatcher: CommandDispatcher) {}

  exportRestCommands(): RestCommandDescriptor[] {
    return this.dispatcher.listDefinitions().map((def) => ({
      method: 'POST',
      path: `/api/v1/commands/${encodeURIComponent(def.type)}`,
      commandType: def.type,
      label: def.label,
      description: def.description,
      safetyClass: def.safetyClass,
      inputJsonSchema: toCommandInputJsonSchema(def.inputSchema),
    }));
  }

  exportPiTools(filterToolsets?: readonly string[]): PiEngineToolDescriptor[] {
    const defs = this.filterByToolsets(this.dispatcher.listDefinitions(), filterToolsets);
    return defs.map((def) => ({
      name: def.toolName,
      label: def.label,
      description: def.description,
      commandType: def.type,
      toolset: def.toolset,
      safetyClass: def.safetyClass,
      executionMode: def.executionMode,
      parameters: toCommandInputJsonSchema(def.inputSchema),
    }));
  }

  exportMcpTools(filterToolsets?: readonly string[]): McpToolDescriptor[] {
    const defs = this.filterByToolsets(this.dispatcher.listDefinitions(), filterToolsets);
    return defs.map((def) => ({
      name: def.toolName,
      description: `${def.label}：${def.description}`,
      inputSchema: toCommandInputJsonSchema(def.inputSchema),
    }));
  }

  private filterByToolsets(
    defs: DomainCommandDefinition[],
    filterToolsets?: readonly string[],
  ): DomainCommandDefinition[] {
    if (!filterToolsets || filterToolsets.length === 0) return defs;
    const allowed = new Set(filterToolsets);
    return defs.filter((def) => allowed.has(def.toolset));
  }
}
