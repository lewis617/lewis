import type { MessageManager } from "./messageManager.js";
import type { AIManager } from "./aiManager.js";
import type { SlashCommand, SkillSourceTag } from "../types/index.js";
import { parseSlashCommandInput } from "../utils/commandArgumentParser.js";
import { Container } from "../utils/container.js";
import {
  countToolBlocks,
  formatToolTokenSummary,
} from "../utils/messageOperations.js";
import type { SkillManager } from "./skillManager.js";
import type { SkillMetadata } from "../types/skills.js";
import type { SubagentManager } from "./subagentManager.js";
import {
  createForkSubagentConfiguration,
  FORK_SUBTASK_MAX_TURNS,
} from "../builtin/forkSubagent.js";
import { FORK_SUBAGENT_TYPE } from "../constants/subagents.js";
import { AGENT_TOOL_NAME } from "../constants/tools.js";
import { logger } from "../utils/globalLogger.js";

export class SlashCommandManager {
  private commands = new Map<string, SlashCommand>();
  private skillCommandIds = new Set<string>();
  /**
   * Command ids that exist only as an alias of a skill's own name.
   *
   * `/shorthand` resolves and runs exactly like `/skill-name` — same handler —
   * but stays out of `getCommands()`, because the `/` menu is one row per
   * command: Claude Code resolves an alias to the same command (`findCommand`
   * in `commands.ts` matches `name` / display name / `aliases`) instead of
   * adding a second row.
   */
  private skillAliasCommandIds = new Set<string>();
  private currentCommandAbortController: AbortController | null = null;

  constructor(private container: Container) {}

  public initialize(): void {
    this.registerSubtaskCommand();

    // Listen for skill refreshes and update skill commands
    const skillManager = this.container.get<SkillManager>("SkillManager");
    if (skillManager) {
      skillManager.on("refreshed", (skills: SkillMetadata[]) => {
        this.registerSkillCommands(skills);
      });
    }
  }

  private get messageManager(): MessageManager {
    return this.container.get<MessageManager>("MessageManager")!;
  }

  private get aiManager(): AIManager {
    return this.container.get<AIManager>("AIManager")!;
  }

  private get skillManager(): SkillManager {
    return this.container.get<SkillManager>("SkillManager")!;
  }

  private get subagentManager(): SubagentManager {
    return this.container.get<SubagentManager>("SubagentManager")!;
  }

  /**
   * `/subtask <task>` — send this conversation off to a background fork.
   *
   * Registered in the SDK's own command table rather than in a host's local
   * one because it needs no host UI: it starts a subagent and the result comes
   * back as a task notification in this same conversation, so one registration
   * serves every front end.
   */
  private registerSubtaskCommand(): void {
    this.registerCommand({
      id: "subtask",
      name: "subtask",
      // Claude Code's own wording, verbatim.
      description:
        "Send a subagent off with your full context; its result comes back here",
      argumentHint: "<task>",
      handler: (args?: string) => this.runSubtask(args),
    });
  }

