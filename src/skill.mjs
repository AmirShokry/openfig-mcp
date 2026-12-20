// The agent skill shipped with the package (skills/implement-figma-design/SKILL.md), copied into a project
// where the editor's agent finds it: .github/skills (GitHub Copilot), .claude/skills, .agents/skills.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

export const SKILL_NAME = 'implement-figma-design';
export const skillSource = () => join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', SKILL_NAME, 'SKILL.md');
const FOLDERS = { github: '.github/skills', claude: '.claude/skills', agents: '.agents/skills' };

export function installSkill(projectDir = '.', where = 'github') {
  const root = resolve(projectDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`No such folder: ${root}`);
  if (!FOLDERS[where]) throw new Error(`Unknown skills folder "${where}" (github, claude or agents)`);
  const file = join(root, FOLDERS[where], SKILL_NAME, 'SKILL.md');
  const updated = existsSync(file);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, readFileSync(skillSource(), 'utf8'));
  return { file, updated };
}
