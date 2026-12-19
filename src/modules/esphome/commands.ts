/**
 * ESPHome 模組：命令定義。
 *
 * 四個工具，與 2026-12-17 的 Python server 同名同語意：
 *   esphome_version          CLI 版本，不連線
 *   esphome_help             CLI 或子指令說明，不執行
 *   esphome_config_validate  驗證 YAML 設定（config --no-defaults）
 *   esphome_config_hash      計算設定 hash（config-hash）
 *
 * 刻意不提供 compile / upload / run / logs：這個模組不會編譯、燒錄或控制設備。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import type { RunToolResult } from '../../core/cli.js'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { cliFailure, firstRelevantLine, limitText, type ToolRunner } from '../../core/tool-cli.js'
import { EsphomeCli } from './cli.js'

const MAX_OUTPUT_CHARS = 30_000
const MAX_YAML_CHARS = 100_000
const ANSI_RE = /\x1b\[[0-9;]*m/g
const HELP_COMMANDS = [
  'config',
  'config-hash',
  'compile',
  'upload',
  'logs',
  'discover',
  'run',
  'wizard',
  'clean',
  'version',
  'analyze-memory',
  'bundle',
] as const

const ConfigInput = {
  yamlContent: z
    .string()
    .max(MAX_YAML_CHARS)
    .optional()
    .describe('ESPHome YAML content (either this or configPath). !secret references cannot resolve secrets.yaml in this mode; use configPath instead'),
  configPath: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe('Local YAML config path (either this or yamlContent), e.g. C:/esphome/living-room.yaml'),
  timeoutSec: z.number().int().min(5).max(180).optional().describe('Timeout in seconds (default 60, max 180)'),
}

const ConfigOutput = z.object({
  output: z.string(),
  truncated: z.boolean(),
  totalChars: z.number().int(),
  durationMs: z.number().int(),
  summary: z.string(),
})

function cleanOutput(text: string): string {
  return text.replace(ANSI_RE, '')
}

function combine(stdout: string, stderr: string): string {
  const out = cleanOutput(stdout).trimEnd()
  const err = cleanOutput(stderr).trimEnd()
  return err === '' ? out : `${out}${out === '' ? '' : '\n'}[stderr]\n${err}`
}

function configPathFile(raw: string): string {
  const file = raw.trim()
  if (file === '' || file.startsWith('-')) {
    throw new ToolboxError('invalid-parameter', 'configPath must be a .yaml/.yml file path', { field: 'configPath' })
  }
  if (!/\.(ya?ml)$/i.test(file)) {
    throw new ToolboxError('invalid-parameter', 'configPath must end with .yaml or .yml', { field: 'configPath' })
  }
  let stats
  try {
    stats = statSync(file)
  } catch {
    throw new ToolboxError('not-found', `config file not found: ${file}`, { field: 'configPath' })
  }
  if (!stats.isFile()) {
    throw new ToolboxError('invalid-parameter', `configPath is not a file: ${file}`, { field: 'configPath' })
  }
  return file
}

export interface EsphomeModuleOptions {
  cliPath?: string
  runner?: ToolRunner
}

export interface EsphomeModule {
  commands: CommandDefinition[]
  cli: EsphomeCli
}

export function createEsphomeModule(options: EsphomeModuleOptions = {}): EsphomeModule {
  const cli = new EsphomeCli(options)

  const version = defineCommand({
    name: 'esphome_version',
    title: 'ESPHome version',
    description: 'Return the ESPHome version without connecting to any device.',
    input: z.object({}),
    output: z.object({ version: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.summary,
    async handler(_input, ctx) {
      const result = await cli.run(['version'], { timeoutMs: 15_000, allowNonZeroExit: true })
      if (result.code !== 0) throw cliFailure(result, 'esphome version', 15)
      const line = firstRelevantLine(cleanOutput(result.stdout))
      if (line === '') {
        throw new ToolboxError('protocol-error', 'esphome version returned no version string', {
          details: { stderr: cleanOutput(result.stderr).trim() },
        })
      }
      ctx.log(`esphome version: ${line}`)
      return { version: line, summary: line }
    },
  })

  const help = defineCommand({
    name: 'esphome_help',
    title: 'ESPHome help',
    description:
      'Return esphome --help or the help for one subcommand (for example compile or upload). ' +
      'Only displays usage; it never runs the subcommand.',
    input: z.object({
      command: z.enum(HELP_COMMANDS).optional().describe('Subcommand name; omit for the top-level help'),
    }),
    output: z.object({ text: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.text,
    async handler(input, ctx) {
      const args = input.command === undefined ? ['--help'] : [input.command, '--help']
      ctx.log(`esphome ${args.join(' ')}`)
      const result = await cli.run(args, { timeoutMs: 15_000, allowNonZeroExit: true })
      if (result.code !== 0) throw cliFailure(result, `esphome ${args.join(' ')}`, 15)
      const limited = limitText(cleanOutput(result.stdout).trim(), MAX_OUTPUT_CHARS)
      return { text: limited.text, summary: `esphome help (${limited.totalChars} chars)` }
    },
  })

  async function runOnConfig(
    input: { yamlContent?: string | undefined; configPath?: string | undefined; timeoutSec?: number | undefined },
    subcommand: 'config' | 'config-hash',
  ): Promise<z.output<typeof ConfigOutput>> {
    const timeoutSec = input.timeoutSec ?? 60
    const hasYaml = input.yamlContent !== undefined && input.yamlContent !== ''
    const hasPath = input.configPath !== undefined && input.configPath !== ''
    if (hasYaml === hasPath) {
      throw new ToolboxError('invalid-parameter', 'provide exactly one of yamlContent or configPath', {
        field: hasYaml ? 'configPath' : 'yamlContent',
      })
    }
    const args = subcommand === 'config' ? ['config', '--no-defaults'] : ['config-hash']
    const timeoutMs = timeoutSec * 1000
    let result: RunToolResult
    if (hasPath) {
      const file = configPathFile(input.configPath!)
      result = await cli.run([...args, file], { timeoutMs, allowNonZeroExit: true })
    } else {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'esphome-mcp-'))
      try {
        const file = path.join(dir, 'config.yaml')
        await writeFile(file, input.yamlContent!, 'utf8')
        result = await cli.run([...args, file], { timeoutMs, cwd: dir, allowNonZeroExit: true })
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    }
    const outputText = combine(result.stdout, result.stderr)
    if (result.code !== 0) {
      throw new ToolboxError('protocol-error', `esphome ${args[0]} failed: ${firstRelevantLine(outputText) || `exit code ${result.code}`}`, {
        hint: 'check the YAML for invalid board, pins or component parameters; line numbers are in the output',
        details: { exitCode: result.code, output: outputText.slice(0, 8000) },
      })
    }
    const limited = limitText(outputText, MAX_OUTPUT_CHARS)
    return {
      output: limited.text,
      truncated: limited.truncated,
      totalChars: limited.totalChars,
      durationMs: result.durationMs,
      summary: `esphome ${args[0]} ok (${limited.totalChars} chars)` + (limited.truncated ? ' (truncated)' : ''),
    }
  }

  const validate = defineCommand({
    name: 'esphome_config_validate',
    title: 'Validate ESPHome YAML',
    description:
      'Validate an ESPHome YAML configuration with "esphome config --no-defaults": checks board, pins ' +
      'and component parameters, reporting line numbers and reasons on error. Use it before flashing. ' +
      'Provide exactly one of yamlContent or configPath. It does not compile, upload or control any device.',
    input: z.object(ConfigInput),
    output: ConfigOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => (output.output === '' ? output.summary : `${output.summary}\n\n${output.output}`),
    async handler(input, ctx) {
      ctx.log(`esphome config validation (${input.configPath ?? 'inline yaml'})`)
      return await runOnConfig(input, 'config')
    },
  })

  const hash = defineCommand({
    name: 'esphome_config_hash',
    title: 'ESPHome config hash',
    description:
      'Compute the ESPHome configuration hash with "esphome config-hash". The hash changes whenever ' +
      'the config changes, so it can compare the running config against a local YAML. ' +
      'Provide exactly one of yamlContent or configPath. Read-only; never flashes or controls a device.',
    input: z.object(ConfigInput),
    output: ConfigOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => (output.output === '' ? output.summary : `${output.summary}\n\n${output.output}`),
    async handler(input, ctx) {
      ctx.log(`esphome config hash (${input.configPath ?? 'inline yaml'})`)
      return await runOnConfig(input, 'config-hash')
    },
  })

  return { commands: [version, help, validate, hash], cli }
}