  /**
   * Start the fork and return immediately: the parent conversation never takes
   * a loading state, so the input stays usable while the subtask runs.
   *
   * The fork works on its own copy of the conversation
   * (`SubagentManager.createInstance` → `inheritParentContext`), which is what
   * keeps the two apart — this conversation only ever gains the completion's
   * task notification.
   */
  private async runSubtask(args?: string): Promise<void> {
    const task = args?.trim();
    if (!task) {
      this.messageManager.addNoticeBlock("Usage: /subtask <task>", "error");
      return;
    }

    // A fork starts from a copy of this conversation, so there must be one.
    // Narration does not count: these very refusals add notice blocks, and an
    // empty session must not become forkable through a failed first attempt.
    const hasConversation = this.messageManager
      .getMessages()
      .some(
        (message) =>
          message.isMeta !== true &&
          message.blocks.some((block) => block.type !== "notice"),
      );
    if (!hasConversation) {
      this.messageManager.addNoticeBlock(
        "Cannot start a subtask before the first conversation turn",
        "error",
      );
      return;
    }

    try {
      const subagentManager =
        this.container.get<SubagentManager>("SubagentManager");
      if (!subagentManager) {
        throw new Error("Subagent manager not available");
      }

      const title = subtaskDescription(task);
      const instance = await subagentManager.createInstance(
        createForkSubagentConfiguration(),
        {
          description: title,
          prompt: task,
          subagent_type: FORK_SUBAGENT_TYPE,
          inheritParentContext: true,
          // The conversation this command was typed into. Same object the
          // manager would find in the root container today, named explicitly so
          // that stays true.
          inheritFrom: this.messageManager,
          maxTurns: FORK_SUBTASK_MAX_TURNS,
        },
        true,
      );

      // run-in-background: `executeAgent` returns as soon as the background
      // task is registered, and the completion (or failure) reaches this
      // conversation through the parent's message queue. Handing back a task id
      // is what "the dispatch happened" means here, so the receipt below is
      // written after it — a refused dispatch leaves no card claiming otherwise.
      const taskId = await subagentManager.executeAgent(
        instance,
        task,
        undefined,
        true,
      );

      // Leave a receipt behind, in the shape a manually started fork skill
      // already uses: a user message carrying a tool block
      // that is finished on arrival. One carrier, two readers — the block result
      // is what the model sees next turn (`convertMessagesForAPI` turns it into
      // `<local-command-stdout>`), and the very same text is the card the user
      // sees. No `isMeta` message, and no `sendAIMessage`: a dispatch is a
      // receipt, not this turn's tool result, so the conversation stays idle.
      const messageId = this.messageManager.addUserMessage({
        content: `/subtask ${task}`,
      });
      const blockId = this.messageManager.addToolBlockToMessage(messageId, {
        name: AGENT_TOOL_NAME,
        parameters: task,
        stage: "running",
      });
      this.messageManager.updateToolBlock({
        id: blockId,
        messageId,
        stage: "end",
        success: true,
        shortResult: title,
        result: renderSubtaskLaunched(title, instance.subagentId),
        backgroundTaskId: taskId,
      });
    } catch (error) {
      this.messageManager.addNoticeBlock(
        `Failed to start the subtask: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
  }

  /**
   * Register skills as slash commands
   */
  public registerSkillCommands(skills: SkillMetadata[]): void {
    // Clear existing skill commands
    for (const commandId of this.skillCommandIds) {
      this.unregisterCommand(commandId);
    }
    this.skillCommandIds.clear();
    this.skillAliasCommandIds.clear();

    const skillSourceFor = (skill: SkillMetadata): SkillSourceTag => {
      if (skill.pluginName) return "plugin";
      if (skill.type === "personal") return "user";
      return skill.type; // "project" | "builtin"
    };

    for (const skill of skills) {
      if (skill.userInvocable === false) {
        continue;
      }
      const commandId = skill.name;
      this.skillCommandIds.add(commandId);

      this.registerCommand({
        id: commandId,
        name: skill.name,
        description: `Skill: ${skill.description}`,
        // UI source tag: plugin skills carry pluginName; personal → 用户
        skillSource: skillSourceFor(skill),
        ...(skill.argumentHint ? { argumentHint: skill.argumentHint } : {}),
        handler: async (args?: string, signal?: AbortSignal) => {
          try {
            // 1. Prepare skill content immediately
            const prepared = await this.skillManager.prepareSkill({
              skill_name: skill.name,
              args,
            });

            if (!prepared.skill) {
              // If skill not found or invalid, add error
              this.messageManager.addNoticeBlock(prepared.content, "error");
              return;
            }

            if (skill.context === "fork") {
              const forkContent = prepared.content;
              // Forked skill execution: add user message with text + tool block
              const messageId = this.messageManager.addUserMessage({
                content: `/${skill.name}${args ? ` ${args}` : ""}`,
                customCommandContent: forkContent,
              });

              const toolBlockId = this.messageManager.addToolBlockToMessage(
                messageId,
                {
                  name: skill.name,
                  parameters: forkContent,
                  stage: "running",
                },
              );

              // Forked skill execution
              const subagentConfigs =
                await this.subagentManager.loadConfigurations();
              const subagentType = skill.agent || "general-purpose";
              const config = subagentConfigs.find(
                (c) => c.name === subagentType,
              );
              if (!config) {
                throw new Error(
                  `Subagent configuration for ${subagentType} not found`,
                );
              }

              try {
                const instance = await this.subagentManager.createInstance(
                  config,
                  {
                    description: skill.description,
                    prompt: forkContent,
                    subagent_type: subagentType,
                    model: skill.model,
                    // A `context: fork` skill's `disallowed-tools` travel into
                    // the subagent that runs it: the ban belongs to the skill,
                    // not to the conversation it was started from, and Claude
                    // Code applies it on the fork path too (`iun` in the
                    // 2.1.325 bundle layers `alwaysDenyRules` in the same way
                    // as the inline path).
                    ...(skill.disallowedTools?.length
                      ? { disallowedTools: skill.disallowedTools }
                      : {}),
                  },
                  false,
                  () => {
                    // Update the tool block with progress
                    const subagent = this.subagentManager.getInstance(
                      instance.subagentId,
                    );
                    if (subagent) {
                      const messages = subagent.messages;
                      const tokens =
                        subagent.messageManager.getLatestTotalTokens();
                      const usedTools = subagent.usedTools;

                      const toolCount = countToolBlocks(messages);
                      const summary = formatToolTokenSummary(toolCount, tokens);

                      const getDisplayParam = (t: {
                        name: string;
                        parameters: string;
                        compactParams?: string;
                        stage?: string;
                      }) => {
                        if (
                          (t.stage === "end" || t.stage === "running") &&
                          t.compactParams
                        ) {
                          return t.compactParams;
                        }
                        const flat = t.parameters.replace(/\n/g, "\\n");
                        return flat.length > 30 ? `…${flat.slice(-30)}` : flat;
                      };

                      let shortResult = "";
                      if (toolCount > 2) {
                        shortResult += "... ";
                      }
                      shortResult += summary;
                      if (usedTools.length > 0) {
                        shortResult +=
                          "\n" +
                          usedTools
                            .map((t) => `${t.name} ${getDisplayParam(t)}`)
                            .join("\n");
                      }

                      this.messageManager.updateToolBlock({
                        id: toolBlockId,
                        messageId,
                        shortResult,
                      });
                    }
                  },
                );

                // Show loading while subagent runs
                this.aiManager.setIsLoading(true);
                try {
                  const result = await this.subagentManager.executeAgent(
                    instance,
                    forkContent,
                    signal,
                  );

                  // Update the ToolBlock with final result
                  this.messageManager.updateToolBlock({
                    id: toolBlockId,
                    messageId,
                    result,
                    stage: "end",
                    success: true,
                  });

                  // Trigger AI to process the tool result
                  await this.aiManager.sendAIMessage();
                } finally {
                  this.subagentManager.cleanupInstance(instance.subagentId);
                }
              } catch (error) {
                // Update the ToolBlock with error
                this.messageManager.updateToolBlock({
                  id: toolBlockId,
                  messageId,
                  stage: "end",
                  success: false,
                  error: error instanceof Error ? error.message : String(error),
                });
                throw error; // Re-throw to be caught by outer catch for logging/error block
              }
              return;
            }

            // Non-forked skill: execute and trigger AI response
            this.aiManager.setIsLoading(true);
            const result = await this.skillManager.executeSkill({
              skill_name: skill.name,
              args,
            });

            // Add user message with the processed content
            this.messageManager.addUserMessage({
              content: `/${skill.name}${args ? ` ${args}` : ""}`,
              customCommandContent: result.content,
            });

            // Trigger AI response
            await this.aiManager.sendAIMessage({
              model: skill.model,
              allowedRules: result.allowedTools,
            });
          } catch (error) {
            logger?.error(error);
            // `"turn"` and *before* `setIsLoading(false)`: a UI learns that a
            // turn ended from loading:false (and reads its turn-error marker
            // there), so the error notice has to land first.
            this.messageManager.addNoticeBlock(
              `Failed to execute skill command '${skill.name}': ${
                error instanceof Error ? error.message : String(error)
              }`,
              "error",
              "turn",
            );
            this.aiManager.setIsLoading(false);
          }
        },
      });
    }

    // Aliases (frontmatter `aliases`) answer to `/…` exactly like the skill's
    // own name — same handler, same source tag, same argument hint — so they
    // are registered as ordinary commands and resolve everywhere a name does
    // (`hasCommand`, `executeCommand`, the submitted `/alias args`).
    //
    // Two rules, both taken from Claude Code's command table:
    //
    // 1. A name that is already taken wins. CC drops an alias that collides
    //    with a built-in / shipped command name (`T5r` in the 2.1.325 bundle
    //    builds that reserved set from every builtin and its aliases), and our
    //    `/` namespace is one flat space: builtin commands plus every skill.
    //    Silently taking a name away from something
    //    the user already has would be worse than not having the alias.
    // 2. The alias of a skill whose name was not registered (not
    //    user-invocable) does not exist either — CC keeps `userInvocable` on the
    //    skill, so aliases never make a hidden skill reachable.
    //
    // This runs as a second pass, after every skill's own name is registered,
    // so an alias can never take the name of a skill that comes later in the
    // list.
    for (const skill of skills) {
      if (skill.userInvocable === false || !skill.aliases?.length) {
        continue;
      }
      const command = this.commands.get(skill.name);
      if (!command) continue;

      for (const alias of skill.aliases) {
        if (alias === skill.name || this.skillAliasCommandIds.has(alias)) {
          continue;
        }
        if (this.commands.has(alias)) {
          logger?.debug(
            `Skill alias '${alias}' of '${skill.name}' ignored: /${alias} is already taken`,
          );
          continue;
        }
        this.skillAliasCommandIds.add(alias);
        // The alias id joins the skill-command set, so the next refresh (or a
        // plugin reload / config change that re-registers skills) drops it with
        // its primary command instead of leaking a stale `/alias`.
        this.skillCommandIds.add(alias);
        this.registerCommand({ ...command, id: alias, name: alias });
      }
    }

    logger?.debug(`Registered ${skills.length} skill commands`);
  }

  /**
   * Register new command
   */
  public registerCommand(command: SlashCommand): void {
    this.commands.set(command.id, command);
  }

  /**
   * Unregister command
   */
  private unregisterCommand(commandId: string): boolean {
    return this.commands.delete(commandId);
  }

  /**
   * Get all available commands
   *
   * This is the list every front end draws (the popup, the CLI's completion).
   */
  public async getCommands(): Promise<SlashCommand[]> {
    return Array.from(this.commands.values()).filter(
      (command) => !this.skillAliasCommandIds.has(command.id),
    );
  }

  /**
   * Get command by ID
   */
  public getCommand(commandId: string): SlashCommand | undefined {
    return this.commands.get(commandId);
  }

  /**
   * Execute command
   */
  public async executeCommand(
    commandId: string,
    args?: string,
  ): Promise<boolean> {
    const command = this.commands.get(commandId);
    if (!command) {
      return false;
    }

    // Abort any previous command if it's still running
    this.currentCommandAbortController?.abort();
    this.currentCommandAbortController = new AbortController();

    try {
      await command.handler(args, this.currentCommandAbortController.signal);
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        logger?.debug(`Slash command ${commandId} was aborted`);
      } else {
        console.error(`Failed to execute slash command ${commandId}:`, error);
      }
      return false;
    } finally {
      this.currentCommandAbortController = null;
      // FR-013: Ensure slash commands are persisted to the session file
      await this.messageManager.saveSession();
    }
  }

  /**
   * Parse and validate a slash command input
   * Returns whether the command is valid along with parsed commandId and args
   */
  public parseAndValidateSlashCommand(input: string): {
    isValid: boolean;
    commandId?: string;
    args?: string;
  } {
    try {
      const { command: commandId, args } = parseSlashCommandInput(input);
      const isValid = this.hasCommand(commandId);
      return {
        isValid,
        commandId: isValid ? commandId : undefined,
        args: isValid ? args || undefined : undefined, // Convert empty string to undefined
      };
    } catch (error) {
      console.error(`Failed to parse slash command input "${input}":`, error);
      return { isValid: false };
    }
  }

  /**
   * Check if command exists
   */
  public hasCommand(commandId: string): boolean {
    return this.commands.has(commandId);
  }

  /**
   * Check if a slash command should bypass the message queue when AI is busy.
   * Returns true for commands marked as immediate (boolean or function).
   */
  public isImmediateCommand(input: string): boolean {
    const { command: commandId, args } = parseSlashCommandInput(input);
    const command = this.commands.get(commandId);
    if (!command?.immediate) return false;
    if (typeof command.immediate === "boolean") return command.immediate;
    return command.immediate(args);
  }

  /**
   * Interrupt the currently executing slash command
   */
  public abortCurrentCommand(): void {
    // Abort the AI manager if it's running
    this.aiManager.abortAIMessage();

    // Abort the current slash command handler
    this.currentCommandAbortController?.abort();
    this.currentCommandAbortController = null;
  }
}

/**
 * 派发回执正文。一份文本两处读者 —— 卡上给人看，`<local-command-stdout>` 里给
 * 模型看 —— 所以它既要读得懂是「已经派出去了」，也要带上末那句许可证：不问它
 * 就再重复做一遍，是这条命令最常见的误用。
 */
function renderSubtaskLaunched(title: string, subagentId: string): string {
  return [
    `子任务已派到后台：${title}（${subagentId.slice(-4)}）`,
    "它带着这段对话的完整上下文在跑，结果会以后台任务通知的形式回到这里。",
    "不用等它，也不要重复做这件事。",
  ].join("\n");
}

/**
 * Background-task title for a `/subtask`: its first line, shortened. The task
 * list and the completion notification quote it as `Agent task "<desc>"`.
 */
function subtaskDescription(task: string): string {
  const firstLine = task.split("\n")[0].trim();
  return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
}
