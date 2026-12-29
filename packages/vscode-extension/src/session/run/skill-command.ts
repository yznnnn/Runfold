export interface SkillCommandSource {
  getPromptSkills(): readonly { name: string }[];
  loadForAgent(name: string): Promise<string>;
}

/** 解析输入框开头的 /技能名，手动加载技能并拼接进模型请求 */
export async function expandSkillCommand(
  rawInput: string,
  skillManager: SkillCommandSource,
  log: (line: string) => void,
): Promise<string> {
  const match = /^\/([a-z0-9][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(rawInput.trim());
  if (!match) {
    return rawInput;
  }
  const name = match[1]!;
  const rest = (match[2] ?? "").trim();
  if (!skillManager.getPromptSkills().some((skill) => skill.name === name)) {
    return rawInput;
  }
  try {
    const content = await skillManager.loadForAgent(name);
    log(`[skill] 手动加载 ${name}${rest ? "（附带请求）" : ""}`);
    if (rest) {
      return `用户通过 /${name} 手动加载了技能，请严格按下面的技能说明完成任务。\n\n<skill name="${name}">\n${content}\n</skill>\n\n用户请求：\n${rest}`;
    }
    return `用户通过 /${name} 手动加载了技能。请确认已加载该技能并简短说明已准备就绪，等待用户后续指令，不要调用工具。\n\n<skill name="${name}">\n${content}\n</skill>`;
  } catch (error) {
    log(
      `[skill] 手动加载 ${name} 失败：${error instanceof Error ? error.message : String(error)}`,
    );
    return rawInput;
  }
}
