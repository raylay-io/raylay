import { readFileSync } from 'fs'
import { join } from 'path'
import YAML from 'yaml'

const specPath = join(import.meta.dir, '../../..', 'specs', 'openapi.yaml')

let cachedSpec: Record<string, unknown> | undefined

export function getOpenApiSpec(): Record<string, unknown> {
  return cachedSpec ??= YAML.parse(readFileSync(specPath, 'utf-8'))
}
