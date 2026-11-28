import anxCli from './anx-cli.md';
import browserAutomation from './anx-browser-automation.md';
import dataHarvest from './anx-data-harvest.md';

export interface SkillDefinition {
  name: string;
  description: string;
  content: string;
}

export const SKILLS: SkillDefinition[] = [
  {
    name: 'anx-cli',
    description: 'AgentNexus Browse CLI 的安装、MCP 配置、工作区、命令与 23 工具总览。',
    content: anxCli,
  },
  {
    name: 'anx-browser-automation',
    description: '真实网页自动化：观察-操作-再观察闭环、定位策略、表单/上传/下载、失败恢复。',
    content: browserAutomation,
  },
  {
    name: 'anx-data-harvest',
    description: '数据采集与治理：网络接口、脚本抓取、分页、去重、Excel 导出与引用。',
    content: dataHarvest,
  },
];
