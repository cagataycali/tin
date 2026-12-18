// The models a visitor can put into a program shown on a docs page (components/ModelCode.astro), and what each one needs
// on their machine. Every model name, variable and default comes from the compiler's own tables; tests/start-models.test.ts
// compiles each choice and runs it natively. The page never asks for a key: the commands say `your-key`.
// Used while the page is built (the browser gets the result as JSON, not these imports). No Node built-ins.

import { PROVIDER_ENV } from '../../../src/env-models.ts'
import { providerInfo } from '../../../src/provider-info.ts'
import { TIN_BUILDS, TIN_DEFAULT_SIZE } from '../../../src/local-model.ts'
import { BEDROCK_DEFAULT_REGION } from '../../../src/bedrock-provider.ts'
import { CUSTOM, customChoice } from './model-custom.ts'

export interface ModelChoice {
  id: string
  /** the heading in the menu */
  group: string
  /** the model string that goes into the program */
  model: string
  /** one short line: what the choice needs */
  need: string
  /** the commands to type before tin run */
  commands: string[]
}

const info = (prefix: string) => providerInfo.find((p) => p.prefix === prefix)!
const keyLine = (variable: string) => `export ${variable}=your-key`

export const TIN_START = `tin:${TIN_DEFAULT_SIZE}`

export const modelVars = { key: PROVIDER_ENV.openai.key!, base: PROVIDER_ENV.openai.base! }

export function modelChoices(): ModelChoice[] {
  const tin = Object.keys(TIN_BUILDS).sort((a, b) => (a === TIN_DEFAULT_SIZE ? -1 : b === TIN_DEFAULT_SIZE ? 1 : parseFloat(a) - parseFloat(b)))
  const bedrock = info('bedrock')
  return [
    ...tin.map((size): ModelChoice => ({
      id: `tin:${size}`, group: 'Tin', model: `tin:${size}`,
      need: 'Runs on any machine; without the model a mock answers. For the model (Apple silicon, uv):',
      commands: [`tin model pull tin:${size}`],
    })),
    { id: 'anthropic', group: 'Anthropic', model: info('anthropic').example, need: 'Needs an API key:', commands: [keyLine(info('anthropic').env[0])] },
    { id: 'openai', group: 'OpenAI', model: info('openai').example, need: 'Needs an API key:', commands: [keyLine(PROVIDER_ENV.openai.key!)] },
    { id: 'bedrock', group: 'AWS Bedrock', model: bedrock.example, need: 'Needs a Bedrock API key and its region:', commands: [keyLine(PROVIDER_ENV.bedrock.key!), `export ${bedrock.env.find((v) => v === 'AWS_REGION')}=${BEDROCK_DEFAULT_REGION}`] },
    { id: 'custom', group: 'Custom', need: 'Any OpenAI-compatible server (the key only if it asks):', ...customChoice(CUSTOM.base, CUSTOM.name, modelVars.key, modelVars.base) },
  ]
}

/** `program` with every agent's model: string replaced. */
export const withModel = (program: string, model: string): string => program.replace(/(\bmodel:\s*)"[^"]*"/g, (_m, head) => `${head}"${model}"`)
